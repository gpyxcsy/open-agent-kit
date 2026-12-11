"""MCP JSON-RPC over newline-delimited stdio and stateless Streamable HTTP."""
import argparse
import asyncio
from hmac import compare_digest
import json
import os
from pathlib import Path
import re
import sys

from .mem0_adapter import SQLiteMemoryAdapter
from .milvus_backend import HTTPReranker, MilvusBackend, PHILOSOPHY_COLLECTION, SQLiteDocumentBackend
from .rag_mem_service import DOCS_COLLECTION, Principal, RAGMemoryService
from .retention import Archive, MemoryRetentionEngine

PROTOCOLS = ('2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05')
HTTP_PROTOCOLS = PROTOCOLS[:-1]
MAX_BYTES = 1_048_576
ID = {'type': 'string', 'pattern': '^[A-Za-z0-9_-]{1,128}(?![\\s\\S])'}
TEXT = {'type': 'string', 'minLength': 1, 'maxLength': 32000, 'pattern': r'\S'}
OWNER = {'requested_user_id': {'type': 'string', 'pattern': r'^(?![A-Za-z0-9_.:-]*\.\.)[A-Za-z0-9_.:-]{1,128}(?![\s\S])'}}


def _schema(required=None, **optional):
    required = required or {}
    return {'type': 'object', 'additionalProperties': False, 'properties': {**required, **optional}, 'required': list(required)}


TOOLS = {
    'smart_rag_query': ('Find evidence and return a grounding decision.', _schema(
        {'session_id': ID, 'query': TEXT}, force={'type': 'boolean'},
        max_evidence_tokens={'type': 'integer', 'minimum': 1, 'maximum': 4000, 'default': 2000}, **OWNER)),
    'memory_recall': ('Recall related memories, optionally with pinned memories first. Browse resident memories with query="*" and brief=true, recent handoffs with brief=true, or expand by memory_id.', _schema(
        query=TEXT, limit={'type': 'integer', 'minimum': 1, 'maximum': 25},
        max_tokens={'type': 'integer', 'minimum': 1, 'maximum': 4000,
                    'description': 'Defaults to 1200, or 500 in brief mode.'}, zone=ID,
        brief={'type': 'boolean', 'default': False}, memory_id=ID,
        deep={'type': 'boolean', 'default': False}, include_pinned={'type': 'boolean', 'default': False}, **OWNER)),
    'memory_remember': ('Store a verified personal preference or fact.', _schema(
        {'content': TEXT}, zone=ID, deep={'type': 'boolean', 'default': False}, **OWNER)),
    'distill_and_promote': ('Redact and archive a reproducible case.', _schema({'content': TEXT}, zone=ID, **OWNER)),
    'run_retention_prune': ('Apply retention to the authenticated user’s memory zone.', _schema(zone=ID, **OWNER)),
    'runtime_switches': ('Get hot runtime controls and cache generation.', _schema()),
    'ping': ('Return pong.', _schema()),
}
PUBLIC_TOOLS = {'smart_rag_query', 'runtime_switches', 'ping'}


def data_dir():
    return Path(os.getenv('OAK_DATA_DIR', 'data'))


def build_service(root=None, *, public_only=False, auto_flush_context=None):
    from admin_panel.config_store import ConfigStore
    root = Path(root) if root is not None else data_dir()
    root.mkdir(parents=True, exist_ok=True)
    philosophy = os.getenv('OAK_DOCS_COLLECTION') == PHILOSOPHY_COLLECTION
    if philosophy and not os.getenv('MILVUS_URI'):
        raise ValueError('The philosophy collection requires MILVUS_URI')
    store = ConfigStore(root / 'config.sqlite')
    backend = MilvusBackend.from_env(data_root=root) if os.getenv('MILVUS_URI') else SQLiteDocumentBackend(root / 'docs.sqlite')
    mem0_url = os.getenv('MEM0_URL')
    if public_only:
        memory = SQLiteMemoryAdapter(':memory:')
    elif mem0_url:
        from .mem0_http import Mem0HTTPClient
        from .mem0_adapter import Mem0Adapter
        rerank = None
        if os.getenv('BGE_RERANK_URL', '').strip() and os.getenv('OAK_MEMORY_RERANK') != '0':
            rerank = getattr(backend, 'rerank', None)
            if isinstance(rerank, HTTPReranker):
                rerank = HTTPReranker(rerank.url, rerank.token, timeout=1.8)
        client = Mem0HTTPClient(mem0_url, os.getenv('MEM0_TOKEN'), search_timeout=1.3 if rerank else 3.1)
        memory = Mem0Adapter(root / 'memory.sqlite', {}, client=client,
                             rerank=rerank, rerank_top=8, rerank_max_chars=160)
    else:
        memory = SQLiteMemoryAdapter(root / 'memory.sqlite')
    retention = MemoryRetentionEngine(memory, Archive(root / 'archive'), sync_archive=memory.sync_archive, on_change=store.increment_epoch)
    if auto_flush_context is None:
        auto_flush_context = os.getenv('OAK_AUTO_FLUSH_CONTEXT') == '1'
    if philosophy:
        confidence = float(os.getenv('OAK_PHILOSOPHY_CONFIDENCE', '0.52'))
    else:
        confidence = float(os.getenv('OAK_DOCS_CONFIDENCE', '0.35'))
    service = RAGMemoryService(memory, retrieve_docs=backend.retrieve_docs, settings=store.get_config,
                               increment_epoch=store.increment_epoch, retention=retention,
                               confidence=confidence,
                               auto_flush_context=auto_flush_context and not public_only,
                               include_memory_in_rag=not philosophy,
                               document_namespace=PHILOSOPHY_COLLECTION if philosophy else DOCS_COLLECTION)
    service.config_store = store
    service.document_backend = backend
    return service


