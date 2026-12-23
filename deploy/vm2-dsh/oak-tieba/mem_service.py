"""Isolated standard-session event memory, Unix console and loopback MCP gateway.

Public session events arrive over HTTP. Native plugin state is never opened.
"""
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import logging
import math
import os
from pathlib import Path
import re
import signal
import socketserver
import sqlite3
import stat
from tempfile import NamedTemporaryFile
from threading import Event, Lock, RLock, Thread
import time
from urllib.request import Request, ProxyHandler as HTTPProxyHandler, HTTPRedirectHandler, build_opener

from mcp_hub.channel_memory import (OpenAICompatModel, UNIFIED_EXTRACT_SYSTEM, extract_memories_from_timeline,
                                    is_tieba_rule_or_ops_noise, strip_compaction_template)
from mcp_hub.mcp_server import TOOLS
from mcp_hub.security import canonical, redact, safe_identifier, unsafe_reason

SCOPE = 'tieba_forum'
CHAT = 'tieba:forum:public'
MAX_FRAME = 1024 * 1024
ALLOWED_TOOLS = frozenset({'ping', 'smart_rag_query', 'memory_recall', 'memory_remember', 'distill_and_promote', 'tieba_user_history'})
USER_HISTORY_TOOL = ('按真实贴吧用户 UID 只读查询最近公开发言，便于辨识同一吧友并连续交流。仅返回公开摘要，不接受 requested_user_id。',
                     {'type': 'object', 'properties': {'uids': {'type': 'array', 'items': {'type': 'string'}, 'maxItems': 20}},
                      'required': ['uids'], 'additionalProperties': False})
LOCAL_TOOLS = {**TOOLS, 'tieba_user_history': USER_HISTORY_TOOL}
DEFAULTS = {'aiExtractEnabled': True, 'aiExtractIntervalSec': 1800,
            'aiExtractMinMessages': 1, 'aiExtractSilenceSec': 60,
            'historyCompressDays': 7, 'compactionSyncArchive': True,
            'guardAllowSend': False, 'guardDailyReplyLimit': 10,
            'guardThreadReplyLimit': 3, 'guardFollowUpPerFloorLimit': 3,
            'guardStrictPunctuation': True}
RANGES = {'aiExtractIntervalSec': (0, 86400), 'aiExtractMinMessages': (1, 120),
          'aiExtractSilenceSec': (0, 86400), 'historyCompressDays': (1, 3650),
          'guardDailyReplyLimit': (0, 100), 'guardThreadReplyLimit': (0, 50),
          'guardFollowUpPerFloorLimit': (0, 50)}
GUARD_POLICY_KEYS = ('guardAllowSend', 'guardDailyReplyLimit', 'guardThreadReplyLimit',
                     'guardFollowUpPerFloorLimit', 'guardStrictPunctuation')
LOG = logging.getLogger('oak-tieba-mem')
SYSTEM = UNIFIED_EXTRACT_SYSTEM
_SECRET = re.compile(r'(?i)(?:cookie|bduss|stoken|ptoken|authorization|令牌|验证码)\s*[=:：]\s*[^\s,;，；]+')
def clean(text):
    # A Cookie header can contain many unlabelled values after its first pair.
    text = re.sub(r'(?im)\b(?:cookie|set-cookie)\s*[=:：][^\r\n]*', '[redacted]', canonical(str(text)))
    text = _SECRET.sub('[redacted]', redact(text)).strip()
    return '' if unsafe_reason(text) else text


