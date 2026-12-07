"""Authenticated Admin API and static control panel."""
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
import hashlib
from hmac import compare_digest
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict

from mcp_hub.mcp_server import build_service
from mcp_hub.milvus_backend import PHILOSOPHY_COLLECTION
from mcp_hub.rag_mem_service import MEMORY_COLLECTION, Principal
from mcp_hub.retention import MemoryItem, retention_score
from mcp_hub.security import safe_identifier, unsafe_reason


class Profile(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    user_id: str
    display_name: str
    style_note: str = ''


class ChannelGrant(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    user_id: str
    enabled: bool
    channels: list[str]
    note: str = ''


class Scope(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    user_id: str
    zone: str = 'personal'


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


def _safe_upload_name(raw_name: str) -> str:
    base = Path(str(raw_name or '').replace('\\', '/')).name.strip().lstrip('.')
    if not base:
        raise ValueError('Invalid upload filename')
    suffix = Path(base).suffix.lower()
    if suffix not in _UPLOAD_EXTS:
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


def create_app(store=None, service=None, *, admin_token=None, gateway_token=None, development=None,
               dsh_launch_file=None, dsh_public_url=None, portal_logout_url=None):
    owns_service = service is None
    service = service or build_service()
    store = store or service.config_store
    admin_token = admin_token if admin_token is not None else os.getenv('ADMIN_TOKEN')
    gateway_token = gateway_token if gateway_token is not None else os.getenv('ADMIN_GATEWAY_TOKEN')
    development = development if development is not None else os.getenv('ADMIN_DEV_MODE') == '1'
    role_groups = {role: _groups(os.getenv(key, default)) for role, (key, default) in _ROLE_GROUPS.items()}
    if dsh_launch_file is None:
        dsh_launch_file = os.getenv('OAK_DSH_LAUNCH_URL_FILE')
        if not dsh_launch_file and (dsh_home := os.getenv('DSH_HOME')):
            dsh_launch_file = Path(dsh_home) / 'web-launch-url'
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

    @api.get('/healthz', dependencies=authenticated)
    def healthz():
        return {'status': 'ok'}

    @api.get('/api/me')
    def me(identity: Identity = Depends(authorize)):
        privileged = identity.role == 'admin'
        return JSONResponse({
            'user_id': identity.user_id,
            'role': identity.role,
            'roles': list(identity.roles),
            'auth_mode': identity.auth_mode,
            'dsh_available': privileged and _launch_url(launch_path, public_url) is not None,
            'philosophy_upload_available': privileged and os.getenv('OAK_DOCS_COLLECTION') == PHILOSOPHY_COLLECTION,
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
    def prune(scope: Scope):
        return service.run_retention_prune(Principal(scope.user_id, scope.user_id), zone=scope.zone)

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
        return memory_payload(service.memory.list_items(user_id))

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
        return JSONResponse(jsonable_encoder(memory_payload(items)), headers=_NO_STORE)

    @api.delete('/api/memory/{memory_id}', dependencies=admin)
    def delete_memory(memory_id: str, user_id: str):
        deleted = service.memory.delete_ids(user_id, [memory_id])
        if deleted:
            store.increment_epoch()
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
