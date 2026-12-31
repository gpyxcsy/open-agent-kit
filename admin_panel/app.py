"""Authenticated Admin API and static control panel."""
import base64
from collections import Counter
from contextlib import asynccontextmanager, closing
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime, timedelta
import hashlib
from hmac import compare_digest
import hmac
import json
import logging
import math
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
from time import perf_counter
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator

from mcp_hub.mcp_server import build_service
from mcp_hub.mem0_adapter import Mem0Adapter
from mcp_hub.milvus_backend import DOCS_COLLECTION, PHILOSOPHY_COLLECTION
from mcp_hub.parent_store import PARENT_STORE_FILENAME, ParentStore
from mcp_hub.rag_mem_service import MEMORY_COLLECTION, MEMORY_POLICY_DEFAULTS, Principal
from mcp_hub.retention import (
    DEFAULT_BOOST, MAX_IDLE_DAYS, MAX_STABILITY_DAYS, SOURCE_WEIGHTS, MemoryItem, retention_score,
)
from mcp_hub.security import safe_identifier, unsafe_reason

from .channel_hub import (
    acl_model,
    channel_console_call,
    channel_contract,
    get_compaction_policy,
    get_system_services,
    load_preset_catalog,
    list_configured_channels,
    prompt_architecture,
    restart_system_service,
    save_compaction_policy,
)


_LOG = logging.getLogger(__name__)
_MEMORY_POLICY_PRESETS = {
    'balanced': MEMORY_POLICY_DEFAULTS.copy(),
    'fast_decay': {**MEMORY_POLICY_DEFAULTS, 'mem_default_stability_days': 14.0, 'mem_deep_stability_days': 45.0,
                   'mem_prune_min_score': .18, 'mem_boost_factor': 1.4, 'mem_max_items_per_zone': 300,
                   'mem_auto_prune_on_write': True},
    'compact_ops': {**MEMORY_POLICY_DEFAULTS, 'mem_default_stability_days': 7.0, 'mem_deep_stability_days': 30.0,
                    'mem_prune_min_score': .25, 'mem_boost_factor': 1.3, 'mem_max_items_per_zone': 200,
                    'mem_default_recall_tokens': 800},
    'high_retention': {**MEMORY_POLICY_DEFAULTS, 'mem_default_stability_days': 60.0, 'mem_deep_stability_days': 180.0,
                       'mem_prune_min_score': .08, 'mem_boost_factor': 1.8, 'mem_max_items_per_zone': 2000},
}