def _is_valid(arguments, schema):
    if not isinstance(arguments, dict) or arguments.keys() - schema['properties'].keys() or set(schema['required']) - arguments.keys():
        return False
    for key, value in arguments.items():
        rule = schema['properties'][key]
        kind = rule['type']
        if kind == 'boolean' and type(value) is not bool:
            return False
        if kind == 'integer' and (type(value) is not int or not rule['minimum'] <= value <= rule['maximum']):
            return False
        if kind == 'string' and (not isinstance(value, str) or len(value) > rule.get('maxLength', 32000)
                                 or not re.search(rule['pattern'], value)):
            return False
    return True


def _rpc_error(code, message, identifier=None):
    return {'jsonrpc': '2.0', 'id': identifier, 'error': {'code': code, 'message': message}}


def _loads(payload):
    def reject(_):
        raise ValueError('non-finite JSON constant')
    return json.loads(payload, parse_constant=reject)


class MCPServer:
    def __init__(self, service, *, principal=None, public_principal=None, http_token=None,
                 trust_http_identity=False, read_only=False, allowed_origins=(), owns_service=False):
        self.service, self.principal, self.http_token = service, principal, http_token
        self.trust_http_identity, self.read_only = trust_http_identity, read_only
        self.public_principal = public_principal or Principal('public', 'Public')
        self.allowed_origins = set(allowed_origins)
        self.owns_service = owns_service
        self.tools = {name: value for name, value in TOOLS.items() if not read_only or name in PUBLIC_TOOLS}
        if service.document_namespace == PHILOSOPHY_COLLECTION:
            description, schema = self.tools['smart_rag_query']
            properties = schema['properties']
            evidence_budget = {**properties['max_evidence_tokens'], 'maximum': service.max_evidence_tokens,
                               'default': service.default_evidence_tokens}
            self.tools['smart_rag_query'] = (description, {**schema, 'properties': {**properties,
                                                                                'max_evidence_tokens': evidence_budget}})

    def dispatch(self, request, *, principal=None, http=False, preset_id=None):
        if not isinstance(request, dict) or request.get('jsonrpc') != '2.0' or not isinstance(request.get('method'), str):
            return _rpc_error(-32600, 'Invalid Request')
        identifier = request.get('id')
        if identifier is not None and type(identifier) not in (int, str):
            return _rpc_error(-32600, 'Invalid Request')
        if 'id' not in request:
            return None
        method = request['method']
        params = request.get('params', {})
        if not isinstance(params, dict):
            return _rpc_error(-32602, 'Invalid params', identifier)
        if method == 'initialize':
            version = params.get('protocolVersion')
            if not isinstance(version, str) or not isinstance(params.get('capabilities'), dict) or not isinstance(params.get('clientInfo'), dict):
                return _rpc_error(-32602, 'Invalid initialize params', identifier)
            versions = HTTP_PROTOCOLS if http else PROTOCOLS
            result = {'protocolVersion': version if version in versions else versions[0], 'capabilities': {'tools': {}},
                      'serverInfo': {'name': 'open-agent-kit', 'version': '0.2.0'}}
        elif method == 'tools/list':
            if 'cursor' in params:
                return _rpc_error(-32602, 'Invalid cursor', identifier)
            result = {'tools': [{'name': name, 'description': description, 'inputSchema': schema}
                                for name, (description, schema) in self.tools.items()]}
        elif method == 'tools/call':
            name = params.get('name')
            arguments = params.get('arguments', {})
            if not isinstance(name, str) or name not in self.tools or not _is_valid(arguments, self.tools[name][1]):
                return _rpc_error(-32602, 'Unknown tool or invalid arguments', identifier)
            try:
                result = self._call(name, arguments.copy(), principal if http else (principal or self.principal), preset_id=preset_id)
            except Exception as error:
                # A backend exception may include records or connection credentials.
                print(f'MCP tool failed: {type(error).__name__}', file=sys.stderr)
                result = {'content': [{'type': 'text', 'text': 'Tool execution failed'}], 'isError': True}
        elif method == 'ping':
            result = {}
        else:
            return _rpc_error(-32601, 'Method not found', identifier)
        return {'jsonrpc': '2.0', 'id': identifier, 'result': result}

    def _call(self, name, arguments, principal, *, preset_id=None):
        if name == 'ping':
            return {'content': [{'type': 'text', 'text': 'pong'}]}
        if name == 'runtime_switches':
            if self.read_only or principal is None:
                payload = self.service.runtime_switches()
                payload.pop('custom_persona_prompt', None)
            else:
                try:
                    payload = self.service.runtime_switches(preset_id=preset_id) if preset_id else self.service.runtime_switches()
                except TypeError:
                    payload = self.service.runtime_switches()
                payload.update(display_name=principal.display_name, style_note=principal.style_note)
                store = getattr(self.service, 'config_store', None)
                resolve = getattr(store, 'resolve_acl', None)
                if callable(resolve):
                    payload['acl'] = resolve(principal.user_id)
        else:
            requested = arguments.pop('requested_user_id', None)
            if self.read_only:
                principal = self.public_principal
            if requested is not None and (principal is None or requested != principal.user_id):
                payload = self.service._refused('unauthorized_scope')
            elif name == 'smart_rag_query' and (self.read_only or principal is None):
                payload = self.service.smart_rag_query(self.public_principal, **arguments, public_only=True)
            elif principal is None:
                payload = self.service._refused('unauthorized_scope')
            else:
                resolve = getattr(getattr(self.service, 'config_store', None), 'resolve_acl', None)
                acl = resolve(principal.user_id) if callable(resolve) else None
                enforce = (
                    os.getenv('OAK_STRICT_ACL') == '1'
                    or bool(self.service.runtime_switches().get('strict_acl'))
                    or bool(acl and acl['listed'])
                )
                capability = {
                    'smart_rag_query': 'can_read', 'memory_recall': 'can_read_memory',
                    'memory_remember': 'can_write_memory', 'distill_and_promote': 'can_write_memory',
                    'run_retention_prune': 'can_write_memory',
                }[name]
                if enforce and (acl is None or not acl[capability]):
                    reason = 'acl_write_denied' if capability == 'can_write_memory' else 'acl_read_denied'
                    payload = self.service._refused(reason)
                else:
                    payload = getattr(self.service, name)(principal, **arguments)
        return {'content': [{'type': 'text', 'text': json.dumps(payload, ensure_ascii=False, allow_nan=False)}],
                'structuredContent': payload}

    def stdio(self, stdin, stdout):
        while line := stdin.readline(MAX_BYTES + 1):
            try:
                if len(line) > MAX_BYTES:
                    while line and not line.endswith('\n'):
                        line = stdin.readline(MAX_BYTES + 1)
                    raise ValueError('oversize request')
                response = self.dispatch(_loads(line))
            except (UnicodeError, ValueError, RecursionError):
                response = _rpc_error(-32700, 'Parse error')
            if response is not None:
                stdout.write(json.dumps(response, ensure_ascii=False, allow_nan=False) + '\n')
                stdout.flush()

    def _http_principal(self, headers):
        if not self.trust_http_identity or 'x-user-id' not in headers:
            return self.principal
        identifier = headers['x-user-id']
        profile = self.service.config_store.get_profile(identifier) or {}
        display = headers.get('x-user-display-name', profile.get('display_name', identifier))
        # ASGI headers are bytes. Trusted gateways may send UTF-8 display names.
        try:
            display = display.encode('latin-1').decode('utf-8')
        except (UnicodeEncodeError, UnicodeDecodeError):
            pass
        return Principal(identifier, display, profile.get('style_note', ''))

    async def __call__(self, scope, receive, send):
        if scope['type'] == 'lifespan':
            while True:
                event = await receive()
                if event['type'] == 'lifespan.shutdown' and self.owns_service:
                    self.service.memory.close()
                await send({'type': event['type'] + '.complete'})
                if event['type'] == 'lifespan.shutdown':
                    return
        if scope['type'] != 'http':
            return
        path = scope['path']
        headers = {name.decode('latin-1').lower(): value.decode('latin-1') for name, value in scope['headers']}
        method = scope['method']
        if path not in ('/mcp', '/mcp/'):
            await self._respond(send, 404)
            return
        if ('origin' in headers and headers['origin'] not in self.allowed_origins) or (
            self.http_token and not compare_digest(headers.get('authorization', '').encode('latin-1'), ('Bearer ' + self.http_token).encode())
        ) or (self.trust_http_identity and not self.http_token):
            await self._respond(send, 403)
            return
        if method != 'POST':
            await self._respond(send, 405, headers=[(b'allow', b'POST')])
            return
        version = headers.get('mcp-protocol-version', '2025-03-26')
        accept = {item.split(';', 1)[0].strip() for item in headers.get('accept', '').split(',')}
        if not ({'application/json', 'text/event-stream'} <= accept or '*/*' in accept):
            await self._respond(send, 406)
            return
        if headers.get('content-type', '').split(';', 1)[0].strip() != 'application/json':
            await self._respond(send, 415)
            return
        body = bytearray()
        while True:
            message = await receive()
            if message['type'] == 'http.disconnect':
                return
            body.extend(message.get('body', b''))
            if len(body) > MAX_BYTES:
                await self._respond(send, 413)
                return
            if not message.get('more_body', False):
                break
        try:
            request = _loads(body)
        except (UnicodeError, ValueError, RecursionError):
            await self._respond(send, 400, _rpc_error(-32700, 'Parse error'))
            return
        initializing = isinstance(request, dict) and request.get('method') == 'initialize'
        if not initializing and version not in HTTP_PROTOCOLS:
            await self._respond(send, 400, _rpc_error(-32600, 'Unsupported MCP protocol version'))
            return
        try:
            principal = self._http_principal(headers)
        except ValueError:
            await self._respond(send, 403)
            return
        if isinstance(request, dict) and 'result' in request and 'method' not in request:
            await self._respond(send, 202)
            return
        preset_id = headers.get('x-oak-preset', '').strip() or None
        if preset_id and not re.fullmatch(r'[a-z0-9_-]{1,64}', preset_id):
            preset_id = None
        response = await asyncio.to_thread(self.dispatch, request, principal=principal, http=True, preset_id=preset_id)
        await self._respond(send, 202 if response is None else 200, response)

    @staticmethod
    async def _respond(send, status, payload=None, headers=()):
        body = b'' if payload is None else json.dumps(payload, ensure_ascii=False, allow_nan=False).encode()
        response_headers = list(headers)
        if body:
            response_headers.append((b'content-type', b'application/json'))
        await send({'type': 'http.response.start', 'status': status, 'headers': response_headers})
        await send({'type': 'http.response.body', 'body': body})


