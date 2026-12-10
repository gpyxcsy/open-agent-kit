"""Enterprise Feishu capture, extraction and recall for the local dsh-im host."""

from contextlib import closing, contextmanager
from hmac import compare_digest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
from pathlib import Path
import signal
import socketserver
import sqlite3
import stat
from tempfile import NamedTemporaryFile
from threading import Event, Lock, Thread
from urllib.parse import urlsplit, urlunsplit

from mcp_hub.channel_memory import ChannelMemoryEngine, OpenAICompatModel
from mcp_hub.context_cache import estimate_tokens
from mcp_hub.mcp_server import MAX_BYTES, MCPServer, build_service, data_dir
from mcp_hub.rag_mem_service import Principal
from mcp_hub.security import redact, safe_identifier, unsafe_reason


_LOG = logging.getLogger(__name__)
_DEFAULTS = {'aiExtractEnabled': True, 'aiExtractIntervalSec': 1800,
             'aiExtractMinMessages': 8, 'aiExtractSilenceSec': 600}
_RANGES = {'aiExtractIntervalSec': (0, 86400), 'aiExtractMinMessages': (1, 120),
           'aiExtractSilenceSec': (0, 86400)}


def _load_json(path, default):
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return default


def _write_private(path, contents):
    output = NamedTemporaryFile(mode='wb', dir=path.parent, delete=False)
    temporary = Path(output.name)
    try:
        with output:
            output.write(contents)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _json_bytes(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False).encode('utf-8')


