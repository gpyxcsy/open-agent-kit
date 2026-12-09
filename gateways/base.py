"""Stable channel isolation and the DSH SDK stdio transport."""
import hashlib
import json
import os
from pathlib import Path
from queue import Empty, Full, Queue
import re
import subprocess
from threading import Event, Lock, Thread
import time


def stable_session_id(platform, external_id, *, kind='user'):
    if kind not in ('user', 'thread') or not all(isinstance(v, str) and v and len(v) <= 300 for v in (platform, external_id)):
        raise ValueError('invalid_session_identity')
    encoded = json.dumps([platform, kind, external_id], ensure_ascii=False).encode()
    return 'oak-' + hashlib.sha256(encoded).hexdigest()


class Gateway:
    def __init__(self, runtime_switches, runner, channel_memory=None):
        self.runtime_switches, self.runner, self.channel_memory = runtime_switches, runner, channel_memory

    def run(self, platform, external_id, prompt, *, preset=None, kind='user', switches=None, **kwargs):
        settings = self.runtime_switches() if switches is None else switches
        chosen = preset or settings.get('active_persona', 'se_partner').replace('_', '-')
        return self.runner(session_id=stable_session_id(platform, external_id, kind=kind), prompt=prompt,
                           preset=chosen, switches=settings, **kwargs)


_PUBLIC_PRESETS = frozenset({'tieba-readonly', 'channel-chat'})
_PHILOSOPHY_PRESET = 'orthodox-marxist'