def create_app():
    token = os.getenv('MCP_HTTP_TOKEN')
    principal = None
    user_id = os.getenv('MCP_TRUSTED_USER_ID')
    if user_id:
        if not token:
            raise RuntimeError('HTTP fixed principal requires MCP_HTTP_TOKEN')
        principal = Principal(user_id, os.getenv('MCP_TRUSTED_USER_DISPLAY_NAME') or user_id)
    trust_headers = os.getenv('MCP_TRUST_HTTP_IDENTITY') == '1'
    if trust_headers and not token:
        raise RuntimeError('Trusted HTTP identity requires MCP_HTTP_TOKEN')
    read_only = os.getenv('MCP_READ_ONLY') == '1'
    return MCPServer(build_service(public_only=read_only), principal=principal, http_token=token, trust_http_identity=trust_headers,
                     read_only=read_only, allowed_origins=os.getenv('MCP_ALLOWED_ORIGINS', '').split(),
                     owns_service=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--read-only', action='store_true')
    options = parser.parse_args()
    read_only = options.read_only or os.getenv('MCP_READ_ONLY') == '1'
    service = build_service(public_only=read_only)
    user_id = os.getenv('MCP_TRUSTED_USER_ID')
    principal = None
    if user_id:
        profile = service.config_store.get_profile(user_id) or {}
        principal = Principal(user_id, os.getenv('MCP_TRUSTED_USER_DISPLAY_NAME') or profile.get('display_name', user_id),
                              profile.get('style_note', ''))
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    try:
        MCPServer(service, principal=principal, read_only=read_only).stdio(sys.stdin, sys.stdout)
    finally:
        service.memory.close()


if __name__ == '__main__':
    main()