class Profile(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    user_id: str
    display_name: str
    style_note: str = ''


class Preset(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str
    name: str
    description: str = ''
    scope: str = ''
    mcp_target: Literal['private', 'public', 'philosophy'] = 'private'
    prefix: str = Field('', max_length=8000)


class CorpusProbe(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)
    query: str = Field(min_length=1)
    limit: int = Field(6, ge=1, le=12)


class ChannelGrant(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    user_id: str
    enabled: bool
    channels: list[str]
    note: str = ''


class ACLRule(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    subject_id: str
    role: Literal['owner', 'group', 'other']
    group_id: str = ''
    mode_bits: str | None = None
    note: str = ''


class ACLElevation(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    subject_id: str
    elevated_bits: str
    ttl_minutes: int = Field(ge=1, le=10080)
    note: str = ''


class Scope(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    user_id: str
    zone: str = 'personal'


class MemoryPruneRequest(Scope):
    min_score: float | None = Field(None, ge=0, le=1)
    max_items: int | None = Field(None, ge=0, le=50000)


class MemoryArchiveRequest(MemoryPruneRequest):
    zone: str = Field('personal', min_length=1, max_length=96)
    memory_id: str | None = None
    promote_all: bool = False


class MemoryBatchRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, allow_inf_nan=False)
    action: Literal['set_stability', 'pin', 'unpin', 'archive', 'delete']
    user_id: str | None = None
    zone: str | None = None
    memory_ids: list[str] | None = Field(None, min_length=1, max_length=1000)
    stability_days: float | None = Field(None, gt=0, le=MAX_STABILITY_DAYS)

    @model_validator(mode='after')
    def validate_target(self):
        if self.user_id is None and (self.memory_ids is None or self.zone is not None):
            raise ValueError('Specify memory_ids or a user_id with an optional zone')
        for identifier in (self.user_id, self.zone, *(self.memory_ids or ())):
            if identifier is not None:
                safe_identifier(identifier)
        if (self.action == 'set_stability') != (self.stability_days is not None):
            raise ValueError('stability_days is required for set_stability and only valid for that action')
        return self


class MemoryFields(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, allow_inf_nan=False)
    zone: str = Field('personal', min_length=1, max_length=96)
    content: str = Field('', min_length=1, max_length=32000)
    source_type: Literal['verified_case', 'user_explicit', 'auto_distilled', 'chitchat'] = 'auto_distilled'
    utility_score: float = Field(0.0, ge=0, le=1)
    stability_days: float = Field(30.0, gt=0, le=MAX_STABILITY_DAYS)
    is_pinned: bool = False
    resolved: bool = False


class MemoryCreate(MemoryFields):
    user_id: str
    content: str = Field(min_length=1, max_length=32000)


class MemoryUpdate(MemoryFields):
    reinforce_now: bool = False


@dataclass(frozen=True)
class Identity:
    user_id: str | None
    roles: tuple[str, ...]
    auth_mode: str

    @property
    def role(self):
        return self.roles[0]


_ROLE_GROUPS = {
    'admin': ('OAK_ADMIN_GROUPS', 'admins,admin'),
    'reviewer': ('OAK_REVIEWER_GROUPS', 'reviewers,reviewer'),
    'member': ('OAK_MEMBER_GROUPS', 'members,member,users'),
}
_NO_STORE = {'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'}
_URL_UNSAFE = re.compile(r'[\x00-\x20\x7f-\x9f\\]|%0[ad]', re.IGNORECASE)
_UPLOAD_EXTS = {'.docx', '.epub', '.pdf', '.md', '.txt'}
_MAX_UPLOAD_BYTES = 128 * 1024 * 1024


def _safe_upload_name(raw_name: str, allowed_exts=_UPLOAD_EXTS) -> str:
    base = Path(str(raw_name or '').replace('\\', '/')).name.strip().lstrip('.')
    if not base:
        raise ValueError('Invalid upload filename')
    suffix = Path(base).suffix.lower()
    if suffix not in allowed_exts:
        raise ValueError('Unsupported file format')
    cleaned = re.sub(r'[^\w .()（）《》\-]+', '_', base).strip(' .')
    stem = Path(cleaned).stem.strip(' .')[:120] or 'upload'
    return f'{stem}{suffix}'


def _groups(value):
    return set(value.replace(',', ' ').lower().split())


def _parse_url(value):
    if not value or _URL_UNSAFE.search(value) or any(char.isspace() for char in value):
        raise ValueError('Invalid launch URL')
    parsed = urlsplit(value)
    if parsed.netloc:
        if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username is not None:
            raise ValueError('Invalid launch URL authority')
        parsed.port  # Validate the authority's port if present.
    return parsed


def _launch_url(path, public_url):
    if path is None:
        return None
    try:
        if not path.is_file():
            return None
        with path.open('rb') as handle:
            raw = handle.read(8193)
        if len(raw) > 8192:
            return None
        # Permit exactly one conventional line terminator from DSH.
        source = raw.removesuffix(b'\n').removesuffix(b'\r') if raw.endswith(b'\n') else raw
        original = _parse_url(source.decode('utf-8'))
        target = _parse_url(public_url)
        if not original.netloc or not (original.query or original.fragment):
            return None
        if not target.netloc and (target.scheme or not public_url.startswith('/') or public_url.startswith('//')):
            return None
        if '?' in public_url or '#' in public_url:
            return None
        # Only the configured origin and path are allowed in the redirect.
        return target._replace(query=original.query, fragment=original.fragment).geturl()
    except (OSError, ValueError):
        return None


def create_app(store=None, service=None, *, admin_token=None, gateway_token=None, acl_admin_token=None, development=None,
               dsh_launch_file=None, dsh_public_url=None, portal_logout_url=None):
    owns_service = service is None
    service = service or build_service()
    store = store or service.config_store
    admin_token = admin_token if admin_token is not None else os.getenv('ADMIN_TOKEN')
    gateway_token = gateway_token if gateway_token is not None else os.getenv('ADMIN_GATEWAY_TOKEN')
    acl_admin_token = acl_admin_token if acl_admin_token is not None else os.getenv('OAK_ACL_ADMIN_TOKEN')
    development = development if development is not None else os.getenv('ADMIN_DEV_MODE') == '1'
    role_groups = {role: _groups(os.getenv(key, default)) for role, (key, default) in _ROLE_GROUPS.items()}
    if dsh_launch_file is None:
        dsh_launch_file = os.getenv('OAK_DSH_LAUNCH_URL_FILE')
        if not dsh_launch_file and (dsh_home := os.getenv('DSH_HOME')):
            dsh_launch_file = Path(dsh_home) / 'web-launch-url'
    tieba_launch_file = os.getenv('OAK_TIEBA_LAUNCH_URL_FILE', '')
    tieba_launch_path = Path(tieba_launch_file) if tieba_launch_file else None
    tieba_public_url = os.getenv('OAK_TIEBA_DSH_PUBLIC_URL', '/tieba-dsh/')
    launch_path = Path(dsh_launch_file) if dsh_launch_file else None
    public_url = dsh_public_url if dsh_public_url is not None else os.getenv('OAK_DSH_PUBLIC_URL', '/dsh/')
    logout_url = portal_logout_url if portal_logout_url is not None else os.getenv('OAK_PORTAL_LOGOUT_URL', '')

    @asynccontextmanager
    async def lifespan(_):
        yield
        if owns_service:
            service.memory.close()

    def match(value, token):
        return bool(token and compare_digest(value.encode(), ('Bearer ' + token).encode()))

    _session_secret = hashlib.sha256(
        f'oak-session-v1:{admin_token or ""}:{gateway_token or ""}:{os.getpid() if not admin_token else "static"}'.encode()
    ).digest()
    _SESSION_COOKIE = 'oak_session'
    _SESSION_TTL = 7 * 24 * 3600

    def _sign_session(exp: int) -> str:
        payload = base64.urlsafe_b64encode(f'admin:{exp}'.encode()).decode().rstrip('=')
        sig = hmac.new(_session_secret, payload.encode(), hashlib.sha256).hexdigest()
        return f'{payload}.{sig}'

    def _verify_session(cookie_val: str | None) -> bool:
        if not cookie_val or not admin_token or '.' not in cookie_val:
            return False
        payload, sig = cookie_val.split('.', 1)
        expected = hmac.new(_session_secret, payload.encode(), hashlib.sha256).hexdigest()
        if not compare_digest(sig, expected):
            return False
        try:
            padded = payload + '=' * (-len(payload) % 4)
            role, exp_str = base64.urlsafe_b64decode(padded).decode().split(':', 1)
            return role == 'admin' and int(exp_str) > int(datetime.now(UTC).timestamp())
        except Exception:
            return False

    def gateway_user(request):
        for header in ('remote-user', 'x-user-id'):
            values = request.headers.getlist(header)
            if not values:
                continue
            if len(values) == 1:
                try:
                    return safe_identifier(values[0])
                except ValueError:
                    pass
            raise HTTPException(403, 'Invalid gateway user identity')
        return None

    def authorize(request: Request):
        value = request.headers.get('authorization', '')
        if match(value, admin_token):
            return Identity(None, ('admin',), 'token')
        if _verify_session(request.cookies.get(_SESSION_COOKIE)):
            if request.method in {'POST', 'PUT', 'PATCH', 'DELETE'}:
                if request.headers.get('sec-fetch-site') == 'cross-site':
                    raise HTTPException(403, 'Cross-site request refused')
                origins = request.headers.getlist('origin')
                same_origin = f'{request.url.scheme}://{request.url.netloc}'
                if origins and origins != [same_origin]:
                    raise HTTPException(403, 'Cross-origin request refused')
            return Identity(None, ('admin',), 'cookie')
        if match(value, gateway_token):
            user_id = gateway_user(request)
            legacy_admin = request.headers.getlist('x-admin-role') == ['admin']
            if legacy_admin or user_id is not None:
                groups = set()
                for header in ('remote-groups', 'x-user-roles'):
                    for raw in request.headers.getlist(header):
                        groups.update(_groups(raw))
                roles = tuple(role for role, accepted in role_groups.items()
                              if groups & accepted or (role == 'admin' and legacy_admin))
                if roles:
                    return Identity(user_id, roles, 'gateway')
        if development and not (admin_token or gateway_token) and request.client and request.client.host in ('127.0.0.1', '::1'):
            return Identity(gateway_user(request), ('admin',), 'dev')
        raise HTTPException(403, 'Administrator authentication required')

    def require_roles(*roles):
        def check(identity: Identity = Depends(authorize)):
            if identity.role not in roles:
                raise HTTPException(403, 'Insufficient permissions')
            return identity
        return check

    require_admin = require_roles('admin')

    def authorize_acl_bridge(request: Request):
        import ipaddress

        host = request.client.host if request.client else ''
        authorization = request.headers.get('authorization', '')
        if match(authorization, acl_admin_token) and host in ('127.0.0.1', '::1'):
            return True
        if os.getenv('OAK_INTERNAL_ALLOW_PRIVATE') == '1' and match(authorization, acl_admin_token):
            try:
                address = ipaddress.ip_address(host)
                private_networks = ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7')
                if address.is_private and any(address in ipaddress.ip_network(network) for network in private_networks):
                    return True
            except ValueError:
                pass
        require_admin(authorize(request))
        return False

    api = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    authenticated = [Depends(authorize)]
    admin = [Depends(require_roles('admin'))]
    review = [Depends(require_roles('admin', 'reviewer'))]

    @api.exception_handler(ValueError)
    async def validation_error(_, error):
        reason = str(error) if error.args and type(error.args[0]) is str and len(str(error)) <= 120 else 'Invalid input'
        return JSONResponse({'detail': reason}, status_code=422)

    @api.get('/', include_in_schema=False)
    def index():
        # This authentication shell has no data. Every API operation authenticates independently.
        return FileResponse(Path(__file__).with_name('static') / 'index.html', headers={'Cache-Control': 'no-store'})

    static_dir = Path(__file__).with_name('static')
    studio_file = static_dir / 'memory_studio.html'
    studio_paths = {'/memory-studio', '/memory-studio/'}
    studio_headers = {**_NO_STORE, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': (
        "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
        "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    )}

    @api.get('/assets/{asset_name}', include_in_schema=False)
    def static_asset(asset_name: str):
        # Allowlist-style basename check: serves only public UI artwork/scripts under static/assets/.
        if not re.fullmatch(r'[A-Za-z0-9._-]{1,64}\.(?:png|jpg|jpeg|webp|svg|js|css)', asset_name):
            raise HTTPException(status_code=404, detail='Asset not found')
        assets_root = (static_dir / 'assets').resolve()
        candidate = (assets_root / asset_name).resolve()
        if candidate.parent != assets_root or not candidate.is_file():
            raise HTTPException(status_code=404, detail='Asset not found')
        return FileResponse(candidate, headers={
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
        })

    @api.middleware('http')
    async def memory_no_store(request, call_next):
        path = request.url.path
        acl_path = path == '/api/acl' or path.startswith('/api/acl/')
        corpus_probe = path.rstrip('/') == '/api/corpus/probe'
        if corpus_probe and request.method == 'POST' and 'cross-site' in request.headers.getlist('sec-fetch-site'):
            return JSONResponse({'detail': 'Cross-site request refused'}, status_code=403, headers=_NO_STORE)
        protected_write = acl_path or path.rstrip('/') in {'/api/memory/policy', '/api/memory/batch'}
        if protected_write and request.method in {'POST', 'PUT', 'DELETE'}:
            origins = request.headers.getlist('origin')
            same_origin = f'{request.url.scheme}://{request.url.netloc}'
            if 'cross-site' in request.headers.getlist('sec-fetch-site') or (origins and origins != [same_origin]):
                return JSONResponse({'detail': 'Cross-site request refused'}, status_code=403, headers=_NO_STORE)
        response = await call_next(request)
        if path in studio_paths and response.status_code == 403 and request.method == 'GET':
            # Let direct browser visits render the data-free sign-in shell while preserving the 403.
            return FileResponse(studio_file, status_code=403, headers=studio_headers)
        if (acl_path or corpus_probe or path in studio_paths or path in {'/channels', '/channels/', '/qq-admin', '/qq-admin/',
                                             '/api/retention/prune', '/api/memory', '/api/presets', '/api/config'}
                or path.startswith(('/api/memory/', '/api/channels/', '/api/qq/', '/api/presets/', '/api/system/', '/api/tieba-dsh/'))):
            response.headers.update(_NO_STORE)
        return response

    @api.get('/memory-studio', dependencies=admin, include_in_schema=False)
    @api.get('/memory-studio/', dependencies=admin, include_in_schema=False)
    def memory_studio():
        return FileResponse(studio_file, headers=studio_headers)

    @api.get('/channels', include_in_schema=False)
    @api.get('/channels/', include_in_schema=False)
    def channels_hub():
        # Data-free shell supports both portal authentication and direct token sign-in.
        return FileResponse(studio_file.with_name('channels.html'), headers=studio_headers)

    @api.get('/qq-admin', include_in_schema=False)
    @api.get('/qq-admin/', include_in_schema=False)
    def qq_admin():
        return RedirectResponse('/channels', status_code=302, headers=_NO_STORE)

    @api.get('/api/channels/meta', dependencies=admin)
    def channels_meta():
        return JSONResponse({
            'presets': load_preset_catalog(store),
            'contract': channel_contract(),
            'prompt_architecture': prompt_architecture(),
            'compaction': get_compaction_policy(store),
            'acl_model': acl_model(),
        }, headers=_NO_STORE)

    @api.get('/api/acl', dependencies=admin)
    def get_acl():
        return {
            'strict_acl': os.getenv('OAK_STRICT_ACL') == '1' or bool(store.get_config().get('strict_acl', False)),
            'strict_acl_env': os.getenv('OAK_STRICT_ACL') == '1',
            'items': store.list_acl(),
        }

    @api.put('/api/acl/strict', dependencies=admin)
    def set_strict_acl(body: dict, request: Request):
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        enabled = body.get('strict_acl')
        if type(enabled) is not bool:
            raise HTTPException(422, 'strict_acl must be boolean')
        if enabled:
            owners = [row for row in store.list_acl() if row.get('role') == 'owner']
            if not owners and body.get('force') is not True:
                raise HTTPException(409, '请先至少登记一个 owner 管理者主体，再开启全局严格模式（防止被锁在门外）')
        saved = store.update_config({'strict_acl': enabled})
        return {
            'strict_acl': os.getenv('OAK_STRICT_ACL') == '1' or bool(saved.get('strict_acl', False)),
            'strict_acl_env': os.getenv('OAK_STRICT_ACL') == '1',
        }

    def check_bridge_subject(subject_id, bridge):
        if bridge and not re.fullmatch(r'(?:qq:)?[0-9]{1,125}', subject_id):
            raise HTTPException(403, 'QQ subject required')

    @api.get('/api/acl/resolve')
    def resolve_acl(subject_id: str, bridge: bool = Depends(authorize_acl_bridge)):
        check_bridge_subject(subject_id, bridge)
        return store.resolve_acl(subject_id)

    @api.put('/api/acl', dependencies=admin)
    def put_acl(rule: ACLRule):
        return store.upsert_acl(**rule.model_dump())

    @api.post('/api/acl/elevate')
    def elevate_acl(lease: ACLElevation, bridge: bool = Depends(authorize_acl_bridge)):
        check_bridge_subject(lease.subject_id, bridge)
        if bridge and lease.elevated_bits not in ('rw-', 'rwx', 'r-x'):
            raise HTTPException(422, 'Unsupported QQ elevation bits')
        return store.grant_temp_elevation(**lease.model_dump())

    @api.delete('/api/acl/{subject_id}')
    def delete_acl(subject_id: str, temp_only: bool = False, bridge: bool = Depends(authorize_acl_bridge)):
        check_bridge_subject(subject_id, bridge)
        if temp_only:
            return {'revoked': store.revoke_temp_elevation(subject_id)}
        if bridge:
            raise HTTPException(403, 'Only temporary ACL revocation is permitted')
        return {'deleted': store.delete_acl(subject_id)}

    @api.get('/api/channels/compaction', dependencies=admin)
    def get_channels_compaction():
        return JSONResponse(get_compaction_policy(store), headers=_NO_STORE)

    @api.put('/api/channels/compaction', dependencies=admin)
    def put_channels_compaction(body: dict, request: Request):
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        return JSONResponse(save_compaction_policy(store, body), headers=_NO_STORE)

    @api.get('/api/system/services', dependencies=admin)
    def system_services():
        return JSONResponse(get_system_services(), headers=_NO_STORE)

    @api.post('/api/system/restart/{service_id}', dependencies=admin)
    def system_restart(service_id: str, request: Request):
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        return JSONResponse(restart_system_service(service_id), headers=_NO_STORE)

    @api.get('/api/presets', dependencies=admin)
    def get_presets():
        return load_preset_catalog(store)

    @api.post('/api/presets', dependencies=admin)
    def save_preset(preset: Preset, request: Request):
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        return store.upsert_custom_preset(**preset.model_dump())

    @api.delete('/api/presets/{preset_id}', dependencies=admin)
    def delete_preset(preset_id: str, request: Request):
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        try:
            deleted = store.delete_custom_preset(preset_id)
        except PermissionError as error:
            raise HTTPException(409, str(error)) from None
        if not deleted:
            raise HTTPException(404, 'Custom preset not found')
        return deleted

    @api.get('/api/channels/list', dependencies=admin)
    def channels_list():
        return JSONResponse({'channels': list_configured_channels()}, headers=_NO_STORE)

    @api.get('/api/channels/{operation}', dependencies=admin)
    def channel_read(operation: str, request: Request, channel: str = 'qq'):
        if operation not in {'overview', 'chats', 'read', 'stats', 'persona', 'get-model', 'list-models'}:
            raise HTTPException(405, 'Use POST for channel mutations')
        arguments = dict(request.query_params)
        arguments.pop('channel', None)
        if 'lines' in arguments:
            arguments['lines'] = int(arguments['lines'])
        payload = channel_console_call(operation, arguments, channel=channel)
        if operation == 'overview' and channel == 'qq' and isinstance(payload, dict):
            payload = _reconcile_qq_pins_in_overview(payload)
        return JSONResponse(payload, headers=_NO_STORE)

    @api.post('/api/internal/extract-memories')
    def internal_extract_memories(body: dict, request: Request):
        import ipaddress

        host = request.client.host if request.client else ''
        allow_private = os.getenv('OAK_INTERNAL_EXTRACT_ALLOW_PRIVATE') == '1'
        private_source = False
        if allow_private:
            try:
                address = ipaddress.ip_address(host)
                # is_private also includes documentation ranges on supported Python versions.
                networks = ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7')
                private_source = address.is_private and any(
                    address in ipaddress.ip_network(network) for network in networks)
            except ValueError:
                pass
        if host not in ('127.0.0.1', '::1') and not private_source:
            raise HTTPException(403, 'Internal extraction access required')
        authorization = request.headers.get('authorization', '')
        if not (match(authorization, admin_token) or match(authorization, acl_admin_token)):
            raise HTTPException(403, 'Internal extraction token required')
        if not (private_source and match(authorization, acl_admin_token)):
            authorize_acl_bridge(request)
        if not isinstance(body, dict):
            raise HTTPException(422, 'Invalid extraction payload')
        from mcp_hub.channel_memory import OpenAICompatModel, extract_memories_from_timeline
        chat_kind = body.get('chatKind')
        events = body.get('events')
        if chat_kind not in ('private', 'group', 'forum') or not isinstance(events, list) or len(events) > 120:
            raise HTTPException(422, 'Invalid chatKind or events')
        override = body.get('modelOverride')
        if override is not None and not isinstance(override, dict):
            raise HTTPException(422, 'Invalid modelOverride')
        cfg = override or {}
        base_url = str(cfg.get('baseUrl') or os.getenv('OAK_EXTRACT_MODEL_URL') or 'https://vibeai.tech/v1').strip()
        model_id = str(cfg.get('modelId') or os.getenv('OAK_EXTRACT_MODEL_ID') or 'gpt-6.2-sol').strip()
        api_key = cfg.get('apiKey')
        if not isinstance(api_key, str) or not api_key.strip():
            cred_dir = os.getenv('CREDENTIALS_DIRECTORY', '').strip()
            candidates = []
            if os.getenv('OAK_EXTRACT_KEY_FILE'):
                candidates.append(Path(os.getenv('OAK_EXTRACT_KEY_FILE')))
            if cred_dir:
                candidates.append(Path(cred_dir) / 'vibeai.key')
            candidates.append(Path('/etc/open-agent-kit/vibeai.key'))
            api_key = ''
            for key_path in candidates:
                try:
                    value = key_path.read_text(encoding='utf-8').strip()
                    if value:
                        api_key = value
                        break
                except OSError:
                    continue
        if not api_key:
            api_key = os.getenv('OAK_EXTRACT_API_KEY', '').strip() or os.getenv('VIBEAI_API_KEY', '').strip()
        if not api_key:
            raise HTTPException(503, 'Shared extraction model key unavailable')
        temp = cfg.get('temperature', 0.2)
        max_tokens = cfg.get('maxTokens', 1200)
        reasoning_effort = cfg.get('reasoningEffort', '')
        try:
            temp = float(temp)
            max_tokens = int(max_tokens)
            if not (0.0 <= temp <= 2.0) or not (200 <= max_tokens <= 8192):
                raise ValueError('out of range')
            model = OpenAICompatModel(base_url, model_id, api_key, timeout=60, reasoning_effort=str(reasoning_effort or ''))
        except ValueError:
            raise HTTPException(422, 'Invalid extraction model configuration') from None
        result = extract_memories_from_timeline(
            ask=model.ask,
            events=events,
            chat_kind=chat_kind,
            date_label=str(body.get('dateLabel') or ''),
            time_label=str(body.get('timeLabel') or ''),
            owner_checker=(lambda uid: store.resolve_acl(str(uid)).get('role') == 'owner') if chat_kind in ('group', 'private') else None,
            max_tokens=max_tokens,
            temperature=temp,
        )
        return JSONResponse(result, headers=_NO_STORE)

    @api.post('/api/channels/{operation}', dependencies=admin)
    def channel_operation(operation: str, body: dict, request: Request, channel: str | None = None):
        from .channel_hub import channel_console_call
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        arguments = body.copy()
        selected = channel if channel is not None else arguments.get('channel', 'qq')
        arguments.pop('channel', None)
        result = channel_console_call(operation, arguments) if selected == 'qq' else channel_console_call(operation, arguments, channel=selected)
        return JSONResponse(result, headers=_NO_STORE)

    @api.post('/api/qq/{operation}', dependencies=admin)
    def qq_operation(operation: str, body: dict, request: Request):
        from .qq_console import qq_console_call
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        return JSONResponse(qq_console_call(operation, body), headers=_NO_STORE)

    @api.get('/healthz', dependencies=authenticated)
    def healthz():
        return {'status': 'ok'}

    @api.post('/api/session')
    def create_session(request: Request, identity: Identity = Depends(authorize)):
        if identity.role != 'admin':
            raise HTTPException(403, 'Admin required')
        response = JSONResponse({'ok': True, 'auth_mode': identity.auth_mode}, headers=_NO_STORE)
        if admin_token and identity.auth_mode in ('token', 'cookie'):
            exp = int(datetime.now(UTC).timestamp()) + _SESSION_TTL
            response.set_cookie(
                _SESSION_COOKIE, _sign_session(exp),
                max_age=_SESSION_TTL, httponly=True, samesite='lax',
                secure=(request.url.scheme == 'https'), path='/',
            )
        return response

    @api.delete('/api/session')
    def delete_session():
        response = JSONResponse({'ok': True}, headers=_NO_STORE)
        response.delete_cookie(_SESSION_COOKIE, path='/')
        return response

    @api.get('/api/me')
    def me(identity: Identity = Depends(authorize)):
        privileged = identity.role == 'admin'
        return JSONResponse({
            'user_id': identity.user_id,
            'role': identity.role,
            'roles': list(identity.roles),
            'auth_mode': identity.auth_mode,
            'dsh_available': privileged and _launch_url(launch_path, public_url) is not None,
            'tieba_dsh_available': privileged and _launch_url(tieba_launch_path, tieba_public_url) is not None,
            'philosophy_upload_available': privileged and os.getenv('OAK_DOCS_COLLECTION') == PHILOSOPHY_COLLECTION,
            'corpus_docs_available': privileged,
            'corpus_upload_available': privileged and os.getenv('OAK_DOCS_COLLECTION') != PHILOSOPHY_COLLECTION,
            'corpus_sync_enabled': privileged and bool(os.getenv('OAK_CORPUS_SYNC_ROOT', '').strip()),
            'logout_url': logout_url,
            'capabilities': {
                'config': privileged,
                'profiles_all': privileged,
                'self_profile': False,
                'memory_all': privileged,
                'self_memory': False,
                'drafts': identity.role in ('admin', 'reviewer'),
                'dsh_launch': privileged,
                'channel_grants': privileged,
                'self_access': identity.role == 'member',
            },
        }, headers=_NO_STORE)

    def require_launch_url():
        url = _launch_url(launch_path, public_url)
        if url is None:
            raise HTTPException(404, 'DSH launch URL unavailable', headers=_NO_STORE)
        return url

    @api.get('/api/dsh/enter', dependencies=admin)
    def enter_dsh():
        return RedirectResponse(require_launch_url(), status_code=302, headers=_NO_STORE)

    @api.post('/api/dsh/launch', dependencies=admin)
    def launch_dsh():
        return JSONResponse({'launch_url': require_launch_url()}, headers=_NO_STORE)

    def require_tieba_launch_url():
        url = _launch_url(tieba_launch_path, tieba_public_url)
        if url is None:
            raise HTTPException(404, 'Tieba DSH launch URL unavailable', headers=_NO_STORE)
        return url

    @api.get('/api/tieba-dsh/enter', dependencies=admin)
    def enter_tieba_dsh():
        return RedirectResponse(require_tieba_launch_url(), status_code=302, headers=_NO_STORE)

    @api.post('/api/tieba-dsh/launch', dependencies=admin)
    def launch_tieba_dsh(request: Request):
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        return JSONResponse({'launch_url': require_tieba_launch_url()}, headers=_NO_STORE)

    @api.get('/api/config', dependencies=admin)
    def get_config():
        return store.get_config()

    @api.get('/api/models', dependencies=authenticated)
    def get_models():
        return sorted(store.models)

    @api.put('/api/config', dependencies=admin)
    def put_config(updates: dict):
        """Update runtime settings, including the orthodox_marxist persona."""
        return store.update_config(updates)

    @api.post('/api/cache/refresh', dependencies=admin)
    def refresh():
        return {'kb_epoch': store.increment_epoch()}

    @api.post('/api/retention/prune', dependencies=admin)
    def prune(scope: MemoryPruneRequest):
        result = service.run_retention_prune(Principal(scope.user_id, scope.user_id), zone=scope.zone,
                                             min_score=scope.min_score, max_items=scope.max_items)
        if isinstance(scope.user_id, str) and scope.user_id.startswith('group-'):
            _sync_qq_pins_for_group(scope.user_id)
        return result

    @api.post('/api/memory/archive-now', dependencies=admin)
    def archive_now(body: MemoryArchiveRequest):
        user_id = safe_identifier(body.user_id)
        zone = safe_identifier(body.zone)
        retention = getattr(service, 'retention', None)
        if retention is None:
            raise HTTPException(503, 'Retention archive unavailable')
        if body.memory_id is not None:
            memory_id = safe_identifier(body.memory_id)
            target = next((item for item in service.memory.list_items(user_id, zone) if item.memory_id == memory_id), None)
            if target is None:
                raise HTTPException(404, 'Memory not found')
            changed = retention.archive.save(target, retention.sync_archive)
            if changed:
                store.increment_epoch()
            return JSONResponse({'promoted': [memory_id] if changed else [], 'already_archived': not changed,
                                 'deleted': [], 'protected': int(target.is_pinned or target.source_type == 'verified_case'),
                                 'archive_count': retention.archive.count_items(user_id),
                                 'kb_epoch': store.get_config()['kb_epoch']}, headers=_NO_STORE)
        if body.promote_all:
            promoted, skipped = [], 0
            for item in service.memory.list_items(user_id, zone):
                if retention.archive.save(item, retention.sync_archive):
                    promoted.append(item.memory_id)
                else:
                    skipped += 1
            if promoted:
                store.increment_epoch()
            return JSONResponse({'promoted': promoted, 'already_archived': skipped, 'deleted': [], 'protected': 0,
                                 'archive_count': retention.archive.count_items(user_id),
                                 'kb_epoch': store.get_config()['kb_epoch']}, headers=_NO_STORE)
        policy = store.get_memory_policy()
        result = retention.prune_and_archive(
            user_id, zone,
            max_items=policy['mem_max_items_per_zone'] if body.max_items is None else body.max_items,
            min_score=policy['mem_prune_min_score'] if body.min_score is None else body.min_score,
        )
        if isinstance(user_id, str) and user_id.startswith('group-'):
            _sync_qq_pins_for_group(user_id)
        return JSONResponse({**result, 'archive_count': retention.archive.count_items(user_id),
                             'kb_epoch': store.get_config()['kb_epoch']}, headers=_NO_STORE)

    @api.get('/api/corpus/stats', dependencies=admin)
    def corpus_stats():
        data_root = Path(os.getenv('OAK_DATA_DIR', str(Path(store.path).parent))).resolve()
        collection = os.getenv('OAK_DOCS_COLLECTION') or getattr(service, 'document_namespace', PHILOSOPHY_COLLECTION)
        parent_stats = {'parents': 0, 'chunks': 0, 'works': 0}
        backend = getattr(service, 'document_backend', None)
        parent_store = getattr(backend, 'parent_store', None)
        if parent_store is None:
            parent_path = getattr(backend, 'parent_store_path', None) or (data_root / PARENT_STORE_FILENAME)
            if Path(parent_path).is_file():
                parent_store = ParentStore(parent_path, read_only=True)
        if parent_store is not None:
            try:
                parent_stats = parent_store.stats()
            except Exception:
                pass
        manifest_name = 'philosophy_manifest.json' if collection == PHILOSOPHY_COLLECTION else 'docs_manifest.json'
        manifest_path = data_root / manifest_name
        manifest_works, manifest_chunks = 0, 0
        if manifest_path.is_file():
            try:
                manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
                files = manifest.get('files', {})
                if isinstance(files, dict):
                    manifest_works = len(files)
                    manifest_chunks = sum(len(entry.get('chunk_ids', ())) for entry in files.values() if isinstance(entry, dict))
            except Exception:
                pass
        milvus_rows = None
        client = getattr(backend, 'client', None)
        if client is not None and hasattr(client, 'get_collection_stats'):
            try:
                raw_stats = client.get_collection_stats(collection_name=collection)
                if isinstance(raw_stats, dict) and 'row_count' in raw_stats:
                    milvus_rows = int(raw_stats['row_count'])
            except Exception:
                pass
        child_count = manifest_chunks or parent_stats['chunks'] or (milvus_rows if milvus_rows is not None else 0)
        work_count = max(parent_stats['works'], manifest_works)
        return JSONResponse({
            'collection': collection,
            'child_chunks': child_count,
            'parent_count': parent_stats['parents'],
            'work_count': work_count,
            'milvus_rows': milvus_rows,
            'manifest_chunks': manifest_chunks,
            'kb_epoch': store.get_config().get('kb_epoch', 0),
        }, headers=_NO_STORE)

    def _active_corpus_pipeline():
        from mcp_hub.parent_store import PARENT_STORE_FILENAME, ParentStore
        from pipelines.ingest_pipeline import ENTERPRISE_EXTENSIONS, IngestPipeline
        data_root = Path(os.getenv('OAK_DATA_DIR', str(Path(store.path).parent))).resolve()
        collection = os.getenv('OAK_DOCS_COLLECTION') or getattr(service, 'document_namespace', DOCS_COLLECTION)
        manifest_name = 'philosophy_manifest.json' if collection == PHILOSOPHY_COLLECTION else 'docs_manifest.json'
        backend = getattr(service, 'document_backend', None)
        parent_store = None if collection == PHILOSOPHY_COLLECTION or backend is None else ParentStore(
            getattr(backend, 'parent_store_path', None) or (data_root / PARENT_STORE_FILENAME)
        )
        return data_root, collection, IngestPipeline(
            backend, store.increment_epoch, data_root / manifest_name,
            extensions=ENTERPRISE_EXTENSIONS, parent_store=parent_store,
        )

    @api.get('/api/corpus/docs', dependencies=admin)
    def list_corpus_docs():
        _, collection, pipeline = _active_corpus_pipeline()
        items = pipeline.list_sources()
        return JSONResponse({
            'collection': collection,
            'manifest': pipeline.manifest.name,
            'total_docs': len(items),
            'total_chunks': sum(row['chunk_count'] for row in items),
            'kb_epoch': store.get_config()['kb_epoch'],
            'items': items,
        }, headers=_NO_STORE)

    @api.post('/api/corpus/probe', dependencies=admin)
    def probe_corpus(body: CorpusProbe):
        collection = os.getenv('OAK_DOCS_COLLECTION') or getattr(service, 'document_namespace', DOCS_COLLECTION)
        backend = getattr(service, 'document_backend', None)
        started = perf_counter()
        matches = backend.retrieve_docs(body.query, body.limit) if backend is not None else []
        elapsed_ms = round((perf_counter() - started) * 1000, 2)
        items = [{'source': item.source, 'score': round(float(item.score), 4),
                  'parent_id': item.parent_id, 'text': item.text[:1800], 'chars': len(item.text)}
                 for item in matches]
        return JSONResponse({'collection': collection, 'query': body.query, 'limit': body.limit,
                             'elapsed_ms': elapsed_ms, 'count': len(items), 'items': items}, headers=_NO_STORE)

    @api.post('/api/corpus/upload', dependencies=admin)
    async def upload_corpus_doc(request: Request, filename: str, category: str = ''):
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        from pipelines.ingest_pipeline import ENTERPRISE_EXTENSIONS
        data_root, collection, pipeline = _active_corpus_pipeline()
        if collection == PHILOSOPHY_COLLECTION:
            raise HTTPException(400, 'Use /api/philosophy/upload when philosophy collection is active')
        if pipeline.backend is None:
            raise HTTPException(503, 'Document backend unavailable')
        safe_name = _safe_upload_name(filename, ENTERPRISE_EXTENSIONS)
        payload = bytearray()
        async for chunk in request.stream():
            payload.extend(chunk)
            if len(payload) > _MAX_UPLOAD_BYTES:
                raise HTTPException(413, 'File exceeds 128 MiB upload limit')
        if not payload:
            raise HTTPException(422, 'Empty upload payload')
        clean_cat = re.sub(r'[^A-Za-z0-9_-]+', '-', category.strip()).strip('-')[:48]
        relative = f'{clean_cat}/{safe_name}' if clean_cat else safe_name
        uploads_dir = data_root / 'docs_uploads'
        target = uploads_dir / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(f'.{target.name}.{uuid4().hex}.tmp')
        try:
            tmp.write_bytes(bytes(payload))
            tmp.replace(target)
        finally:
            tmp.unlink(missing_ok=True)
        result = pipeline.ingest_file(relative, bytes(payload))
        return JSONResponse({
            'ok': True,
            'file': relative,
            'collection': collection,
            'result': result,
        }, headers=_NO_STORE)

    @api.delete('/api/corpus/docs', dependencies=admin)
    def delete_corpus_doc(source: str, request: Request):
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        data_root, collection, pipeline = _active_corpus_pipeline()
        if pipeline.backend is None:
            raise HTTPException(503, 'Document backend unavailable')
        clean_source = source.replace('\\', '/').lstrip('/')
        if not clean_source or '..' in Path(clean_source).parts:
            raise ValueError('invalid_source_name')
        if collection == PHILOSOPHY_COLLECTION:
            # Philosophy has its own chunking revision and manifest metadata.
            # Take the ingestion lock and remove only the selected source.
            lock_path = pipeline.manifest.with_name(pipeline.manifest.name + '.lock.sqlite')
            with closing(sqlite3.connect(lock_path, timeout=60)) as lock:
                lock.execute('BEGIN IMMEDIATE')
                if not pipeline.manifest.is_file():
                    raise HTTPException(404, 'Document not found in corpus manifest')
                manifest = json.loads(pipeline.manifest.read_text(encoding='utf-8'))
                if (manifest.get('version') != 1 or manifest.get('collection') != PHILOSOPHY_COLLECTION
                        or not isinstance(manifest.get('files'), dict)):
                    raise HTTPException(409, 'Invalid philosophy manifest')
                entry = manifest['files'].get(clean_source)
                if entry is None:
                    raise HTTPException(404, 'Document not found in corpus manifest')
                deleted_ids = entry.get('chunk_ids', [])
                if deleted_ids:
                    pipeline.backend.delete_docs(deleted_ids)
                parent_path = getattr(pipeline.backend, 'parent_store_path', None) or (data_root / PARENT_STORE_FILENAME)
                if Path(parent_path).is_file():
                    ParentStore(parent_path).delete_chunks(deleted_ids)
                del manifest['files'][clean_source]
                epoch = store.increment_epoch()
                pipeline._write(manifest)
                result = {'deleted': [clean_source], 'chunks_deleted': len(deleted_ids), 'kb_epoch': epoch}
        else:
            result = pipeline.delete_sources([clean_source])
            if not result['deleted']:
                raise HTTPException(404, 'Document not found in corpus manifest')
            upload_file = (data_root / 'docs_uploads' / clean_source).resolve()
            if upload_file.is_relative_to((data_root / 'docs_uploads').resolve()) and upload_file.is_file():
                upload_file.unlink(missing_ok=True)
        return JSONResponse({'ok': True, 'collection': collection, **result}, headers=_NO_STORE)

    @api.post('/api/corpus/sync', dependencies=admin)
    def sync_corpus_dir(body: dict, request: Request):
        if request.headers.get('sec-fetch-site') == 'cross-site':
            raise HTTPException(403, 'Cross-site request refused')
        raw_root = os.getenv('OAK_CORPUS_SYNC_ROOT', '').strip()
        if not raw_root:
            raise HTTPException(400, 'OAK_CORPUS_SYNC_ROOT is not configured')
        allowed_root = Path(raw_root).resolve()
        sub = str(body.get('source_dir') or '').strip()
        target = (allowed_root / sub).resolve() if sub else allowed_root
        if not target.is_relative_to(allowed_root) or not target.is_dir():
            raise HTTPException(403, 'Target sync directory must reside inside OAK_CORPUS_SYNC_ROOT')
        _, collection, pipeline = _active_corpus_pipeline()
        if collection == PHILOSOPHY_COLLECTION:
            raise HTTPException(400, 'Directory sync is only enabled for general/enterprise collections')
        if pipeline.backend is None:
            raise HTTPException(503, 'Document backend unavailable')
        prune_missing = body.get('prune_missing', True)
        if type(prune_missing) is not bool:
            raise HTTPException(422, 'prune_missing must be boolean')
        stats = pipeline.run(target, split_long_lines=True, prune_missing=prune_missing)
        return JSONResponse({'ok': True, 'collection': collection, 'source_dir': str(target), 'stats': stats}, headers=_NO_STORE)

    @api.get('/api/my/access')
    def get_my_access(identity: Identity = Depends(require_roles('member'))):
        grant = store.get_channel_grant(identity.user_id)
        access = {'user_id': identity.user_id, 'enabled': False, 'channels': [], 'note': ''}
        if grant is not None:
            access = {key: grant[key] for key in access}
        return JSONResponse(access, headers=_NO_STORE)

    @api.get('/api/channel-grants', dependencies=admin)
    def get_channel_grants():
        return JSONResponse(store.list_channel_grants(), headers=_NO_STORE)

    @api.put('/api/channel-grants', dependencies=admin)
    def put_channel_grant(grant: ChannelGrant):
        return JSONResponse(store.upsert_channel_grant(**grant.model_dump()), headers=_NO_STORE)

    @api.delete('/api/channel-grants', dependencies=admin)
    def delete_channel_grant(user_id: str):
        return JSONResponse({'deleted': store.delete_channel_grant(user_id)}, headers=_NO_STORE)

    @api.get('/api/profiles', dependencies=admin)
    def get_profiles():
        return store.list_profiles()

    @api.put('/api/profiles', dependencies=admin)
    def put_profile(profile: Profile):
        return store.upsert_profile(**profile.model_dump())

    @api.delete('/api/profiles', dependencies=admin)
    def delete_profile(user_id: str):
        return {'deleted': store.delete_profile(user_id)}

    def _alias_map():
        aliases = {'tieba_forum': '贴吧哲学机器人'}
        try:
            for row in store.list_profiles():
                uid = str(row.get('user_id') or '').strip()
                name = str(row.get('display_name') or '').strip()
                if not uid or not name:
                    continue
                aliases[uid] = name
                if uid.startswith('group-'):
                    aliases.setdefault(f'feishu:group:{uid[6:]}', name)
                    aliases.setdefault(uid[6:], name)
                elif uid.startswith('feishu:group:'):
                    aliases.setdefault(f'group-{uid[13:]}', name)
                    aliases.setdefault(uid[13:], name)
                elif uid.startswith('feishu-'):
                    aliases.setdefault(uid[7:], name)
                elif uid.startswith('ou_'):
                    aliases.setdefault(f'feishu-{uid}', name)
        except Exception:
            pass
        return aliases

    def _enrich_owner_labels(rows):
        aliases = _alias_map()
        for row in rows:
            uid = row.get('user_id')
            if uid in aliases:
                row['display_label'] = aliases[uid]
        return rows

    @api.get('/api/aliases', dependencies=admin)
    def get_aliases():
        return JSONResponse(_alias_map(), headers=_NO_STORE)

    def memory_payload(items):
        now = datetime.now(UTC)
        rows = []
        for item in items:
            row = asdict(item)
            # Older records may have been stored without a time zone.
            score_time = now if item.last_accessed_at.tzinfo is not None else now.replace(tzinfo=None)
            row['retention_score'] = retention_score(item, score_time)
            rows.append(row)
        return rows

    def items_by_user():
        list_users = getattr(service.memory, 'list_users', None)
        if callable(list_users):
            for user_id in list_users():
                yield from service.memory.list_items(user_id)

    @api.get('/api/memory', dependencies=admin)
    def list_memory(user_id: str):
        return _enrich_owner_labels(memory_payload(service.memory.list_items(user_id)))

    @api.get('/api/memory/summary', dependencies=admin)
    def memory_summary():
        list_owners = getattr(service.memory, 'list_owners', None)
        if callable(list_owners):
            owners = list_owners()
        else:
            groups = {}
            for item in items_by_user():
                key = (item.user_id, item.zone)
                owner = groups.setdefault(key, {'user_id': item.user_id, 'zone': item.zone, 'count': 0, 'pinned': 0})
                owner['count'] += 1
                owner['pinned'] += int(item.is_pinned)
            owners = [groups[key] for key in sorted(groups)]
        _enrich_owner_labels(owners)
        return JSONResponse({'owners': owners, 'total': sum(owner['count'] for owner in owners),
                             'collection': MEMORY_COLLECTION}, headers=_NO_STORE)

    @api.get('/api/memory/all', dependencies=admin)
    def all_memory(limit: int = Query(100, ge=1, le=500), offset: int = Query(0, ge=0, le=2**63 - 1)):
        list_all = getattr(service.memory, 'list_all_items', None)
        if callable(list_all):
            items = list_all(limit=limit, offset=offset)
        else:
            items = sorted(items_by_user(), key=lambda item: (
                -item.last_accessed_at.replace(tzinfo=item.last_accessed_at.tzinfo or UTC).timestamp(),
                -item.created_at.replace(tzinfo=item.created_at.tzinfo or UTC).timestamp(), item.memory_id,
            ))[offset:offset + limit]
        return JSONResponse(jsonable_encoder(_enrich_owner_labels(memory_payload(items))), headers=_NO_STORE)

    @api.get('/api/memory/policy', dependencies=admin)
    def get_memory_policy():
        return {'policy': store.get_memory_policy(), 'presets': _MEMORY_POLICY_PRESETS}

    @api.put('/api/memory/policy', dependencies=admin)
    def save_memory_policy(updates: dict):
        return {'policy': store.save_memory_policy(updates), 'presets': _MEMORY_POLICY_PRESETS}

    @api.post('/api/memory/batch', dependencies=admin)
    def batch_memory(body: MemoryBatchRequest):
        retention = getattr(service, 'retention', None)
        if body.action == 'archive' and retention is None:
            raise HTTPException(503, 'Retention archive unavailable')
        candidates = (service.memory.list_items(body.user_id, body.zone) if body.user_id is not None
                      else items_by_user())
        result = {'updated': [], 'deleted': [], 'promoted': [], 'failed': []}
        if body.memory_ids is not None:
            matches = {mid: [] for mid in body.memory_ids}
            for item in candidates:
                if item.memory_id in matches:
                    matches[item.memory_id].append(item)
            targets = []
            for mid, items in matches.items():
                if len(items) == 1:
                    targets.extend(items)
                else:
                    result['failed'].append({'memory_id': mid, 'reason': 'ambiguous_id' if items else 'not_found'})
        else:
            targets = candidates
        touched_groups = set()
        for item in targets:
            mid = item.memory_id
            try:
                if body.action == 'archive':
                    if retention.archive.save(item, retention.sync_archive):
                        result['promoted'].append(mid)
                elif body.action == 'delete':
                    removed = service.memory.delete_ids(item.user_id, [mid])
                    if removed:
                        result['deleted'].extend(removed)
                        if isinstance(item.user_id, str) and item.user_id.startswith('group-'):
                            touched_groups.add(item.user_id)
                    else:
                        result['failed'].append({'memory_id': mid, 'reason': 'not_found'})
                else:
                    if body.action == 'set_stability':
                        cap = service.runtime_switches().get('memory_policy', {}).get('mem_max_stability_days', MAX_STABILITY_DAYS)
                        changes = {'stability_days': min(body.stability_days, cap)}
                    else:
                        changes = {'is_pinned': body.action == 'pin'}
                    saved = service.memory.update_item(item.user_id, mid, **changes)
                    if saved is not None:
                        result['updated'].append(mid)
                        if 'is_pinned' in changes and isinstance(item.user_id, str) and item.user_id.startswith('group-'):
                            touched_groups.add(item.user_id)
                    else:
                        result['failed'].append({'memory_id': mid, 'reason': 'not_found'})
            except Exception:
                _LOG.warning('Failed to apply memory batch action %s to %s', body.action, mid, exc_info=True)
                result['failed'].append({'memory_id': mid, 'reason': 'operation_failed'})
        for group_uid in sorted(touched_groups):
            _sync_qq_pins_for_group(group_uid)
        if any(result[key] for key in ('updated', 'deleted', 'promoted')):
            store.increment_epoch()
        return result

    @api.get('/api/memory/analytics', dependencies=admin)
    def memory_analytics(user_id: str | None = None, sort: Literal[
            'score_desc', 'score_asc', 'stability_desc', 'recent', 'created'] = 'score_desc'):
        items = (service.memory.list_items(safe_identifier(user_id)) if user_id is not None
                 else list(items_by_user()))
        now = datetime.now(UTC)
        days = (0, 7, 15, 30, 60, 90)
        policy = store.get_memory_policy()
        prune_min = policy['mem_prune_min_score']
        healthy_min = .25 if prune_min < .25 else prune_min + (1 - prune_min) * .15
        middle = .5 if healthy_min < .5 else healthy_min + (1 - healthy_min) / 3
        high = .8 if middle < .8 else middle + (1 - middle) / 2
        thresholds = (high, middle, healthy_min, prune_min)
        rows, owners, zones = [], {}, {}
        sources = dict.fromkeys(SOURCE_WEIGHTS, 0)
        buckets = [0] * 5
        for item in items:
            last = item.last_accessed_at.replace(tzinfo=item.last_accessed_at.tzinfo or UTC)
            created = item.created_at.replace(tzinfo=item.created_at.tzinfo or UTC)
            score_time = now if item.last_accessed_at.tzinfo is not None else now.replace(tzinfo=None)
            score = retention_score(item, score_time)
            idle = max(0., (now - last).total_seconds() / 86400)
            protected = item.is_pinned or item.source_type == 'verified_case'
            buckets[sum(score < boundary for boundary in thresholds)] += 1
            state = ('pinned' if protected else 'at_risk' if score < prune_min else
                     'decaying' if score < healthy_min else 'healthy')
            crossing = None
            if not protected:
                crossing = (max(0., (last - now).total_seconds() / 86400) + item.stability_days *
                            (math.log2(score) - math.log2(prune_min)) if score >= prune_min else 0.)
                crossing = min(crossing, max(0., MAX_IDLE_DAYS - idle))
            rows.append({**asdict(item), 'retention_score': score,
                         'age_days': max(0., (now - created).total_seconds() / 86400), 'idle_days': idle,
                         'decay_factor': math.exp(-math.log(2.) * idle / item.stability_days),
                         'days_to_threshold': crossing, 'health_state': state,
                         'projected_curve': [retention_score(item, score_time + timedelta(days=day)) for day in days]})
            key = (item.user_id, item.zone)
            owner = owners.setdefault(key, {'user_id': item.user_id, 'zone': item.zone, 'count': 0, 'pinned': 0})
            owner['count'] += 1
            owner['pinned'] += int(item.is_pinned)
            sources[item.source_type] += 1
            zone = zones.setdefault(item.zone, dict.fromkeys(SOURCE_WEIGHTS, 0))
            zone[item.source_type] += 1
        order = {
            'score_desc': lambda row: -row['retention_score'], 'score_asc': lambda row: row['retention_score'],
            'stability_desc': lambda row: -row['stability_days'],
            'recent': lambda row: -row['last_accessed_at'].replace(tzinfo=row['last_accessed_at'].tzinfo or UTC).timestamp(),
            'created': lambda row: -row['created_at'].replace(tzinfo=row['created_at'].tzinfo or UTC).timestamp(),
        }[sort]
        rows.sort(key=lambda row: (order(row), row['memory_id']))
        states = Counter(row['health_state'] for row in rows)
        retention = getattr(service, 'retention', None)
        archive_count = retention.archive.count_items(user_id) if retention else 0
        total = len(rows)
        return {
            'as_of': now, 'collection': MEMORY_COLLECTION,
            'backend': 'mem0' if isinstance(service.memory, Mem0Adapter) else 'sqlite',
            'projection_days': days, 'health_breakdown': {state: states[state] for state in ('pinned', 'healthy', 'decaying', 'at_risk')},
            'summary': {'total': total, 'pinned': sum(row['is_pinned'] for row in rows), 'decaying_count': sum(buckets[-2:]),
                        'healthy_count': states['healthy'] + states['pinned'], 'archive_count': archive_count,
                        'avg_score': sum(row['retention_score'] for row in rows) / max(total, 1),
                        'avg_stability_days': sum(row['stability_days'] for row in rows) / max(total, 1),
                        'owners': [owners[key] for key in sorted(owners)]},
            'policy': policy,
            'formula': {'source_weights': SOURCE_WEIGHTS, 'default_prune_min_score': prune_min,
                        'default_cooldown_hours': policy['mem_cooldown_hours'], 'default_boost': policy['mem_boost_factor'],
                        'deep_boost': policy['mem_deep_boost_factor'], 'max_stability_days': policy['mem_max_stability_days'],
                         'hard_max_stability_days': MAX_STABILITY_DAYS},
            'decay_buckets': [{'min': low, 'max': upper, 'count': count} for low, upper, count in zip(
                (*thresholds, 0.), (None, *thresholds), buckets, strict=True)],
            'source_distribution': {'by_source': sources, 'by_zone': zones}, 'items': rows,
        }

    @api.get('/api/memory/integrity', dependencies=admin)
    def memory_integrity():
        items = list(items_by_user())
        ids = Counter(item.memory_id for item in items)
        scopes = Counter((item.user_id, item.zone, item.content_hash) for item in items)
        archive = getattr(getattr(service, 'retention', None), 'archive', None)
        entries = [entry for owner in {item.user_id for item in items}
                   for entry in archive.list_items(owner)] if archive else []
        active_keys = {(item.user_id, item.zone, item.memory_id) for item in items}
        overlaps = sum((entry['user_id'], *Path(entry['path']).with_suffix('').parts) in active_keys
                       for entry in entries)
        return JSONResponse({'active_records': len(items), 'unique_memory_ids': len(ids),
            'duplicate_memory_ids': sum(count - 1 for count in ids.values()),
            'duplicate_contents_in_scope': sum(count - 1 for count in scopes.values()),
            'archive_snapshots': archive.count_items() if archive else 0, 'active_archive_overlap': overlaps,
            'note': '同一所有者可有多个分区；冷归档快照可与活跃条目共享原 ID，不应自动删除。'}, headers=_NO_STORE)

    @api.get('/api/memory/search', dependencies=admin)
    def search_memory(user_id: str, q: str = Query(min_length=1, max_length=32000),
                      limit: int = Query(10, ge=1, le=25)):
        if not q.strip() or unsafe_reason(q):
            raise ValueError('invalid_memory_query')
        matches = service.memory.search(safe_identifier(user_id), q, limit=limit, touch=False)
        rows = []
        for item, vector_score in matches:
            if item.user_id != user_id or not math.isfinite(vector_score):
                continue
            row, = memory_payload([item])
            row.update(vector_score=vector_score, matched=True,
                       combined_score=.7 * vector_score + .3 * min(1., row['retention_score']))
            rows.append(row)
        rows.sort(key=lambda row: (-row['combined_score'], -row['vector_score'], row['memory_id']))
        for rank, row in enumerate(rows, 1):
            row['rank'] = rank
        return {'items': rows, 'collection': MEMORY_COLLECTION,
                'backend': 'mem0' if isinstance(service.memory, Mem0Adapter) else 'sqlite',
                'ranking': {'vector_weight': .95, 'retention_weight': .05, 'retention_cap': 1.0}}

    @api.post('/api/memory', dependencies=admin, status_code=201)
    def create_memory(body: MemoryCreate):
        values = body.model_dump()
        policy = store.get_memory_policy()
        if 'stability_days' not in body.model_fields_set:
            key = 'mem_deep_stability_days' if body.is_pinned else 'mem_default_stability_days'
            values['stability_days'] = policy[key]
        values['stability_days'] = min(values['stability_days'], policy['mem_max_stability_days'])
        item = MemoryItem.create(**values)
        saved = service.memory.upsert(item, reconcile=False)
        if saved.memory_id != item.memory_id:
            raise HTTPException(409, 'Duplicate memory content in this owner and zone')
        if policy['mem_auto_prune_on_write']:
            service.prune_after_write(item.user_id, item.zone, policy)
        store.increment_epoch()
        return memory_payload([saved])[0]

    def _sync_qq_pins_for_group(user_id: str):
        """Reconcile one group's oak-qq pinned_rules shadow table with the authoritative hot store."""
        if not (isinstance(user_id, str) and user_id.startswith('group-')):
            return
        chat_id = f'group:{user_id[6:]}'
        try:
            items = service.memory.list_items(user_id, 'group')
            valid_ids = [item.memory_id for item in items if item.is_pinned]
            channel_console_call('sync-pins', {'chatId': chat_id, 'ruleIds': valid_ids}, channel='qq')
        except Exception:
            _LOG.warning('Failed to sync oak-qq pinned_rules for %s', user_id, exc_info=True)

    def _sync_qq_pin_change(user_id: str, memory_id: str, *, deleted: bool = False, is_pinned: bool | None = None):
        """Keep oak-qq's local pinned_rules shadow table in sync with the authoritative hot store."""
        if not (isinstance(user_id, str) and user_id.startswith('group-')):
            return
        chat_id = f'group:{user_id[6:]}'
        try:
            if deleted or is_pinned is False:
                channel_console_call('delete-pin', {'chatId': chat_id, 'ruleId': memory_id}, channel='qq')
            else:
                _sync_qq_pins_for_group(user_id)
        except Exception:
            _LOG.warning('Failed to sync oak-qq pinned_rules change for %s/%s', user_id, memory_id, exc_info=True)

    def _reconcile_qq_pins_in_overview(payload: dict) -> dict:
        pins = payload.get('pins')
        if not isinstance(pins, list) or not pins:
            return payload
        group_ids = {
            f'group-{p["chat_id"][6:]}'
            for p in pins
            if isinstance(p, dict) and isinstance(p.get('chat_id'), str) and p['chat_id'].startswith('group:')
        }
        valid_by_chat: dict[str, set[str]] = {}
        for uid in group_ids:
            try:
                items = service.memory.list_items(uid, 'group')
                valid_by_chat[f'group:{uid[6:]}'] = {item.memory_id for item in items if item.is_pinned}
            except Exception:
                return payload
        kept = []
        stale_by_chat: dict[str, list[str]] = {}
        for p in pins:
            chat_id = p.get('chat_id') if isinstance(p, dict) else None
            rule_id = p.get('rule_id') if isinstance(p, dict) else None
            if chat_id in valid_by_chat and rule_id:
                if rule_id in valid_by_chat[chat_id]:
                    kept.append(p)
                else:
                    stale_by_chat.setdefault(chat_id, []).append(rule_id)
            else:
                kept.append(p)
        if stale_by_chat:
            for chat_id, ids in stale_by_chat.items():
                try:
                    channel_console_call('sync-pins', {'chatId': chat_id, 'ruleIds': sorted(valid_by_chat[chat_id])}, channel='qq')
                except Exception:
                    pass
            payload = dict(payload)
            payload['pins'] = kept
            payload['pins_pruned'] = sum(len(v) for v in stale_by_chat.values())
        return payload

    @api.put('/api/memory/{memory_id}', dependencies=admin)
    def update_memory(memory_id: str, user_id: str, body: MemoryUpdate):
        changes = body.model_dump(exclude_unset=True)
        policy = store.get_memory_policy()
        if 'stability_days' in changes:
            changes['stability_days'] = min(changes['stability_days'], policy['mem_max_stability_days'])
        boost = policy['mem_boost_factor'] if body.reinforce_now else DEFAULT_BOOST
        custom_reinforcement = boost != DEFAULT_BOOST
        if custom_reinforcement:
            changes.pop('reinforce_now')
        try:
            item = service.memory.update_item(user_id, memory_id, **changes)
        except ValueError as error:
            if str(error) == 'duplicate_memory_content':
                raise HTTPException(409, 'Duplicate memory content in this owner and zone') from None
            raise
        if item is None:
            raise HTTPException(404, 'Memory not found')
        try:
            if custom_reinforcement:
                # Manual reinforcement is immediate, including when the automatic cooldown is active.
                now = max(datetime.now(item.last_accessed_at.tzinfo), item.last_accessed_at)
                touched = service.memory.touch_ids(user_id, [memory_id], now=now, cooldown_hours=0.0, boost=boost)
                if memory_id not in touched:
                    raise HTTPException(404, 'Memory not found')
                item = touched[memory_id]
            if item.stability_days > policy['mem_max_stability_days']:
                item = service.memory.update_item(user_id, memory_id, stability_days=policy['mem_max_stability_days'])
        finally:
            store.increment_epoch()
        if 'is_pinned' in changes:
            _sync_qq_pin_change(user_id, memory_id, is_pinned=bool(item.is_pinned))
        return memory_payload([item])[0]

    @api.delete('/api/memory/{memory_id}', dependencies=admin)
    def delete_memory(memory_id: str, user_id: str):
        deleted = service.memory.delete_ids(user_id, [memory_id])
        if deleted:
            store.increment_epoch()
        _sync_qq_pin_change(user_id, memory_id, deleted=True)
        return {'deleted': deleted}

    @api.get('/api/archive', dependencies=admin)
    def list_archive(user_id: str):
        return service.retention.archive.list_items(Principal(user_id, user_id).user_id)

    @api.delete('/api/archive/{zone}/{memory_id}', dependencies=admin)
    def delete_archive(zone: str, memory_id: str, user_id: str):
        deleted = service.retention.archive.delete(user_id, zone, memory_id)
        if deleted:
            store.increment_epoch()
        return {'deleted': deleted}

    @api.post('/api/archive/rebuild', dependencies=admin)
    def rebuild(scope: Scope):
        archive = service.retention.archive
        row_by_id = {item.memory_id: item for item in service.memory.list_items(scope.user_id, scope.zone)}
        restored = 0
        for entry in archive.list_items(scope.user_id):
            zone, filename = entry['path'].split('/', 1)
            if zone != scope.zone:
                continue
            memory_id = safe_identifier(Path(filename).stem)
            _, path = archive._path(zone, memory_id)
            if not path.is_file():
                continue
            raw = path.read_bytes()
            if hashlib.sha256(raw).hexdigest() != entry['sha256']:
                continue
            content = raw.decode('utf-8').partition('\n\n')[2].strip('\n')
            if not content or unsafe_reason(content):
                continue
            item = row_by_id.get(memory_id)
            if item is None:
                item = service.memory.upsert(replace(MemoryItem.create(scope.user_id, zone, content, resolved=True,
                                                utility_score=.85), memory_id=memory_id))
            if item.memory_id != memory_id:
                continue
            if entry['synchronized']:
                service.memory.sync_archive(item, path)
            else:
                archive.save(item, service.memory.sync_archive)
            restored += 1
        return {'rebuilt': restored, 'kb_epoch': store.increment_epoch() if restored else store.get_config()['kb_epoch']}

    @api.get('/api/drafts', dependencies=review)
    def list_drafts():
        return store.list_drafts()

    def draft_action(action: str, identity: Identity = Depends(require_roles('admin', 'reviewer'))):
        if identity.role == 'reviewer' and action not in ('approve', 'reject'):
            raise HTTPException(403, 'Insufficient permissions')

    @api.get('/api/drafts/{draft_id}/{action}', dependencies=[Depends(draft_action)])
    def get_draft(draft_id: str, action: str):
        if action not in ('approve', 'reject'):
            raise HTTPException(404, 'Unknown draft action')
        draft = store.get_draft(draft_id)
        if draft is None:
            raise HTTPException(404, 'Draft not found')
        return draft

    @api.post('/api/drafts/{draft_id}/{action}', dependencies=[Depends(draft_action)])
    def change_draft(draft_id: str, action: str):
        status = {'approve': 'approved', 'reject': 'rejected'}.get(action)
        if status is None or store.get_draft(draft_id) is None:
            raise HTTPException(404, 'Draft or action not found')
        try:
            return store.set_draft_status(draft_id, status)
        except LookupError:
            raise HTTPException(409, 'Draft is no longer pending') from None

    @api.post('/api/philosophy/upload', dependencies=admin)
    async def upload_philosophy(request: Request, filename: str, author: str = '', title: str = '', edition: str = ''):
        if os.getenv('OAK_DOCS_COLLECTION') != PHILOSOPHY_COLLECTION:
            raise HTTPException(400, 'Philosophy collection is not active on this Admin instance')
        safe_name = _safe_upload_name(filename)
        payload = bytearray()
        async for chunk in request.stream():
            payload.extend(chunk)
            if len(payload) > _MAX_UPLOAD_BYTES:
                raise HTTPException(413, 'File exceeds 128 MiB upload limit')
        if not payload:
            raise HTTPException(422, 'Empty upload payload')
        data_root = Path(os.getenv('OAK_DATA_DIR', str(Path(store.path).parent))).resolve()
        uploads_dir = data_root / 'uploads'
        uploads_dir.mkdir(parents=True, exist_ok=True)
        suffix = Path(safe_name).suffix.lower()
        target = uploads_dir / safe_name
        if suffix in {'.md', '.txt'} and any((author.strip(), title.strip(), edition.strip())):
            from pipelines.philosophy_ingest import _decode
            text = _decode(bytes(payload))
            header = []
            if title.strip():
                header.append(f'书名：{title.strip()}')
            if author.strip():
                header.append(f'作者：{author.strip()}')
            if edition.strip():
                header.append(f'版本：{edition.strip()}')
            raw_bytes = ('\n'.join(header) + '\n\n' + text).encode('utf-8')
        else:
            raw_bytes = bytes(payload)
        tmp = target.with_name(f'.{target.name}.{uuid4().hex}.tmp')
        try:
            tmp.write_bytes(raw_bytes)
            tmp.replace(target)
        finally:
            tmp.unlink(missing_ok=True)

        from pipelines.philosophy_ingest import run as run_philosophy_ingest
        with tempfile.TemporaryDirectory(prefix='oak-phil-upload-') as staging:
            staging_root = Path(staging)
            src_dir = staging_root / 'src'
            md_dir = staging_root / 'md'
            src_dir.mkdir()
            shutil.copy2(target, src_dir / safe_name)
            manifest = data_root / 'philosophy_manifest.json'
            try:
                result = run_philosophy_ingest(
                    src_dir, md_dir, staging_root / 'chunks.jsonl',
                    collection=PHILOSOPHY_COLLECTION, manifest=manifest,
                    ingest=True, prune_missing=False, data_dir=data_root,
                    milvus_token=os.getenv('OAK_INGEST_MILVUS_TOKEN') or None,
                )
            except Exception as error:
                raise HTTPException(502, f'Philosophy ingest failed: {type(error).__name__}') from None
            if result.get('ingest', {}).get('kb_epoch') is not None:
                service.increment_epoch()
            ocr_report = json.loads((staging_root / 'ocr_pending_report.json').read_text(encoding='utf-8'))
        return {
            'ok': True,
            'file': safe_name,
            'result': result,
            'skipped_scan_pages': len(ocr_report.get('skipped_scan_pages', [])),
        }

    return api