class DSHRunner:
    """One SDK process per turn to apply the current model, identity and preset."""
    def __init__(self, command, *, provider, home, timeout=180):
        self.command, self.provider, self.home, self.timeout = tuple(command), provider, Path(home).resolve(), timeout
        self._slots = [Lock() for _ in range(32)]

    def __call__(self, *, session_id, prompt, preset, switches, workspace=None, attachments=(), approve=None):
        if not re.fullmatch(r'oak-[0-9a-f]{64}', session_id):
            raise ValueError('invalid_sdk_session_id')
        with self._slots[int(session_id[-2:], 16) % len(self._slots)]:
            return self._run(session_id, prompt, preset, switches, workspace, attachments, approve)

    def _run(self, session_id, prompt, preset, switches, workspace, attachments, approve):
        if preset not in ('se-partner', 'sister', 'strict-ops', _PHILOSOPHY_PRESET, *_PUBLIC_PRESETS):
            raise ValueError('invalid_preset')
        if preset == _PHILOSOPHY_PRESET and not os.getenv('OAK_PHILOSOPHY_MCP_URL'):
            raise ValueError('OAK_PHILOSOPHY_MCP_URL is required for orthodox-marxist')
        env = {key: value for key, value in os.environ.items()
               if key in {'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR',
                          'LANG', 'LC_ALL', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'DEEPSEEK_API_KEY',
                          'OAK_MCP_URL', 'OAK_PUBLIC_MCP_URL', 'DSH_NODE', 'ELECTRON_RUN_AS_NODE'}}
        for key in os.getenv('OAK_DSH_EXTRA_ENV', '').split(','):
            key = key.strip()
            if key and key not in {'OAK_MCP_TOKEN', 'MCP_HTTP_TOKEN', 'ADMIN_TOKEN', 'ADMIN_GATEWAY_TOKEN',
                                  'MEM0_TOKEN', 'MILVUS_TOKEN', 'BGE_TOKEN', 'OAK_PHILOSOPHY_MCP_TOKEN'} and key in os.environ:
                env[key] = os.environ[key]
        if preset in _PUBLIC_PRESETS:
            env.pop('OAK_MCP_URL', None)
        elif preset == _PHILOSOPHY_PRESET:
            env.pop('OAK_MCP_URL', None)
            env['OAK_PHILOSOPHY_MCP_URL'] = os.environ['OAK_PHILOSOPHY_MCP_URL']
            if os.getenv('OAK_PHILOSOPHY_MCP_TOKEN'):
                env['OAK_PHILOSOPHY_MCP_TOKEN'] = os.environ['OAK_PHILOSOPHY_MCP_TOKEN']
        elif os.getenv('OAK_MCP_TOKEN'):
            env['OAK_MCP_TOKEN'] = os.environ['OAK_MCP_TOKEN']
        env['DSH_HOME'] = str(self.home / preset / session_id)
        env['OAK_PRESET'] = preset
        env['OAK_PERSONA_PROMPT'] = '' if preset in _PUBLIC_PRESETS else switches.get('custom_persona_prompt', '')
        env['OAK_GATEWAY_USER'] = session_id
        if preset in _PUBLIC_PRESETS:
            approve = None
        cwd = str(workspace) if workspace else str(self.home)
        Path(cwd).mkdir(parents=True, exist_ok=True)
        process = subprocess.Popen(self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   text=True, encoding='utf-8', cwd=cwd, env=env)
        inbox = Queue(maxsize=256)
        stopping = Event()

        def offer(value):
            while not stopping.is_set():
                try:
                    inbox.put(value, timeout=.1)
                    return True
                except Full:
                    continue
            return False

        def read():
            try:
                for line in process.stdout:
                    if not offer(line):
                        return
            finally:
                offer(None)

        reader = Thread(target=read, daemon=True)
        reader.start()
        deadline = time.monotonic() + self.timeout
        assistant = []
        next_id = 0

        def write(frame):
            process.stdin.write(json.dumps({'jsonrpc': '2.0', **frame}, ensure_ascii=False) + '\n')
            process.stdin.flush()

        def rpc(method, params=None):
            nonlocal next_id
            next_id += 1
            identifier = next_id
            write({'id': identifier, 'method': method, 'params': params or {}})
            while True:
                try:
                    line = inbox.get(timeout=max(0, deadline - time.monotonic()))
                except Empty:
                    raise TimeoutError('DSH SDK timed out') from None
                if line is None:
                    raise RuntimeError('DSH SDK closed the transport')
                frame = json.loads(line)
                if 'method' in frame:
                    event = frame.get('params', {})
                    if 'id' in frame:
                        if frame['method'] != 'approval/request':
                            write({'id': frame['id'], 'error': {'code': -32601, 'message': 'Unsupported SDK callback'}})
                            continue
                        if approve is None or event.get('sessionId') != session_id:
                            allowed = False
                        else:
                            decision = Queue(maxsize=1)

                            def ask(callback, request, output):
                                try:
                                    output.put(callback(request) is True)
                                except Exception:
                                    output.put(False)

                            Thread(target=ask, args=(approve, event, decision), daemon=True).start()
                            try:
                                allowed = decision.get(timeout=max(0, deadline - time.monotonic()))
                            except Empty:
                                allowed = False
                        write({'id': frame['id'], 'result': {'outcome': 'allowed-once' if allowed else 'rejected'}})
                    elif frame['method'] == 'session.event' and event.get('sessionId') == session_id:
                        update = event.get('event', {})
                        payload = update.get('data', update)
                        message = payload.get('message', payload)
                        if message.get('role') == 'assistant' or update.get('type') == 'assistant/message':
                            blocks = message.get('content', message.get('contentBlocks', []))
                            text = ''.join(part['text'] for part in blocks if part.get('type') == 'text' and isinstance(part.get('text'), str))
                            if text:
                                assistant.append(text)
                    continue
                if frame.get('id') == identifier:
                    if 'error' in frame:
                        raise RuntimeError(f'DSH SDK rejected {method} ({frame["error"].get("code")})')
                    return frame['result']

        try:
            rpc('initialize', {'provider': self.provider, 'model': switches['chat_model'], 'cwd': cwd,
                               'approvalRequests': approve is not None})
            state = Path(env['DSH_HOME']) / '.oak-session'
            if state.exists():
                rpc('session/resume', {'sessionId': session_id})
            blocks = [{'type': 'text', 'text': 'Channel request:\n' + prompt}]
            if attachments and preset != 'tieba-readonly':
                import base64
                for path in attachments:
                    path = Path(path)
                    mime = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
                            '.gif': 'image/gif', '.webp': 'image/webp'}.get(path.suffix.lower())
                    if mime:
                        blocks.append({'type': 'image', 'mimeType': mime, 'data': base64.b64encode(path.read_bytes()).decode()})
                    else:
                        blocks[0]['text'] += '\nAttachment saved in your workspace: ' + path.name
            rpc('session/prompt', {'sessionId': session_id, 'contentBlocks': blocks})
            rpc('session/wait', {'sessionId': session_id})
            rpc('shutdown')
            state.parent.mkdir(parents=True, exist_ok=True)
            state.touch()
            return {'text': '\n'.join(assistant)}
        finally:
            stopping.set()
            process.stdin.close()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            reader.join(timeout=1)
            process.stdout.close()