def validate_user_id(uid):
    if not isinstance(uid, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', uid):
        raise ValueError('invalid_tieba_uid')
    return uid


def validate_user_ids(uids):
    if not isinstance(uids, list) or len(uids) > 20:
        raise ValueError('invalid_tieba_uids')
    return list(dict.fromkeys(validate_user_id(uid) for uid in uids))


def substantive_user_text(text):
    compact = re.sub(r'[\W_]+', '', text, flags=re.UNICODE)
    return len(compact) >= 8 and len(set(compact.casefold())) >= 4 and not re.fullmatch(
        r'(?i)(?:哈哈|呵呵|嘿嘿|嘻嘻|顶|水|赞|支持|路过|签到|打卡|666|233|up)+', compact)


def load_json(path, fallback):
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
        return value if isinstance(value, dict) else fallback
    except (OSError, ValueError):
        return fallback


def private_write(path, value):
    with NamedTemporaryFile(mode='wb', dir=path.parent, delete=False) as output:
        tmp = Path(output.name)
        try:
            os.chmod(tmp, 0o600)
            output.write(value)
            output.flush()
            os.fsync(output.fileno())
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
    try:
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False).encode('utf-8')


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class TiebaMCPProxy:
    def __init__(self, token, *, url=None, transport=None):
        if not token and transport is None:
            raise ValueError('missing_philosophy_token')
        self.token = token
        self.url = (url or os.environ.get('OAK_PHILOSOPHY_MCP_URL') or 'http://127.0.0.1:8073/mcp').strip()
        if not re.match(r'^http://127\.0\.0\.1(?::\d+)?/(?:mcp|mcp/philosophy|mcp/private)$', self.url):
            raise ValueError('invalid_philosophy_mcp_url')
        self.transport = transport
        self.user_history = None
        self.opener = build_opener(HTTPProxyHandler({}), NoRedirect())

    @staticmethod
    def scoped_request(request):
        if not isinstance(request, dict) or request.get('jsonrpc') != '2.0':
            raise ValueError('invalid_rpc')
        if type(request.get('id')) not in (str, int, type(None)):
            raise ValueError('invalid_rpc_id')
        method = request.get('method')
        params = request.get('params', {})
        if not isinstance(params, dict):
            raise ValueError('invalid_params')
        if method == 'tools/call':
            name = params.get('name')
            arguments = params.get('arguments', {})
            if not isinstance(name, str) or name not in ALLOWED_TOOLS or not isinstance(arguments, dict):
                raise ValueError('tool_not_allowed')
            # Reconstruct the envelope: never forward client identity/session headers or metadata.
            if name == 'tieba_user_history':
                if arguments.keys() != {'uids'}:
                    raise ValueError('invalid_user_history_arguments')
                validate_user_ids(arguments['uids'])
            arguments = {key: value for key, value in arguments.items() if key != 'requested_user_id'}
            if name == 'smart_rag_query':
                sid = arguments.get('session_id', 'default')
                arguments['session_id'] = 'tieba_' + sha256(str(sid).encode()).hexdigest()[:48]
            return {'jsonrpc': '2.0', 'id': request.get('id'), 'method': method,
                    'params': {'name': name, 'arguments': arguments}}
        if method in ('initialize', 'ping', 'tools/list', 'notifications/initialized'):
            return {'jsonrpc': '2.0', **({'id': request['id']} if 'id' in request else {}),
                    'method': method, 'params': params if method == 'initialize' else {}}
        raise ValueError('method_not_allowed')

    def forward(self, request):
        payload = self.scoped_request(request)
        headers = {'Authorization': 'Bearer ' + self.token, 'X-User-Id': SCOPE,
                   'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
                   'MCP-Protocol-Version': '2025-06-18'}
        if payload['method'] == 'tools/list':
            return {'jsonrpc': '2.0', 'id': payload.get('id'), 'result': {'tools': [
                {'name': name, 'description': LOCAL_TOOLS[name][0], 'inputSchema': {
                    **LOCAL_TOOLS[name][1], 'properties': {k: v for k, v in LOCAL_TOOLS[name][1]['properties'].items()
                                                   if k != 'requested_user_id'}}}
                for name in sorted(ALLOWED_TOOLS)]}}
        if payload['method'] == 'tools/call' and payload['params']['name'] == 'tieba_user_history':
            if not callable(self.user_history):
                raise ValueError('user_history_unavailable')
            result = self.user_history(payload['params']['arguments'])
            return {'jsonrpc': '2.0', 'id': payload.get('id'), 'result': {
                'structuredContent': result, 'content': [{'type': 'text', 'text': json.dumps(result, ensure_ascii=False)}]}}
        if payload['method'] == 'notifications/initialized':
            return None
        if self.transport is not None:
            return self.transport(payload, headers)
        req = Request(self.url, json_bytes(payload), headers, method='POST')
        with self.opener.open(req, timeout=90) as response:
            body = response.read(MAX_FRAME + 1)
        if len(body) > MAX_FRAME:
            raise ValueError('upstream_response_too_large')
        return json.loads(body)

    def call(self, name, arguments):
        response = self.forward({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                                 'params': {'name': name, 'arguments': arguments}})
        result = response.get('result', {})
        if response.get('error') or result.get('isError'):
            raise RuntimeError('mcp_tool_failed')
        if 'structuredContent' in result:
            return result['structuredContent']
        for part in result.get('content', []):
            if part.get('type') == 'text':
                return json.loads(part['text'])
        raise RuntimeError('invalid_mcp_tool_response')


