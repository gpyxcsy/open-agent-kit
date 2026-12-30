"""Unified single-entry API gateway for the distributed 4-container OAK stack.

Routes external requests across three internal backend containers:
- admin-panel (:8080): management UI, control-plane REST API, shared extraction API
- mcp-core (:8071 private / :8072 public): MCP tool servers for RAG & memory read/write
- memory-engine (:8074): durable IM/channel event capture, recall, compaction, extraction

Security invariants:
- Upstream URLs come exclusively from server environment/configuration (no SSRF).
- All client-supplied internal marker headers (`x-oak-gateway-*`) are stripped.
- `/mcp/public` unconditionally strips `Authorization`, `Cookie`, and `X-User-Id`.
- `/v1/*` and `/mcp/private` enforce Bearer `GATEWAY_API_TOKEN` via `compare_digest`.
- Upstream redirects are never followed (`follow_redirects=False`).
- Request bodies are bounded to 1 MiB by default.
"""

from contextlib import asynccontextmanager
from hmac import compare_digest
import os
import re
from tempfile import SpooledTemporaryFile
from typing import Any, BinaryIO

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
import httpx

MAX_BODY_BYTES = 1_048_576
MAX_UPLOAD_BODY_BYTES = 128 * 1024 * 1024
_UPLOAD_PATHS = frozenset({'/api/corpus/upload', '/api/philosophy/upload'})
_ADMIN_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
_HOP_BY_HOP = frozenset({
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
})
_PRIVATE_IDENTITY_HEADERS = frozenset({'authorization', 'cookie', 'x-user-id', 'x-user-roles', 'remote-user', 'remote-groups', 'x-admin-role'})
_STRIPPED_CLIENT_HEADERS = frozenset({'x-oak-gateway-verified', 'x-oak-gateway-route', 'x-oak-gateway-channel'})


def _clean_base(raw: str, default: str) -> str:
    value = (raw or default).strip().rstrip('/')
    parsed = httpx.URL(value)
    if parsed.scheme not in ('http', 'https') or not parsed.host or parsed.userinfo or parsed.query or parsed.fragment:
        raise ValueError(f'Invalid upstream base URL: {value}')
    return str(parsed).rstrip('/')


def _forward_headers(request: Request, *, strip_identity: bool = False, extra: dict[str, str] | None = None) -> dict[str, str]:
    headers: dict[str, str] = {}
    for k, v in request.headers.items():
        lk = k.lower()
        # Preserve the upstream socket peer for internal-access checks while allowing
        # the trusted edge's X-Forwarded-Proto to restore the public HTTPS origin.
        if lk in _HOP_BY_HOP or lk in _STRIPPED_CLIENT_HEADERS or lk.startswith('x-oak-gateway-') or lk == 'x-forwarded-for':
            continue
        if strip_identity and lk in _PRIVATE_IDENTITY_HEADERS:
            continue
        headers[k] = v
    if extra:
        for k, v in extra.items():
            if v is not None:
                headers[k] = v
    return headers


def _response_headers(upstream: httpx.Response) -> list[tuple[bytes, bytes]]:
    out = []
    has_cache_control = False
    for key, value in upstream.headers.multi_items():
        lower = key.lower()
        if lower in _HOP_BY_HOP or lower == 'content-encoding':
            continue
        if lower == 'cache-control':
            has_cache_control = True
        out.append((key.encode('latin-1'), value.encode('latin-1')))
    if not has_cache_control:
        out.append((b'cache-control', b'no-store'))
    return out


def _matches_token(auth_header: str, expected: str) -> bool:
    if not expected:
        return False
    scheme, sep, token = auth_header.partition(' ')
    if not sep or scheme.lower() != 'bearer' or not token.isascii() or not expected.isascii():
        return False
    return compare_digest(token.strip(), expected)


@asynccontextmanager
async def _read_bounded_body(request: Request, limit: int = MAX_BODY_BYTES):
    lengths = request.headers.getlist('content-length')
    declared = None
    if lengths:
        value = lengths[0]
        if len(lengths) != 1 or not value.isascii() or not value.isdecimal():
            raise HTTPException(413, 'Invalid Content-Length')
        normalized = value.lstrip('0') or '0'
        if len(normalized) > len(str(limit)) or int(normalized) > limit:
            raise HTTPException(413, 'Request body too large')
        declared = int(normalized)
    # Spool uploads to disk above 1 MiB to stay within the gateway memory budget.
    with SpooledTemporaryFile(max_size=MAX_BODY_BYTES) as body:
        size = 0
        async for chunk in request.stream():
            size += len(chunk)
            if size > limit:
                raise HTTPException(413, 'Request body too large')
            body.write(chunk)
        if declared is not None and declared != size:
            raise HTTPException(400, 'Content-Length does not match request body')
        body.seek(0)
        yield body, size