class FeishuMemory:
    def __init__(self, root, group_history, *, owners=(), owner_identity='oak_operator', service=None, ask=None):
        self.root = Path(root)
        self.group_history = Path(group_history).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.service = service if service is not None else build_service(self.root, auto_flush_context=False)
        self.owns_service = service is None
        self.mcp = MCPServer(self.service)
        self.model_path = self.root / 'channel_model.json'
        self.key_path = self.root / 'channel_model.key'
        self.settings_path = self.root / 'feishu_memory_settings.json'
        self.controls = Lock()
        self.jobs = Lock()
        self.compactions = Lock()
        self.storage = Lock()
        self.settings = {**_DEFAULTS, **_load_json(self.settings_path, {})}
        self.env_model = OpenAICompatModel.from_env() if ask is None else None
        self.model, self.model_info = self._make_model(_load_json(self.model_path, {}), self._saved_key())
        self.ask_override = ask
        self.db_path = self.root / 'channel_memory.sqlite'
        self.engine = ChannelMemoryEngine(self.db_path, self.service,
                                          platform='feishu', feishu_owners=owners, owner_identity=owner_identity)
        with self._db() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS sync_watermarks (
                    source TEXT PRIMARY KEY, received_at INTEGER NOT NULL, source_rowid INTEGER NOT NULL,
                    sent_at INTEGER NOT NULL, id TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS feishu_compactions (
                    session_id TEXT NOT NULL, id TEXT NOT NULL, channel_key TEXT NOT NULL,
                    content TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', context TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY(session_id, id)
                );
                CREATE INDEX IF NOT EXISTS feishu_compaction_scope ON feishu_compactions(session_id, channel_key, state);
            ''')
        self.stop = Event()
        self.compaction_ready = Event()

    @contextmanager
    def _db(self):
        with closing(sqlite3.connect(self.db_path, timeout=10)) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    def close(self):
        self.engine.close()
        if self.owns_service:
            self.service.memory.close()

    def _saved_key(self):
        try:
            return self.key_path.read_text(encoding='utf-8').strip()
        except FileNotFoundError:
            return None

    def _make_model(self, config, saved_key):
        env = self.env_model
        parsed = urlsplit(env.url) if env else None
        env_url = urlunsplit(parsed._replace(path=parsed.path.removesuffix('/chat/completions'))) if parsed else ''
        url = config.get('baseUrl', env_url)
        model_id = config.get('modelId', env.model if env else '')
        key = saved_key if saved_key is not None else env.api_key if env else None
        temperature = config.get('temperature', .2)
        max_tokens = config.get('maxTokens', 1200)
        if type(temperature) not in (int, float) or not 0 <= temperature <= 2:
            raise ValueError('invalid_model_temperature')
        if type(max_tokens) is not int or not 200 <= max_tokens <= 8192:
            raise ValueError('invalid_model_max_tokens')
        model = OpenAICompatModel(url, model_id, key) if url or model_id else None
        return model, {'baseUrl': url, 'modelId': model_id, 'temperature': temperature, 'maxTokens': max_tokens,
                       'modelMode': 'independent' if model else 'disabled',
                       'keySource': 'console' if saved_key else 'systemd-credential' if key else 'none'}

    def save_model(self, args):
        if args.keys() - {'baseUrl', 'modelId', 'temperature', 'maxTokens', 'apiKey', 'clearKey'}:
            raise ValueError('invalid_model_settings')
        with self.controls:
            config = {key: args.get(key, self.model_info[key]) for key in ('baseUrl', 'modelId', 'temperature', 'maxTokens')}
            if not all(isinstance(config[key], str) and config[key].strip() for key in ('baseUrl', 'modelId')):
                raise ValueError('missing_model_settings')
            config = {key: value.strip() if isinstance(value, str) else value for key, value in config.items()}
            old_key = self._saved_key()
            key = args.get('apiKey')
            clear = args.get('clearKey', False)
            if type(clear) is not bool or (key is not None and (not isinstance(key, str) or not key.strip() or clear)):
                raise ValueError('invalid_model_key')
            next_key = None if clear else key.strip() if key else old_key
            model, info = self._make_model(config, next_key)
            if next_key != old_key:
                self._write_key(next_key)
            try:
                _write_private(self.model_path, _json_bytes(config))
            except OSError:
                if next_key != old_key:
                    self._write_key(old_key)
                raise
            self.model, self.model_info = model, info
            return info.copy()

    def _write_key(self, key):
        if key is None:
            self.key_path.unlink(missing_ok=True)
        else:
            _write_private(self.key_path, (key + '\n').encode('utf-8'))

    def settings_view(self):
        with self.controls:
            return {**self.settings, 'compactionSyncArchive': self.service.runtime_switches()['compaction_sync_archive']}

    def save_settings(self, patch):
        if not isinstance(patch, dict) or not patch or patch.keys() - {*_DEFAULTS, 'compactionSyncArchive'}:
            raise ValueError('invalid_extraction_settings')
        for key, value in patch.items():
            if key in _RANGES:
                low, high = _RANGES[key]
                if type(value) is not int or not low <= value <= high:
                    raise ValueError('invalid_extraction_schedule')
            elif type(value) is not bool:
                raise ValueError('invalid_extraction_setting')
        with self.controls:
            settings = self.settings | {key: value for key, value in patch.items() if key in _DEFAULTS}
            if settings != self.settings:
                _write_private(self.settings_path, _json_bytes(settings))
                self.settings = settings
            if 'compactionSyncArchive' in patch:
                self.service.config_store.update_config({'compaction_sync_archive': patch['compactionSyncArchive']})
        return {'settings': self.settings_view()}

    def _conversation(self, data):
        if data.get('channel') != 'feishu':
            raise ValueError('invalid_channel')
        kind = data.get('chatType')
        if kind in ('group', 'thread'):
            external = f"group:{safe_identifier(data.get('chatId'))}"
        elif kind in ('dm', 'direct'):
            # dsh-im uses the sender open ID for its direct conversation key.
            sender = data.get('chatId') or data.get('senderId')
            if not isinstance(sender, str) or not sender.startswith('ou_'):
                raise ValueError('invalid_direct_conversation')
            external = f'private:{safe_identifier(sender)}'
        else:
            raise ValueError('invalid_chat_type')
        scope = self.engine.resolve_scope('feishu', external)
        if scope is None:
            raise ValueError('invalid_chat_scope')
        return external, scope

    def capture(self, data):
        external, _ = self._conversation(data)
        kind, chat_id = external.split(':', 1)
        is_bot = data.get('isBot', False)
        message_id = data.get('messageId')
        if type(is_bot) is not bool or not isinstance(message_id, str) or not 0 < len(message_id) <= 2048:
            raise ValueError('invalid_capture_event')
        bot = data.get('botId') or 'feishu-bot'
        uid = chat_id if kind == 'private' else safe_identifier(bot if is_bot else data.get('senderId'))
        speaker = (data.get('botName') or '飞书机器人') if is_bot else data.get('senderName')
        return {'captured': self.engine.capture('feishu', chat_id, kind=kind, user_id=uid,
                                                speaker=speaker, owner=uid in self.engine.feishu_owners,
                                                is_bot=is_bot, text=data.get('text'), message_id=message_id,
                                                ts=data.get('ts'), speaker_id=bot if is_bot else None)}

    def call_tool(self, data):
        _, (_, identity, zone) = self._conversation(data)
        name, arguments = data.get('tool'), data.get('arguments')
        if not isinstance(name, str) or name not in self.mcp.tools or not isinstance(arguments, dict):
            raise ValueError('invalid_tool_call')
        arguments = arguments.copy()
        if zone == 'group' and name in ('memory_recall', 'memory_remember', 'distill_and_promote', 'run_retention_prune'):
            arguments['zone'] = zone
        if name == 'smart_rag_query':
            arguments['session_id'] = safe_identifier(data.get('sessionId'))
        principal = Principal(identity, identity, fixed_memory_scope=True)
        response = self.mcp.dispatch({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                                      'params': {'name': name, 'arguments': arguments}}, principal=principal)
        result = response.get('result')
        if not result or result.get('isError'):
            raise ValueError('tool_call_failed')
        return {'value': result.get('structuredContent', result['content']), 'content': result['content']}

    def poll_history(self):
        """Poll by arrival order so late delivery with an older sent_at is still captured."""
        with self.storage:
            if not self.group_history.is_file():
                return 0
            source = self.group_history.as_uri()
            with self._db() as db:
                mark = db.execute('SELECT received_at, source_rowid FROM sync_watermarks WHERE source=?', (source,)).fetchone()
            after = tuple(mark) if mark else (-1, 0)
            with closing(sqlite3.connect(source + '?mode=ro', uri=True, timeout=3)) as history:
                history.row_factory = sqlite3.Row
                rows = history.execute('''
                    SELECT m.rowid AS source_rowid, m.id, m.sent_at, m.received_at, m.platform_message_id,
                           m.sender_id, m.sender_name, m.text, g.platform_group_id
                    FROM messages AS m JOIN groups AS g ON m.group_id=g.id
                    WHERE g.channel='feishu' AND (m.received_at, m.rowid) > (?, ?)
                    ORDER BY m.received_at, m.rowid LIMIT 1000
                ''', after).fetchall()
            if not rows:
                return 0
            captured = 0
            for row in rows:
                captured += self.engine.capture('feishu', row['platform_group_id'], kind='group',
                                                user_id=row['sender_id'], speaker=row['sender_name'],
                                                owner=row['sender_id'] in self.engine.feishu_owners, is_bot=False,
                                                text=row['text'], message_id=row['platform_message_id'],
                                                ts=row['sent_at'] / 1000)
            last = rows[-1]
            # On interruption before the watermark commit, fingerprints make a replay idempotent.
            with self._db() as db:
                db.execute('''INSERT OR REPLACE INTO sync_watermarks VALUES (?, ?, ?, ?, ?)''',
                           (source, last['received_at'], last['source_rowid'], last['sent_at'], last['id']))
            return captured

    def extract(self, args, *, force=True):
        chat_id = args.get('chatId', '')
        if chat_id and (not isinstance(chat_id, str) or chat_id not in self.engine.status() or not chat_id.startswith('feishu:')):
            raise ValueError('invalid_chat_scope')
        with self.jobs:
            with self.controls:
                settings, model, info = self.settings.copy(), self.model, self.model_info.copy()
            if not force and not settings['aiExtractEnabled']:
                return {'state': 'disabled', 'written': 0, 'failures': 0}
            self.engine.interval_sec = settings['aiExtractIntervalSec']
            self.engine.min_messages = settings['aiExtractMinMessages']
            self.engine.silence_sec = settings['aiExtractSilenceSec']

            def ask(system, text, **_):
                return model.ask(system, text, max_tokens=info['maxTokens'], temperature=info['temperature'])

            self.engine.ask = self.ask_override or (ask if model else None)
            result = self.engine.extract(chat_id, force=force)
            return {'state': 'partial' if result['failures'] else 'completed' if self.engine.ask else 'no-model', **result}

    def compaction(self, data):
        _, (channel_key, _, _) = self._conversation(data)
        sid = safe_identifier(data.get('sessionId'))
        event_id = safe_identifier(data.get('compactionId'))
        summary = data.get('summary')
        if not isinstance(summary, str) or not summary.strip():
            raise ValueError('invalid_compaction_summary')
        if not self.service.runtime_switches()['compaction_sync_archive']:
            return {'queued': False}
        # Redact before persisting a durable job.
        content = redact('【会话压缩摘要】\n' + summary.strip()[:16000])
        if unsafe_reason(content):
            return {'queued': False}
        with self._db() as db:
            result = db.execute('''INSERT OR IGNORE INTO feishu_compactions(session_id, id, channel_key, content)
                                   VALUES (?, ?, ?, ?)''', (sid, event_id, channel_key, content))
        if result.rowcount:
            self.compaction_ready.set()
        return {'queued': result.rowcount > 0}

    def sync_compactions(self):
        with self.compactions:
            with self._db() as db:
                pending = db.execute('''SELECT * FROM feishu_compactions
                                        WHERE state IN ('queued', 'promoted') ORDER BY rowid LIMIT 50''').fetchall()
            for job in pending:
                try:
                    self._sync_compaction(job)
                except Exception as exc:
                    _LOG.warning('Compaction sync deferred (%s)', type(exc).__name__)

    def _sync_compaction(self, job):
        external = job['channel_key'].removeprefix('feishu:')
        _, identity, zone = self.engine.resolve_scope('feishu', external)
        args = (job['session_id'], job['id'])
        if job['state'] == 'queued':
            if not self.service.runtime_switches()['compaction_sync_archive']:
                return
            result = self.service.distill_and_promote(Principal(identity, identity, fixed_memory_scope=True), job['content'], zone=zone)
            if result.get('decision') != 'promoted':
                if result.get('reason') in ('invalid_content', 'invalid_memory_reconciliation', 'sensitive_content', 'untrusted_instruction'):
                    with self._db() as db:
                        db.execute("UPDATE feishu_compactions SET state='rejected', content='' WHERE session_id=? AND id=?", args)
                return
            with self._db() as db:
                db.execute("UPDATE feishu_compactions SET state='promoted' WHERE session_id=? AND id=?", args)
        context = self.engine.recall_context('feishu', external, job['content'])
        with self._db() as db:
            db.execute("UPDATE feishu_compactions SET state='ready', content='', context=? WHERE session_id=? AND id=?",
                       (context, *args))

    def recall(self, data):
        external, (key, identity, zone) = self._conversation(data)
        query = data.get('query')
        if not isinstance(query, str) or not query.strip() or query.strip().startswith('/') or unsafe_reason(query):
            return {'context': ''}
        context = self.engine.recall_context('feishu', external, query)
        sid = data.get('sessionId')
        if not sid:
            return {'context': context}
        safe_identifier(sid)
        # Recheck current ACL before delivering data precomputed by the worker.
        principal = Principal(identity, identity, fixed_memory_scope=True)
        switches = self.service.runtime_switches(principal)
        acl = switches.get('acl')
        if (not switches['use_memory'] or not switches['compaction_sync_archive']
                or ((switches['strict_acl'] or (acl and acl['listed'])) and (not acl or not acl['can_read_memory']))):
            return {'context': context}
        with self._db() as db:
            db.execute('BEGIN IMMEDIATE')
            pending = db.execute('''SELECT context FROM feishu_compactions WHERE session_id=? AND channel_key=?
                                    AND state='ready' ORDER BY rowid DESC LIMIT 1''', (sid, key)).fetchone()
            if pending:
                db.execute("UPDATE feishu_compactions SET state='consumed', context='' WHERE session_id=? AND channel_key=? AND state='ready'", (sid, key))
        if pending and pending['context']:
            if not context:
                return {'context': pending['context']}
            # Merge into a single bounded notice and omit facts already recalled by the current query.
            header, guidance, *lines = context.splitlines()
            merged = list(dict.fromkeys(lines + pending['context'].splitlines()[2:]))
            while merged and estimate_tokens('\n'.join((header, guidance, *merged))) > 1400:
                merged.pop()
            context = '\n'.join((header, guidance, *merged))
        return {'context': context}

    def chats(self):
        status = {key: value for key, value in self.engine.status().items() if key.startswith('feishu:')}
        with self._db() as db:
            counts = dict(db.execute("SELECT channel_key, count(*) FROM events WHERE platform='feishu' GROUP BY channel_key"))
        return [{**offset, 'last_extract_at': int(offset['last_extract_at'] * 1000),
                 'last_msg_at': int(offset['last_msg_at'] * 1000), 'chatId': key, 'chat_id': key, 'lines': counts.get(key, 0),
                 'scopeLabel': '所属组' if ':group:' in key else '所属人' if key.rsplit(':', 1)[1] in self.engine.feishu_owners else '其他'}
                for key, offset in status.items()]

    def console(self, operation, args):
        if operation == 'extract':
            return self.extract(args)
        if operation == 'save-model':
            return self.save_model(args)
        if operation == 'save-settings':
            return self.save_settings(args.get('settings'))
        if operation == 'get-model':
            with self.controls:
                return self.model_info.copy()
        if operation in ('overview', 'chats', 'stats'):
            chats = self.chats()
            if operation == 'chats':
                return {'chats': chats}
            history = {'lines': sum(chat['lines'] for chat in chats), 'pending': sum(chat['pending'] for chat in chats)}
            if operation == 'stats':
                return {**history, 'chats': chats}
            model = self.console('get-model', {})
            return {'platform': 'feishu', 'connected': True, 'model': model, 'modelMode': model['modelMode'],
                    'modelId': model['modelId'], 'settings': self.settings_view(), 'history': history, 'chats': chats}
        if operation == 'read':
            chat_id = args.get('chatId')
            if not isinstance(chat_id, str) or not chat_id.startswith('feishu:'):
                raise ValueError('invalid_chat_scope')
            day, keyword, limit = args.get('day', ''), args.get('keyword', ''), args.get('lines', 40)
            if not isinstance(day, str) or not isinstance(keyword, str) or type(limit) is not int or not 1 <= limit <= 100:
                raise ValueError('invalid_history_filter')
            with self._db() as db:
                rows = db.execute('''SELECT seq, speaker, is_bot, text, date_label, time_label FROM events
                                     WHERE channel_key=? AND substr(date_label, 1, length(?))=? AND instr(text, ?) > 0
                                     ORDER BY seq DESC LIMIT ?''', (chat_id, day, day, keyword, limit)).fetchall()
            return {'chatId': chat_id, 'messages': [dict(row) for row in reversed(rows)]}
        raise ValueError('unsupported_console_operation')

    def work(self):
        while not self.stop.is_set():
            for task in (self.poll_history, lambda: self.extract({}, force=False)):
                try:
                    task()
                except Exception as exc:
                    _LOG.warning('Feishu memory background task deferred (%s)', type(exc).__name__)
            self.stop.wait(30)

    def work_compactions(self):
        while not self.stop.is_set():
            self.compaction_ready.clear()
            try:
                self.sync_compactions()
            except Exception as exc:
                _LOG.warning('Feishu compaction worker deferred (%s)', type(exc).__name__)
            self.compaction_ready.wait(30)


def make_http(memory, token, port=8074):
    if not token or not token.isascii() or any(not 33 <= ord(char) <= 126 for char in token):
        raise ValueError('missing_or_invalid_feishu_memory_token')
    methods = {'/capture': memory.capture, '/recall': memory.recall,
               '/compaction': memory.compaction, '/extract': memory.extract, '/tool': memory.call_tool}
    authorization = 'Bearer ' + token

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(10)

        def log_message(self, *_):
            pass

        def respond(self, status, data):
            payload = _json_bytes(data)
            try:
                self.send_response(status)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            except OSError:
                pass

        def do_GET(self):
            if self.path == '/healthz':
                self.respond(200, {'ok': True})
            else:
                self.respond(404, {'error': 'not_found'})

        def do_POST(self):
            supplied = self.headers.get('Authorization', '')
            if not supplied.isascii() or not compare_digest(supplied, authorization):
                return self.respond(401, {'error': 'unauthorized'})
            if self.path not in methods:
                return self.respond(404, {'error': 'not_found'})
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= MAX_BYTES:
                    return self.respond(413, {'error': 'invalid_request_size'})
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict):
                    raise ValueError('invalid_request')
                result = methods[self.path](data)
            except (ValueError, TimeoutError, UnicodeError):
                return self.respond(400, {'error': 'invalid_request'})
            except Exception as exc:
                _LOG.warning('Feishu memory request failed (%s)', type(exc).__name__)
                return self.respond(503, {'error': 'memory_unavailable'})
            self.respond(200, result)

    return ThreadingHTTPServer(('127.0.0.1', port), Handler)


def make_admin(memory, path):
    path = Path(path)
    try:
        if not stat.S_ISSOCK(path.lstat().st_mode):
            raise ValueError('invalid_admin_socket_path')
        path.unlink()
    except FileNotFoundError:
        pass

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            self.connection.settimeout(10)
            request_id = None
            try:
                frame = self.rfile.readline(MAX_BYTES + 1)
                if len(frame) > MAX_BYTES or not frame.endswith(b'\n'):
                    return
                request = json.loads(frame)
                request_id = request['id']
                data = request['data']
                args = data.get('arguments', {})
                if request['method'] != 'console' or not isinstance(args, dict):
                    raise ValueError('invalid_request')
                reply = {'id': request_id, 'result': memory.console(data['operation'], args)}
            except (ValueError, KeyError, TypeError, AttributeError):
                reply = {'id': request_id, 'result': {'ok': False, 'message': '通道操作或参数无效'}}
            except Exception as exc:
                _LOG.warning('Feishu memory console failed (%s)', type(exc).__name__)
                reply = {'id': request_id, 'error': 'memory_unavailable'}
            self.wfile.write(_json_bytes(reply) + b'\n')

    server = socketserver.ThreadingUnixStreamServer(str(path), Handler)
    server.daemon_threads = True
    path.chmod(0o600)
    return server


def main():
    logging.basicConfig(level=logging.INFO)
    os.umask(0o077)
    history = Path(os.environ.get('DSH_HOME', '/var/lib/open-agent-kit/dsh')) / 'integrations/dsh-im/group-history.sqlite'
    memory = FeishuMemory(data_dir(), os.environ.get('OAK_FEISHU_GROUP_HISTORY_DB') or history,
                          owners=[owner.strip() for owner in os.environ.get('OAK_FEISHU_OWNERS', '').split(',') if owner.strip()],
                          owner_identity=os.environ.get('OAK_WEB_USER_ID', 'oak_operator'))
    port = int(os.environ.get('OAK_FEISHU_MEM_PORT', '8074'))
    admin_path = Path(os.environ.get('OAK_CHANNEL_ADMIN_SOCKET') or '/run/oak-feishu-mem/admin.sock')
    token = os.environ.get('OAK_FEISHU_MEM_TOKEN') or os.environ.get('MCP_HTTP_TOKEN')
    with make_http(memory, token, port) as http, make_admin(memory, admin_path) as admin:
        threads = [Thread(target=target, daemon=True) for target in
                   (http.serve_forever, admin.serve_forever, memory.work, memory.work_compactions)]
        for signum in (signal.SIGTERM, signal.SIGINT):
            signal.signal(signum, lambda *_: memory.stop.set())
        for thread in threads:
            thread.start()
        memory.stop.wait()
        http.shutdown()
        admin.shutdown()
        admin_path.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