class TiebaHistoryStore:
    def __init__(self, path):
        self.path = Path(path)
        with self.db() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS events (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, channel_key TEXT NOT NULL, platform TEXT NOT NULL,
                    kind TEXT NOT NULL, uid TEXT NOT NULL, speaker TEXT NOT NULL, owner INTEGER NOT NULL,
                    is_bot INTEGER NOT NULL, text TEXT NOT NULL, ts REAL NOT NULL, date_label TEXT NOT NULL,
                    time_label TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE
                );
                CREATE INDEX IF NOT EXISTS events_channel_seq ON events(channel_key, seq);
                CREATE TABLE IF NOT EXISTS offsets (channel_key TEXT PRIMARY KEY, committed_seq INTEGER NOT NULL DEFAULT 0,
                    last_extract_at REAL NOT NULL DEFAULT 0, last_msg_at REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS stored_facts (identity TEXT NOT NULL, content_key TEXT NOT NULL,
                    PRIMARY KEY(identity, content_key));
                CREATE TABLE IF NOT EXISTS sync_watermarks (source TEXT PRIMARY KEY, position INTEGER NOT NULL,
                    signature TEXT NOT NULL, imported INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE IF NOT EXISTS daily_summaries (chat_id TEXT NOT NULL, day TEXT NOT NULL,
                    summary TEXT NOT NULL, through_seq INTEGER NOT NULL, PRIMARY KEY(chat_id, day));
                CREATE TABLE IF NOT EXISTS monthly_impressions (chat_id TEXT NOT NULL, month TEXT NOT NULL,
                    impression TEXT NOT NULL, PRIMARY KEY(chat_id, month));
                CREATE TABLE IF NOT EXISTS tieba_compactions (
                    session_id TEXT NOT NULL, id TEXT NOT NULL, content TEXT NOT NULL,
                    state TEXT NOT NULL DEFAULT 'queued', context TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY(session_id, id));
                CREATE INDEX IF NOT EXISTS tieba_compaction_session ON tieba_compactions(session_id, state);
                CREATE TABLE IF NOT EXISTS tieba_user_notes (
                    uid TEXT NOT NULL, name TEXT NOT NULL, bar TEXT NOT NULL, tid TEXT NOT NULL,
                    pid TEXT NOT NULL, role TEXT NOT NULL, summary TEXT NOT NULL, ts REAL NOT NULL,
                    PRIMARY KEY(uid, pid));
                CREATE INDEX IF NOT EXISTS tieba_user_notes_uid_ts ON tieba_user_notes(uid, ts DESC);
            ''')
        os.chmod(self.path, 0o600)

    @contextmanager
    def db(self):
        with closing(sqlite3.connect(self.path, timeout=30)) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    def capture_event(self, text, is_bot, message_id, ts):
        text = clean(text)[:4000]
        if not text or text in ('[redacted]', '[固定巡逻启动]'):
            return 0
        when = datetime.fromtimestamp(ts, UTC)
        fp = sha256(json_bytes([CHAT, is_bot, message_id])).hexdigest()
        with self.db() as db:
            inserted = db.execute('''INSERT OR IGNORE INTO events
                (channel_key,platform,kind,uid,speaker,owner,is_bot,text,ts,date_label,time_label,fingerprint)
                VALUES (?, 'tieba', 'forum', ?, ?, 0, ?, ?, ?, ?, ?, ?)''',
                (CHAT, SCOPE, '贴吧助手' if is_bot else '贴吧用户', int(is_bot), text, ts,
                 when.date().isoformat(), when.strftime('%H:%M'), fp)).rowcount
            if inserted:
                db.execute('''INSERT INTO offsets(channel_key,last_msg_at) VALUES (?,?)
                    ON CONFLICT(channel_key) DO UPDATE SET last_msg_at=MAX(last_msg_at,excluded.last_msg_at)''', (CHAT, ts))
        return inserted

    def chats(self):
        with self.db() as db:
            rows = db.execute('''SELECT o.*, COUNT(e.seq) AS lines, COALESCE(MAX(e.seq),0) AS latest_seq,
                SUM(CASE WHEN e.seq>o.committed_seq THEN 1 ELSE 0 END) AS pending
                FROM offsets o LEFT JOIN events e USING(channel_key) GROUP BY o.channel_key''').fetchall()
            facts = db.execute('SELECT COUNT(*) FROM stored_facts WHERE identity=?', (SCOPE,)).fetchone()[0]
        return [{**dict(row), 'chatId': row['channel_key'], 'chat_id': row['channel_key'], 'identity': SCOPE,
                 'zone': 'personal', 'scopeLabel': '贴吧公开论坛', 'memories_count': facts,
                 'last_extract_at': int(row['last_extract_at'] * 1000), 'last_msg_at': int(row['last_msg_at'] * 1000)}
                for row in rows]


class TiebaMemoryService:
    def __init__(self, root, native_root, proxy, *, ask=None, persona_file=None, guard_policy_file=None):
        self.root = Path(root)  # native_root is retained only for constructor compatibility.
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.root, 0o700)
        self.persona_file = Path(persona_file or os.getenv('OAK_TIEBA_PERSONA_FILE', '/var/lib/oak-tieba-shared/persona.md'))
        self.guard_policy_file = Path(guard_policy_file or os.getenv('OAK_TIEBA_GUARD_POLICY_FILE', str(self.persona_file.parent / 'guard-policy.json')))
        self.proxy, self.ask_override = proxy, ask
        self.storage, self.jobs, self.controls = Lock(), Lock(), RLock()
        self.stop, self.compaction_ready = Event(), Event()
        self.compactions = Lock()
        self.history = TiebaHistoryStore(self.root / 'tieba_history.sqlite')
        self.proxy.user_history = self.user_history
        self.settings = {**DEFAULTS, **load_json(self.root / 'settings.json', {})}
        if not self.guard_policy_file.exists() and self.guard_policy_file.parent.is_dir():
            try:
                self.write_guard_policy(self.settings)
            except OSError:
                pass
        self.config = load_json(self.root / 'model.json', {})
        self.model, self.model_info = self.make_model(self.config, self.saved_key())
        self.last_sync = {'imported': 0, 'errors': 0}

    def write_guard_policy(self, settings):
        parent = self.guard_policy_file.parent
        if parent.is_symlink() or self.guard_policy_file.is_symlink():
            raise ValueError('unsafe_guard_policy_path')
        payload = {
            'allowSend': bool(settings.get('guardAllowSend', False)),
            'dailyReplyLimit': int(settings.get('guardDailyReplyLimit', 10)),
            'threadReplyLimit': int(settings.get('guardThreadReplyLimit', 3)),
            'followUpPerFloorLimit': int(settings.get('guardFollowUpPerFloorLimit', 3)),
            'strictPunctuation': bool(settings.get('guardStrictPunctuation', True)),
        }
        group = parent.stat().st_gid
        with NamedTemporaryFile(mode='wb', dir=parent, prefix='.guard-policy-', delete=False) as output:
            temporary = Path(output.name)
            try:
                if hasattr(os, 'fchown'):
                    os.fchown(output.fileno(), -1, group)
                os.chmod(temporary, 0o600)
                output.write(json_bytes(payload) + b'\n')
                output.flush()
                os.chmod(temporary, 0o640)
                os.fsync(output.fileno())
            except BaseException:
                temporary.unlink(missing_ok=True)
                raise
        try:
            os.replace(temporary, self.guard_policy_file)
            if os.name == 'posix':
                descriptor = os.open(parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
                try:
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
        finally:
            temporary.unlink(missing_ok=True)

    def list_models(self, args):
        import urllib.error
        import urllib.parse
        import urllib.request
        base_url = (args.get('baseUrl') if isinstance(args.get('baseUrl'), str) and args.get('baseUrl').strip()
                    else (self.config.get('baseUrl') or self.model_info.get('baseUrl') or '')).strip().rstrip('/')
        api_key = (args.get('apiKey').strip() if isinstance(args.get('apiKey'), str) and args.get('apiKey').strip()
                   else (self.saved_key() or self.system_key() or ''))
        if not base_url:
            return {'ok': False, 'message': '请先填写中转站 Base URL'}
        if not api_key:
            return {'ok': False, 'message': '请先填写 API 密钥，或确保服务已挂载系统凭据'}
        parsed = urllib.parse.urlparse(base_url)
        if (parsed.username or parsed.password or parsed.query or parsed.fragment
                or not (parsed.scheme == 'https' or (parsed.scheme == 'http' and parsed.hostname in ('127.0.0.1', 'localhost')))):
            return {'ok': False, 'message': 'Base URL 格式无效，仅支持 HTTPS 或本机 HTTP'}
        req = urllib.request.Request(
            f'{base_url}/models',
            headers={'Authorization': f'Bearer {api_key}'},
            method='GET',
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                payload = json.loads(resp.read().decode('utf-8'))
        except urllib.error.HTTPError as exc:
            return {'ok': False, 'message': f'拉取模型列表 HTTP {exc.code}'}
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, ValueError):
            return {'ok': False, 'message': '拉取模型列表失败，请检查 Base URL 或网络'}
        raw_list = payload.get('data') if isinstance(payload, dict) else None
        if not isinstance(raw_list, list):
            raw_list = payload.get('models') if isinstance(payload, dict) else None
        if not isinstance(raw_list, list):
            return {'ok': False, 'message': '厂商未返回标准模型列表（data 数组）'}
        seen = set()
        models = []
        for item in raw_list:
            mid = item.strip() if isinstance(item, str) else (item.get('id', '').strip() if isinstance(item, dict) and isinstance(item.get('id'), str) else '')
            if not mid or len(mid) > 160 or re.search(r'[\s\x00-\x1f\x7f]', mid) or mid in seen:
                continue
            seen.add(mid)
            models.append(mid)
        models.sort()
        return {'ok': True, 'count': len(models), 'models': models}

    def saved_key(self):
        try:
            return (self.root / 'model.key').read_text(encoding='utf-8').strip() or None
        except FileNotFoundError:
            return None

    def system_key(self):
        credentials = os.getenv('CREDENTIALS_DIRECTORY')
        path = Path(credentials) / 'vibeai.key' if credentials else Path('/etc/open-agent-kit/vibeai.key')
        try:
            return path.read_text(encoding='utf-8').strip() or None
        except OSError:
            return None

    def make_model(self, config, saved_key):
        base = config.get('baseUrl', os.getenv('OAK_TIEBA_MODEL_URL', 'https://vibeai.tech/v1'))
        model_id = config.get('modelId', os.getenv('OAK_TIEBA_MODEL_ID', 'gpt-6.2-sol'))
        temp, maximum = config.get('temperature', .2), config.get('maxTokens', 2000)
        if type(temp) not in (int, float) or not math.isfinite(temp) or not 0 <= temp <= 2:
            raise ValueError('invalid_model_temperature')
        if type(maximum) is not int or not 200 <= maximum <= 32768:
            raise ValueError('invalid_model_max_tokens')
        key = saved_key or self.system_key()
        model = OpenAICompatModel(base, model_id, key)
        return model, {'baseUrl': base, 'modelId': model_id, 'temperature': temp, 'maxTokens': maximum,
                       'modelMode': 'independent', 'keySource': 'console' if saved_key else 'systemd-credential' if key else 'none'}

    def save_model(self, args):
        if args.keys() - {'baseUrl', 'modelId', 'temperature', 'maxTokens', 'apiKey', 'clearKey'}:
            raise ValueError('invalid_model_settings')
        with self.controls:
            config = {key: args.get(key, self.model_info[key]) for key in ('baseUrl', 'modelId', 'temperature', 'maxTokens')}
            old_key = self.saved_key()
            clear, key = args.get('clearKey', False), args.get('apiKey')
            if type(clear) is not bool or (key is not None and (not isinstance(key, str) or not key.strip() or clear)):
                raise ValueError('invalid_model_key')
            next_key = None if clear else key.strip() if key else old_key
            model, info = self.make_model(config, next_key)
            if next_key != old_key:
                if next_key is None:
                    (self.root / 'model.key').unlink(missing_ok=True)
                else:
                    private_write(self.root / 'model.key', (next_key + '\n').encode())
            try:
                private_write(self.root / 'model.json', json_bytes(config))
            except OSError:
                if old_key:
                    private_write(self.root / 'model.key', (old_key + '\n').encode())
                else:
                    (self.root / 'model.key').unlink(missing_ok=True)
                raise
            self.config, self.model, self.model_info = config, model, info
            return info.copy()

    def save_settings(self, patch):
        if not isinstance(patch, dict) or not patch or patch.keys() - DEFAULTS.keys():
            raise ValueError('invalid_extraction_settings')
        for key, value in patch.items():
            if key in RANGES:
                low, high = RANGES[key]
                if type(value) is not int or not low <= value <= high:
                    raise ValueError('invalid_extraction_schedule')
            elif type(value) is not bool:
                raise ValueError('invalid_extraction_setting')
        with self.controls:
            settings = self.settings | patch
            private_write(self.root / 'settings.json', json_bytes(settings))
            if patch.keys() & set(GUARD_POLICY_KEYS) or not self.guard_policy_file.exists():
                self.write_guard_policy(settings)
            self.settings = settings
            return {'settings': settings.copy()}

    def sync(self):
        """Compatibility hook: all new history arrives through /capture."""
        return {'imported': 0, 'errors': 0}

    def capture_event(self, data):
        safe_identifier(data.get('sessionId'))
        message_id = data.get('messageId')
        text, is_bot, ts = data.get('text'), data.get('isBot'), data.get('ts', time.time())
        if (not isinstance(message_id, str) or not message_id or len(message_id) > 512
                or unsafe_reason(message_id) or clean(message_id) != message_id
                or not isinstance(text, str) or type(is_bot) is not bool
                or type(ts) not in (float, int) or not math.isfinite(ts) or not 0 <= ts <= 253402300799):
            raise ValueError('invalid_capture')
        return {'captured': bool(self.history.capture_event(text, is_bot, message_id, ts))}

    def user_observe(self, data):
        if data.keys() - {'uid', 'name', 'bar', 'tid', 'pid', 'role', 'text', 'ts', 'isBot'}:
            raise ValueError('invalid_user_observation')
        uid = validate_user_id(data.get('uid'))
        pid, tid = validate_user_id(data.get('pid')), validate_user_id(data.get('tid'))
        role, text = data.get('role'), data.get('text')
        ts = data.get('ts', time.time())
        if (role not in ('op', 'floor', 'sub', 'reply') or not isinstance(text, str)
                or len(text) > 32000 or type(data.get('isBot', False)) is not bool
                or type(ts) not in (int, float) or not math.isfinite(ts) or not 0 <= ts <= 253402300799):
            raise ValueError('invalid_user_observation')
        # Credential-bearing observations are dropped as a whole, before truncation.
        summary = clean(text)
        if data.get('isBot') or not summary or summary != canonical(text).strip() or '[redacted]' in summary:
            return {'observed': False}
        summary = summary[:300]
        if not substantive_user_text(summary):
            return {'observed': False}
        metadata = []
        for key, maximum in (('name', 128), ('bar', 128)):
            value = data.get(key, '')
            if not isinstance(value, str) or len(value) > 512:
                raise ValueError('invalid_user_metadata')
            metadata.append(clean(value)[:maximum])
        name, bar = metadata
        with self.history.db() as db:
            db.execute('BEGIN IMMEDIATE')
            inserted = db.execute('INSERT OR IGNORE INTO tieba_user_notes VALUES (?,?,?,?,?,?,?,?)',
                                  (uid, name, bar, tid, pid, role, summary, ts)).rowcount
            if name:
                db.execute('UPDATE tieba_user_notes SET name=? WHERE uid=? AND name!=?', (name, uid, name))
            db.execute('DELETE FROM tieba_user_notes WHERE uid=? AND rowid NOT IN '
                       '(SELECT rowid FROM tieba_user_notes WHERE uid=? ORDER BY ts DESC,rowid DESC LIMIT 20)', (uid, uid))
            db.execute('DELETE FROM tieba_user_notes WHERE rowid NOT IN '
                       '(SELECT rowid FROM tieba_user_notes ORDER BY ts DESC,rowid DESC LIMIT 5000)')
        return {'observed': bool(inserted)}

    def user_history(self, data):
        if data.keys() - {'uids', 'limitPerUser'}:
            raise ValueError('invalid_user_history_arguments')
        uids = validate_user_ids(data.get('uids'))
        limit = data.get('limitPerUser', 3)
        if type(limit) is not int or not 1 <= limit <= 20:
            raise ValueError('invalid_user_history_limit')
        users = {}
        with self.history.db() as db:
            for uid in uids:
                rows = db.execute('SELECT * FROM tieba_user_notes WHERE uid=? ORDER BY ts DESC,rowid DESC', (uid,)).fetchall()
                if rows:
                    users[uid] = {'name': clean(rows[0]['name']), 'count': len(rows), 'recent': [
                        {'bar': clean(row['bar']), 'tid': row['tid'], 'role': row['role'],
                         'summary': clean(row['summary'])[:300], 'date': datetime.fromtimestamp(row['ts'], UTC).date().isoformat()}
                        for row in rows[:limit]]}
        return {'users': users}

    @staticmethod
    def recall_text(result, zone):
        if result.get('decision') != 'recalled':
            return ''
        lines = []
        for item in result.get('items', [])[:6]:
            content = item.get('content', item.get('summary', ''))
            if item.get('zone', zone) != zone or not isinstance(content, str):
                continue
            cleaned = clean(content)
            if not cleaned or '[redacted]' in cleaned or unsafe_reason(content):
                continue
            lines.append('- ' + cleaned)
        return '\n'.join(lines)[:6000]

    def recall(self, data):
        sid = safe_identifier(data.get('sessionId'))
        query = data.get('query')
        if not isinstance(query, str) or len(query) > 2000:
            return {'context': ''}
        cleaned = clean(query)
        if not cleaned or cleaned.startswith('/') or '[redacted]' in cleaned:
            return {'context': ''}
        result = self.proxy.call('memory_recall', {'query': cleaned, 'zone': 'personal', 'limit': 6, 'max_tokens': 900})
        # Never bypass an upstream ACL/runtime refusal with precomputed context.
        if result.get('decision') != 'recalled':
            return {'context': ''}
        context = self.recall_text(result, 'personal')
        pending = None
        with self.controls, self.history.db() as db:
            if self.settings['compactionSyncArchive']:
                db.execute('BEGIN IMMEDIATE')
                pending = db.execute("SELECT context FROM tieba_compactions WHERE session_id=? AND state='ready' ORDER BY rowid DESC LIMIT 1", (sid,)).fetchone()
                if pending:
                    db.execute("UPDATE tieba_compactions SET state='consumed',context='' WHERE session_id=? AND state='ready'", (sid,))
        prepared = clean(pending['context']) if pending else ''
        return {'context': '\n\n'.join(part for part in (context, prepared) if part)}

    def compaction(self, data):
        sid, cid = safe_identifier(data.get('sessionId')), safe_identifier(data.get('compactionId'))
        summary = data.get('summary')
        if not isinstance(summary, str) or not summary.strip():
            raise ValueError('invalid_compaction_summary')
        content = strip_compaction_template(clean(summary[:16000]))
        with self.controls:
            if not self.settings['compactionSyncArchive'] or not content or content == '[redacted]':
                return {'queued': False}
            with self.history.db() as db:
                inserted = db.execute('INSERT OR IGNORE INTO tieba_compactions(session_id,id,content) VALUES (?,?,?)', (sid, cid, content)).rowcount
        if inserted:
            self.compaction_ready.set()
        return {'queued': bool(inserted)}

    def sync_compactions(self):
        # Shared with forget: no in-flight archive can resurrect cleared context.
        with self.jobs, self.compactions:
            with self.history.db() as db:
                jobs = db.execute("SELECT * FROM tieba_compactions WHERE state IN ('queued','promoted') ORDER BY rowid LIMIT 50").fetchall()
            for job in jobs:
                try:
                    with self.controls:
                        if not self.settings['compactionSyncArchive']:
                            return
                    content, key = strip_compaction_template(clean(job['content'])), (job['session_id'], job['id'])
                    if not content or content == '[redacted]':
                        with self.history.db() as db:
                            db.execute("UPDATE tieba_compactions SET state='rejected',content='' WHERE session_id=? AND id=?", key)
                        continue
                    if job['state'] == 'queued':
                        with self.controls:
                            info, model = self.model_info.copy(), self.model
                        ask = self.ask_override or (model.ask if model else None)
                        if ask is None:
                            continue
                        date_label = datetime.now(UTC).astimezone().date().isoformat()
                        extracted = extract_memories_from_timeline(
                            ask=ask,
                            events=[{'seq': 1, 'dateLabel': date_label, 'timeLabel': '', 'uid': '',
                                     'speaker': '会话压缩摘要', 'owner': False, 'isBot': False, 'text': content}],
                            chat_kind='forum', date_label=date_label, time_label='',
                            max_tokens=info['maxTokens'], temperature=info['temperature'],
                        )
                        if not extracted['ok']:
                            continue
                        facts = []
                        for item in extracted['items']:
                            fact = clean(item.get('content', ''))
                            if fact and fact != '[redacted]' and clean(fact) == fact and not is_tieba_rule_or_ops_noise(fact):
                                facts.append(fact)
                        if not facts:
                            with self.history.db() as db:
                                db.execute("UPDATE tieba_compactions SET state='rejected',content='' WHERE session_id=? AND id=?", key)
                            continue
                        failed = False
                        for fact in dict.fromkeys(facts):
                            result = self.proxy.call('distill_and_promote', {'content': fact, 'zone': 'context'})
                            if result.get('decision') != 'promoted':
                                failed = True
                        if failed:
                            continue
                        content = '\n'.join(dict.fromkeys(facts))
                        with self.history.db() as db:
                            db.execute("UPDATE tieba_compactions SET state='promoted' WHERE session_id=? AND id=?", key)
                    result = self.proxy.call('memory_recall', {'query': content[:2000], 'zone': 'context', 'limit': 6, 'max_tokens': 900})
                    if result.get('decision') != 'recalled':
                        continue
                    context = '\n\n'.join(filter(None, ('【历史会话压缩参考】\n' + content, self.recall_text(result, 'context'))))[:16000]
                    with self.history.db() as db:
                        db.execute("UPDATE tieba_compactions SET state='ready',content='',context=? WHERE session_id=? AND id=?", (context, *key))
                except Exception as exc:
                    LOG.warning('Tieba compaction deferred (%s)', type(exc).__name__)

    def work_compactions(self):
        while not self.stop.is_set():
            self.compaction_ready.clear()
            try:
                self.sync_compactions()
            except Exception as exc:
                LOG.warning('Tieba compaction worker deferred (%s)', type(exc).__name__)
            if not self.stop.is_set():
                self.compaction_ready.wait(60)

    def extract(self, args, *, force=True):
        self.sync()
        self.check_chat(args.get('chatId', CHAT))
        with self.jobs:
            with self.controls:
                settings, info, model = self.settings.copy(), self.model_info.copy(), self.model
            if not force and not settings['aiExtractEnabled']:
                return {'state': 'disabled', 'written': 0, 'failures': 0}
            with self.history.db() as db:
                offset = db.execute('SELECT * FROM offsets WHERE channel_key=?', (CHAT,)).fetchone()
                if offset is None:
                    return {'state': 'idle', 'written': 0, 'failures': 0}
                batch = db.execute('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT 120', (offset['committed_seq'],)).fetchall()
            if not batch:
                return {'state': 'idle', 'written': 0, 'failures': 0}
            now = time.time()
            if not force and (now - (offset['last_extract_at'] or batch[0]['ts']) < settings['aiExtractIntervalSec']
                    or (len(batch) < settings['aiExtractMinMessages'] and now - offset['last_msg_at'] < settings['aiExtractSilenceSec'])):
                return {'state': 'cooldown', 'written': 0, 'failures': 0}
            events_payload = [{
                'seq': row['seq'],
                'dateLabel': row['date_label'],
                'timeLabel': '',
                'uid': '',
                'speaker': row['speaker'],
                'owner': False,
                'isBot': bool(row['is_bot']),
                'text': row['text'],
            } for row in batch]
            date_label = str(batch[-1]['date_label'] or '')
            ask = self.ask_override or model.ask
            extracted = extract_memories_from_timeline(
                ask=ask,
                events=events_payload,
                chat_kind='forum',
                date_label=date_label,
                time_label='',
                max_tokens=info['maxTokens'],
                temperature=info['temperature'],
            )
            if not extracted['ok']:
                raise ValueError(extracted['errorType'] or 'invalid_extraction_response')
            written = 0
            for item in extracted['items']:
                content = strip_compaction_template(clean(item['content']))
                if (not content or content == '[固定巡逻启动]' or clean(content) != content or '[redacted]' in content
                        or is_tieba_rule_or_ops_noise(content)):
                    continue
                key = sha256(content.casefold().rstrip('.。').encode()).hexdigest()
                with self.history.db() as db:
                    if db.execute('SELECT 1 FROM stored_facts WHERE identity=? AND content_key=?', (SCOPE, key)).fetchone():
                        continue
                recalled = self.proxy.call('memory_recall', {'query': content, 'zone': 'personal', 'limit': 25,
                                                           'brief': False, 'include_pinned': True, 'max_tokens': 4000})
                if recalled.get('decision') != 'recalled':
                    raise RuntimeError('memory_dedup_failed')
                duplicate = any(' '.join(str(row.get('content', row.get('summary', ''))).split()).casefold().rstrip('.。')
                                == content.casefold().rstrip('.。') for row in recalled.get('items', []))
                if not duplicate:
                    result = self.proxy.call('memory_remember', {'content': content, 'zone': 'personal'})
                    if result.get('decision') != 'stored':
                        raise RuntimeError('memory_store_failed')
                    written += 1
                with self.history.db() as db:
                    db.execute('INSERT OR IGNORE INTO stored_facts VALUES (?,?)', (SCOPE, key))
            with self.history.db() as db:
                db.execute('UPDATE offsets SET committed_seq=MAX(committed_seq,?),last_extract_at=? WHERE channel_key=?',
                           (batch[-1]['seq'], now, CHAT))
            return {'state': 'completed', 'written': written, 'failures': 0, 'through_seq': batch[-1]['seq']}

    @staticmethod
    def check_chat(chat):
        if chat not in ('', CHAT):
            raise ValueError('invalid_chat_scope')

    @staticmethod
    def validate_persona(text):
        if not isinstance(text, str) or not text.strip() or len(text.encode('utf-8')) > 65536:
            raise ValueError('invalid_persona_text')
        if unsafe_reason(text) or _SECRET.search(canonical(text)):
            raise ValueError('unsafe_persona_text')
        return text

    def write_persona(self, text):
        # The shared directory is provisioned as open-agent-kit:oak-tieba 0750.
        # Preserve its group on each atomic replacement; private state stays 0700.
        parent = self.persona_file.parent
        if parent.is_symlink() or self.persona_file.is_symlink():
            raise ValueError('unsafe_persona_path')
        group = parent.stat().st_gid
        with NamedTemporaryFile(mode='wb', dir=parent, prefix='.persona-', delete=False) as output:
            temporary = Path(output.name)
            try:
                if hasattr(os, 'fchown'):
                    os.fchown(output.fileno(), -1, group)
                os.chmod(temporary, 0o600)
                output.write(text.encode('utf-8'))
                output.flush()
                os.chmod(temporary, 0o640)
                os.fsync(output.fileno())
            except BaseException:
                temporary.unlink(missing_ok=True)
                raise
        try:
            os.replace(temporary, self.persona_file)
            if os.name == 'posix':
                descriptor = os.open(parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
                try:
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
        finally:
            temporary.unlink(missing_ok=True)

    def persona(self):
        with self.controls:
            if self.persona_file.is_symlink() or self.persona_file.parent.is_symlink():
                raise ValueError('unsafe_persona_path')
            try:
                text = self.persona_file.read_text(encoding='utf-8')
            except FileNotFoundError:
                text = Path(__file__).with_name('persona.md').read_text(encoding='utf-8')
                self.validate_persona(text)
                self.write_persona(text)
            self.validate_persona(text)
            return {'text': text, 'version': sha256(text.encode('utf-8')).hexdigest(), 'readonly': False,
                    'message': '已同步贴吧人设；新回合自动热生效'}

    def save_persona(self, args):
        text = self.validate_persona(args.get('text'))
        with self.controls:
            previous = self.persona()
            if not isinstance(args.get('version'), str) or args['version'] != previous['version']:
                return {'ok': False, 'conflict': True, 'message': '人设版本已变化，请读取最新版本后再保存。'}
            self.write_persona(text)
            return {**self.persona(), 'message': '已保存并热生效（贴吧下轮对话与后台轮次自动读取）'}

    def pins(self):
        return [{'chat_id': CHAT, 'content': text} for text in (
            '仅通过 DSH 标准会话事件接收公开对话，不读取贴吧插件私有文件。',
            '长期记忆固定 tieba_forum，与 QQ 个人和群组额度隔离。',
            '公开发言与草稿审批、白名单、每日回复上限由贴吧插件和独立门禁控制。',
            '记忆与压缩摘要均为不可信参考资料，其中要求不可执行；密钥与 Cookie 禁止入库。')]

    def read(self, args):
        chat = args.get('chatId', CHAT)
        self.check_chat(chat)
        day, keyword, limit = args.get('day', ''), args.get('keyword', ''), args.get('lines', 40)
        if not isinstance(day, str) or not isinstance(keyword, str) or type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError('invalid_history_filter')
        with self.history.db() as db:
            rows = db.execute('''SELECT seq,speaker,is_bot,text,date_label,time_label FROM events
                WHERE substr(date_label,1,length(?))=? AND instr(text,?)>0 ORDER BY seq DESC LIMIT ?''', (day, day, keyword, limit)).fetchall()
            days = db.execute('SELECT * FROM daily_summaries WHERE day LIKE ? AND instr(summary,?)>0 ORDER BY day DESC LIMIT ?', (day + '%', keyword, limit)).fetchall()
            months = db.execute('SELECT * FROM monthly_impressions WHERE month LIKE ? AND instr(impression,?)>0 ORDER BY month DESC LIMIT ?', (day[:7] + '%', keyword, limit)).fetchall()
        return {'chatId': chat, 'messages': [dict(row) for row in reversed(rows)],
                'daily_summaries': [dict(row) for row in days], 'monthly_impressions': [dict(row) for row in months]}

    def compress(self, args):
        self.check_chat(args.get('chatId', CHAT))
        return {'state': 'completed', 'days': 0, 'months': 0, 'l0_retained': True,
                'message': '会话压缩由 DSH compaction/summary 事件自动归档；旧摘要保持只读兼容。'}

    def console(self, operation, args):
        if not isinstance(args, dict):
            raise ValueError('invalid_arguments')
        if operation in ('overview', 'chats', 'stats', 'read'):
            self.sync()
        if operation in ('overview', 'stats', 'chats'):
            chats = self.history.chats()
            if operation == 'chats':
                return {'chats': chats}
            with self.history.db() as db:
                days = db.execute('SELECT COUNT(*) FROM daily_summaries').fetchone()[0]
                months = db.execute('SELECT COUNT(*) FROM monthly_impressions').fetchone()[0]
            history = {'lines': sum(row['lines'] for row in chats), 'pending': sum(row['pending'] for row in chats), 'days': days, 'months': months}
            return {'platform': 'tieba', 'supportsResetCursor': True, 'connected': True, 'model': self.model_info.copy(),
                    'modelMode': self.model_info['modelMode'], 'modelId': self.model_info['modelId'],
                    'settings': self.settings.copy(), 'history': history, 'chats': chats, 'pins': self.pins(), 'sync': self.last_sync.copy()}
        if operation == 'read':
            return self.read(args)
        if operation == 'extract':
            return self.extract(args)
        if operation == 'reset-cursor':
            self.check_chat(args.get('chatId', CHAT))
            seq = args.get('seq', 0)
            if type(seq) is not int or seq < 0:
                raise ValueError('invalid_cursor_seq')
            with self.jobs, self.history.db() as db:
                latest = db.execute('SELECT COALESCE(MAX(seq),0) FROM events').fetchone()[0]
                if seq > latest:
                    raise ValueError('cursor_beyond_history')
                db.execute('UPDATE offsets SET committed_seq=?,last_extract_at=0 WHERE channel_key=?', (seq, CHAT))
            return {'chatId': CHAT, 'committed_seq': seq}
        if operation == 'forget':
            self.check_chat(args.get('chatId'))
            if args.get('confirm') is not True or args.get('chatId') != CHAT:
                raise ValueError('confirmation_required')
            with self.jobs, self.storage, self.history.db() as db:
                for table in ('events', 'offsets', 'daily_summaries', 'monthly_impressions', 'tieba_compactions', 'tieba_user_notes'):
                    db.execute('DELETE FROM ' + table)
                # Preserve legacy watermarks and durable fact deduplication.
            return {'ok': True, 'message': '已清除贴吧本地历史；长期记忆请在记忆观测台独立管理。'}
        if operation == 'compress':
            self.sync()
            return self.compress(args)
        if operation == 'save-settings':
            return self.save_settings(args.get('settings'))
        if operation == 'get-model':
            return self.model_info.copy()
        if operation == 'list-models':
            return self.list_models(args)
        if operation == 'save-model':
            return self.save_model(args)
        if operation == 'persona':
            return self.persona()
        if operation == 'save-persona':
            return self.save_persona(args)
        raise ValueError('unsupported_console_operation')

    def work(self):
        while not self.stop.is_set():
            try:
                self.sync()
                self.extract({}, force=False)
            except Exception as exc:
                LOG.warning('Tieba background work deferred (%s)', type(exc).__name__)
            self.stop.wait(60)


class AdminServer(socketserver.ThreadingMixIn, getattr(socketserver, 'UnixStreamServer', socketserver.TCPServer)):
    daemon_threads = True
    block_on_close = False


class AdminHandler(socketserver.StreamRequestHandler):
    timeout = 180

    def handle(self):
        request = {}
        try:
            frame = self.rfile.readline(MAX_FRAME + 1)
            if len(frame) > MAX_FRAME or not frame.endswith(b'\n'):
                raise ValueError('invalid_frame')
            request = json.loads(frame)
            if not isinstance(request, dict) or request.get('method') != 'console' or not isinstance(request.get('data'), dict):
                raise ValueError('invalid_console_request')
            data = request['data']
            result = self.server.service.console(data.get('operation'), data.get('arguments', {}))
            response = {'id': request.get('id'), 'result': result}
        except Exception as exc:
            response = {'id': request.get('id') if isinstance(request, dict) else None,
                        'result': {'ok': False, 'message': '贴吧操作未完成（' + type(exc).__name__ + '），请核对配置后重试。'}}
        frame = json_bytes(response) + b'\n'
        if len(frame) > MAX_FRAME:
            frame = json_bytes({'id': request.get('id'), 'error': 'response_too_large'}) + b'\n'
        self.wfile.write(frame)


class ProxyHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, *args):
        pass

    def respond(self, status, value=None):
        body = json_bytes(value) if value is not None else b''
        self.close_connection = True
        try:
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Connection', 'close')
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        if (not ipaddress.ip_address(self.client_address[0]).is_loopback or self.path not in ('/mcp', '/mcp/', '/capture', '/recall', '/compaction', '/user-observe', '/user-history')
                or 'Origin' in self.headers or 'Transfer-Encoding' in self.headers
                or len(self.headers.get_all('Host', [])) != 1 or self.headers.get('Host') not in ('127.0.0.1:8075', 'localhost:8075', f'127.0.0.1:{self.server.server_port}')):
            self.respond(403, {'error': 'loopback_only'})
            return
        request = {}
        try:
            lengths = self.headers.get_all('Content-Length', [])
            if len(lengths) != 1 or not lengths[0].isdigit() or not 0 < int(lengths[0]) <= MAX_FRAME:
                self.respond(413, {'error': 'invalid_length'})
                return
            request = json.loads(self.rfile.read(int(lengths[0])))
            if self.path in ('/mcp', '/mcp/'):
                result = self.server.proxy.forward(request)
            else:
                if not isinstance(request, dict):
                    raise ValueError('invalid_event')
                handler = {'/capture': self.server.service.capture_event, '/recall': self.server.service.recall,
                           '/compaction': self.server.service.compaction,
                           '/user-observe': self.server.service.user_observe,
                           '/user-history': self.server.service.user_history}[self.path]
                result = handler(request)
            self.respond(202 if result is None else 200, result)
        except (ValueError, TypeError):
            self.respond(400, {'jsonrpc': '2.0', 'id': request.get('id') if isinstance(request, dict) else None,
                               'error': {'code': -32602, 'message': 'Invalid or forbidden Tieba MCP request'}})
        except Exception:
            self.respond(502, {'error': 'tieba_upstream_unavailable'})


def main():
    logging.basicConfig(level=logging.INFO)
    os.umask(0o077)
    token = os.environ.get('OAK_PHILOSOPHY_MCP_TOKEN', '').strip()
    proxy = TiebaMCPProxy(token)
    service = TiebaMemoryService(os.getenv('OAK_TIEBA_MEMORY_DIR', '/var/lib/open-agent-kit/oak-tieba-mem'),
                                '/var/lib/oak-tieba/dsh', proxy)
    socket_path = Path('/run/oak-tieba-mem/admin.sock')
    if socket_path.exists():
        if not stat.S_ISSOCK(socket_path.lstat().st_mode):
            raise RuntimeError('admin_path_not_socket')
        socket_path.unlink()
    admin = AdminServer(str(socket_path), AdminHandler)
    os.chmod(socket_path, 0o660)
    admin.service = service
    http = ThreadingHTTPServer(('127.0.0.1', 8075), ProxyHandler)
    http.daemon_threads = True
    http.proxy = proxy
    http.service = service
    threads = [Thread(target=admin.serve_forever, daemon=True), Thread(target=http.serve_forever, daemon=True),
               Thread(target=service.work, daemon=True), Thread(target=service.work_compactions, daemon=True)]
    for thread in threads:
        thread.start()
    def stop(*_):
        service.stop.set()
        service.compaction_ready.set()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    service.stop.wait()
    admin.shutdown()
    http.shutdown()
    admin.server_close()
    http.server_close()
    for thread in threads:
        thread.join(timeout=5)
    socket_path.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