async def _body_chunks(body: BinaryIO):
    while chunk := body.read(64 * 1024):
        yield chunk


def create_app(
    *,
    gateway_token: str | None = None,
    admin_url: str | None = None,
    mcp_private_url: str | None = None,
    mcp_public_url: str | None = None,
    mcp_philosophy_url: str | None = None,
    mcp_philosophy_token: str | None = None,
    memory_engine_url: str | None = None,
    memory_engine_token: str | None = None,
    mcp_http_token: str | None = None,
    admin_token: str | None = None,
    timeout_sec: float = 30.0,
    transport: httpx.AsyncBaseTransport | None = None,
) -> FastAPI:
    gw_token = (gateway_token if gateway_token is not None else os.getenv('GATEWAY_API_TOKEN', '')).strip()
    mem_token = (memory_engine_token if memory_engine_token is not None else os.getenv('OAK_IM_MEM_TOKEN', '')).strip()
    priv_mcp_token = (mcp_http_token if mcp_http_token is not None else os.getenv('MCP_HTTP_TOKEN', '')).strip()
    phil_mcp_token = (mcp_philosophy_token if mcp_philosophy_token is not None else
                      os.getenv('MCP_PHILOSOPHY_TOKEN', '') or os.getenv('MCP_HTTP_TOKEN', '')).strip()
    adm_token = (admin_token if admin_token is not None else os.getenv('ADMIN_TOKEN', '')).strip()

    upstreams = {
        'admin': _clean_base(admin_url or os.getenv('OAK_ADMIN_URL', ''), 'http://admin-panel:8080'),
        'mcp_private': _clean_base(mcp_private_url or os.getenv('OAK_MCP_PRIVATE_URL', ''), 'http://mcp-core:8071'),
        'mcp_public': _clean_base(mcp_public_url or os.getenv('OAK_MCP_PUBLIC_URL', ''), 'http://mcp-core:8072'),
        'mcp_philosophy': _clean_base(mcp_philosophy_url or os.getenv('OAK_MCP_PHILOSOPHY_URL', ''), 'http://mcp-core:8073'),
        'memory_engine': _clean_base(memory_engine_url or os.getenv('OAK_MEMORY_ENGINE_URL', ''), 'http://memory-engine:8074'),
    }

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_sec, connect=5.0),
            follow_redirects=False,
            transport=transport,
        ) as client:
            app.state.http = client
            yield

    api = FastAPI(
        title='OAK Unified API Gateway',
        version='1.0.0',
        description=(
            'Single external entry point routing requests across distributed OAK backend containers: '
            'admin-panel (:8080), mcp-core (:8071 private / :8072 public), and memory-engine (:8074).'
        ),
        lifespan=lifespan,
    )

    def require_gateway_auth(request: Request) -> None:
        if not gw_token:
            raise HTTPException(503, 'GATEWAY_API_TOKEN is not configured')
        if not _matches_token(request.headers.get('authorization', ''), gw_token):
            raise HTTPException(401, 'Invalid or missing gateway Bearer token')

    async def proxy_request(
        request: Request,
        target_url: str,
        *,
        strip_identity: bool = False,
        extra_headers: dict[str, str] | None = None,
        timeout: float | None = None,
        route_label: str = '',
        body_limit: int = MAX_BODY_BYTES,
    ) -> Response:
        headers = _forward_headers(
            request,
            strip_identity=strip_identity,
            extra={
                'X-Oak-Gateway-Verified': '1',
                **({'X-Oak-Gateway-Route': route_label} if route_label else {}),
                **(extra_headers or {}),
            },
        )
        if route_label == 'mcp.public':
            headers = {k: v for k, v in headers.items() if k.lower() in {
                'accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id', 'last-event-id',
            }}
        client: httpx.AsyncClient = api.state.http
        try:
            async with _read_bounded_body(request, body_limit) as (body, size):
                headers['Content-Length'] = str(size)
                upstream = await client.request(
                    method=request.method,
                    url=httpx.URL(target_url, query=request.scope.get('query_string') or None),
                    headers=headers,
                    content=_body_chunks(body),
                    timeout=timeout if timeout is not None else timeout_sec,
                )
        except httpx.TimeoutException:
            return JSONResponse({'ok': False, 'error': 'upstream_timeout', 'route': route_label}, status_code=504)
        except httpx.HTTPError:
            return JSONResponse({'ok': False, 'error': 'upstream_unavailable', 'route': route_label}, status_code=502)
        response = Response(
            content=upstream.content,
            status_code=upstream.status_code,
            media_type=upstream.headers.get('content-type'),
        )
        response.raw_headers = _response_headers(upstream)
        return response

    async def probe_backend(name: str, url: str, headers: dict[str, str] | None = None) -> dict[str, Any]:
        client: httpx.AsyncClient = api.state.http
        try:
            resp = await client.get(url, headers=headers or {}, timeout=3.0)
            healthy = resp.status_code < 500
            return {'service': name, 'healthy': healthy, 'statusCode': resp.status_code}
        except httpx.TimeoutException:
            return {'service': name, 'healthy': False, 'error': 'timeout'}
        except httpx.HTTPError:
            return {'service': name, 'healthy': False, 'error': 'unreachable'}

    @api.get('/healthz', tags=['system'])
    async def healthz():
        results = [
            await probe_backend('admin-panel', f"{upstreams['admin']}/healthz",
                                {'Authorization': f'Bearer {adm_token}'} if adm_token else None),
            await probe_backend('memory-engine', f"{upstreams['memory_engine']}/healthz"),
            await probe_backend('mcp-public', f"{upstreams['mcp_public']}/mcp"),
        ]
        if os.getenv('OAK_MCP_PHILOSOPHY_URL', '').strip() or mcp_philosophy_url:
            results.append(await probe_backend(
                'mcp-philosophy', f"{upstreams['mcp_philosophy']}/mcp",
                {'Authorization': f'Bearer {phil_mcp_token}'} if phil_mcp_token else None))
        # mcp-public returns 405 on GET /mcp, which still proves the server is alive.
        all_ok = all(item['healthy'] for item in results)
        return JSONResponse({'ok': all_ok, 'gateway': 'up', 'backends': results}, status_code=200 if all_ok else 503)

    @api.get('/v1/status', tags=['system'], dependencies=[Depends(require_gateway_auth)])
    async def status():
        return {
            'ok': True,
            'architecture': '4-container-distributed',
            'gateway': 'oak-gateway',
            'topology': [
                {'container': 'gateway', 'role': 'Unified external HTTP/OpenAPI/MCP router', 'port': 8000, 'exposed': True},
                {'container': 'admin-panel', 'role': 'Admin UI, config store, ACL & shared extractor', 'port': 8080, 'exposed': False},
                {'container': 'mcp-core', 'role': 'Private (:8071) & Public (:8072) MCP tool servers', 'ports': [8071, 8072], 'exposed': False},
                {'container': 'memory-engine', 'role': 'Channel WAL capture, recall, compaction & extraction', 'port': 8074, 'exposed': False},
            ],
            'routes': {
                '/v1/memory/extract': 'admin-panel:/api/internal/extract-memories',
                '/v1/memory/capture': 'memory-engine:/capture',
                '/v1/memory/recall': 'memory-engine:/recall',
                '/v1/memory/recent': 'memory-engine:/recent',
                '/v1/memory/compaction': 'memory-engine:/compaction',
                '/v1/memory/tool': 'memory-engine:/tool',
                '/mcp/private': 'mcp-core:8071/mcp',
                '/mcp/public': 'mcp-core:8072/mcp',
                '/admin/*': 'admin-panel:*',
            },
        }

    # --- Unified Memory REST API (dispatches to memory-engine / shared extractor) ---
    @api.post('/v1/memory/extract', tags=['memory'], dependencies=[Depends(require_gateway_auth)])
    async def v1_extract(request: Request):
        extra = {'Authorization': f'Bearer {adm_token}'} if adm_token else {}
        return await proxy_request(
            request,
            f"{upstreams['admin']}/api/internal/extract-memories",
            strip_identity=True,
            extra_headers=extra,
            timeout=75.0,
            route_label='memory.extract',
        )

    for op in ('capture', 'recall', 'recent', 'compaction', 'tool'):
        def _make_memory_handler(operation: str):
            async def handler(request: Request):
                extra = {'Authorization': f'Bearer {mem_token}'} if mem_token else {}
                return await proxy_request(
                    request,
                    f"{upstreams['memory_engine']}/{operation}",
                    strip_identity=True,
                    extra_headers=extra,
                    timeout=60.0 if operation in ('recall', 'tool') else 30.0,
                    route_label=f'memory.{operation}',
                )
            return handler

        api.add_api_route(
            f'/v1/memory/{op}',
            _make_memory_handler(op),
            methods=['POST'],
            tags=['memory'],
            dependencies=[Depends(require_gateway_auth)],
            name=f'v1_memory_{op}',
        )

    # --- MCP Protocol Gateways ---
    @api.post('/mcp/private', tags=['mcp'], dependencies=[Depends(require_gateway_auth)])
    async def mcp_private(request: Request):
        extra: dict[str, str] = {}
        if priv_mcp_token:
            extra['Authorization'] = f'Bearer {priv_mcp_token}'
        # Forward trusted caller identity header explicitly if present.
        uid = request.headers.get('x-user-id')
        if uid:
            extra['X-User-Id'] = uid
        return await proxy_request(
            request,
            f"{upstreams['mcp_private']}/mcp",
            strip_identity=True,
            extra_headers=extra,
            timeout=60.0,
            route_label='mcp.private',
        )

    @api.post('/mcp/philosophy', tags=['mcp'], dependencies=[Depends(require_gateway_auth)])
    async def mcp_philosophy(request: Request):
        if not phil_mcp_token:
            raise HTTPException(503, 'MCP_PHILOSOPHY_TOKEN is not configured')
        extra = {'Authorization': f'Bearer {phil_mcp_token}'}
        uid = request.headers.get('x-user-id')
        if uid:
            extra['X-User-Id'] = uid
        return await proxy_request(
            request,
            f"{upstreams['mcp_philosophy']}/mcp",
            strip_identity=True,
            extra_headers=extra,
            timeout=60.0,
            route_label='mcp.philosophy',
        )

    @api.post('/mcp/public', tags=['mcp'])
    async def mcp_public(request: Request):
        # Strictly strip ALL private auth and identity headers for public read-only RAG.
        return await proxy_request(
            request,
            f"{upstreams['mcp_public']}/mcp",
            strip_identity=True,
            timeout=60.0,
            route_label='mcp.public',
        )

    # --- Admin Panel & Browser Routes ---
    async def proxy_admin(request: Request, path: str, route_label: str):
        upload = request.method == 'POST' and path in _UPLOAD_PATHS
        return await proxy_request(
            request, f"{upstreams['admin']}{path}", route_label=route_label,
            extra_headers={'Host': request.headers['host']} if 'host' in request.headers else None,
            body_limit=MAX_UPLOAD_BODY_BYTES if upload else MAX_BODY_BYTES,
            timeout=300.0 if upload else None,
        )

    @api.api_route('/admin', methods=['GET', 'HEAD'], include_in_schema=False)
    @api.api_route('/admin/{path:path}', methods=_ADMIN_METHODS, include_in_schema=False)
    async def admin_proxy(request: Request, path: str = ''):
        return await proxy_admin(request, f'/{path}', 'admin')

    for prefix in ('/', '/channels', '/channels/', '/memory-studio', '/memory-studio/', '/qq-admin', '/qq-admin/'):
        async def _page_proxy(request: Request, _p: str = prefix):
            return await proxy_admin(request, _p, 'admin.ui')

        api.add_api_route(prefix, _page_proxy, methods=['GET', 'HEAD'], include_in_schema=False)

    @api.api_route('/assets/{asset_name}', methods=['GET', 'HEAD'], include_in_schema=False)
    async def admin_asset_proxy(request: Request, asset_name: str):
        if not re.fullmatch(r'[A-Za-z0-9._-]{1,64}\.(?:png|jpg|jpeg|webp|svg|js|css)', asset_name):
            return JSONResponse({'detail': 'Asset not found'}, status_code=404)
        return await proxy_admin(request, f'/assets/{asset_name}', 'admin.asset')

    @api.api_route('/api/{path:path}', methods=_ADMIN_METHODS, include_in_schema=False)
    async def admin_api_proxy(request: Request, path: str):
        return await proxy_admin(request, f'/api/{path}', 'admin.api')

    return api
