"""Feishu adapter callbacks for verified events, streaming downloads and approvals."""
from pathlib import Path, PureWindowsPath
from threading import Lock
from uuid import uuid4

from mcp_hub.security import unsafe_reason
from .base import stable_session_id

ALLOWED_SUFFIXES = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.zip', '.tar', '.gz', '.tgz', '.7z', '.rar'}


class FeishuBridge:
    def __init__(self, gateway, workspace_root, download, *, max_bytes=16 * 1024 * 1024, approve=None,
                 authorizer=None, channel_memory=None):
        if type(max_bytes) is not int or max_bytes < 1:
            raise ValueError('invalid_attachment_budget')
        self.gateway, self.download, self.max_bytes, self.approve = gateway, download, max_bytes, approve
        self.authorizer = authorizer
        self.channel_memory = channel_memory if channel_memory is not None else getattr(gateway, 'channel_memory', None)
        self.root = Path(workspace_root).resolve()
        self._approvals, self._lock = {}, Lock()

    def _workspace(self, user_id):
        path = self.root / stable_session_id('feishu', user_id)
        if path.resolve() != path:
            raise ValueError('unsafe_workspace')
        path.mkdir(parents=True, exist_ok=True)
        return path

    @staticmethod
    def _name(value):
        if (not isinstance(value, str) or not 1 <= len(value) <= 150 or value in ('.', '..') or
                value.endswith((' ', '.')) or any(char in value for char in '/\\:\x00\r\n') or PureWindowsPath(value).is_reserved() or
                Path(value).suffix.lower() not in ALLOWED_SUFFIXES):
            raise ValueError('invalid_attachment_name')
        return value

    def _receive(self, workspace, attachments):
        if not attachments:
            return []
        target = workspace / ('incoming-' + uuid4().hex)
        target.mkdir()
        paths, remaining = [], self.max_bytes
        try:
            for attachment in attachments:
                path = target / self._name(attachment['name'])
                advertised = attachment.get('size')
                if advertised is not None and (type(advertised) is not int or not 0 <= advertised <= remaining):
                    raise ValueError('attachment_too_large')
                with path.open('xb') as output:
                    paths.append(path)
                    payload = self.download(attachment['key'])
                    for block in (payload,) if isinstance(payload, bytes) else payload:
                        if not isinstance(block, bytes):
                            raise ValueError('invalid_attachment_payload')
                        remaining -= len(block)
                        if remaining < 0:
                            raise ValueError('attachment_too_large')
                        output.write(block)
            return [str(path) for path in paths]
        except Exception:
            for path in paths:
                path.unlink(missing_ok=True)
            target.rmdir()
            raise

    def artifact_path(self, user_id, path):
        workspace = self._workspace(user_id)
        raw_path = Path(path)
        if not raw_path.is_absolute():
            raw_path = workspace / raw_path
        target = raw_path.resolve()
        if not target.is_relative_to(workspace) or not target.is_file() or target.stat().st_size > self.max_bytes:
            raise ValueError('unsafe_artifact')
        return target

    def approval_card(self, user_id, request):
        ticket = uuid4().hex
        with self._lock:
            self._approvals[ticket] = user_id
        tool = str(request.get('toolName', 'operation'))[:128]
        return {'header': {'title': {'tag': 'plain_text', 'content': '操作审批'}}, 'elements': [
            {'tag': 'div', 'text': {'tag': 'plain_text', 'content': f'允许一次操作 {tool}？'}},
            {'tag': 'action', 'actions': [{'tag': 'button', 'text': {'tag': 'plain_text', 'content': label},
                                          'value': {'ticket': ticket, 'outcome': outcome}}
                                         for label, outcome in [('允许', 'allowed-once'), ('拒绝', 'rejected')]]}]}

    def resolve_approval(self, user_id, ticket, outcome):
        if outcome not in ('allowed-once', 'rejected', 'cancelled'):
            return False
        with self._lock:
            if self._approvals.get(ticket) != user_id:
                return False
            del self._approvals[ticket]
        return outcome == 'allowed-once'

    def handle(self, user_id, text, attachments=()):
        if self.authorizer is not None and self.authorizer(user_id, 'feishu') is not True:
            return {'status': 'unauthorized_channel_user'}
        if not isinstance(text, str) or len(text) > 32000 or unsafe_reason(text):
            raise ValueError('unsafe_text')
        workspace = self._workspace(user_id)
        paths = self._receive(workspace, attachments)

        def approve(request):
            card = self.approval_card(user_id, request)
            buttons = card['elements'][-1]['actions']
            ticket = buttons[0]['value']['ticket']
            try:
                result = self.approve(user_id, card) or {}
                return result.get('ticket') == ticket and self.resolve_approval(result.get('user_id'), ticket, result.get('outcome'))
            finally:
                with self._lock:
                    self._approvals.pop(ticket, None)

        options = {} if self.authorizer is None else {'preset': 'channel-chat'}
        prompt = text
        if self.channel_memory is not None:
            recalled = self.channel_memory.recall_context('feishu', user_id, text)
            self.channel_memory.capture('feishu', user_id, kind='private', user_id=user_id,
                                        speaker=user_id, owner=True, is_bot=False, text=text)
            if recalled:
                prompt = f'{recalled}\n\n{text}'
        result = self.gateway.run('feishu', user_id, prompt, workspace=workspace, attachments=paths,
                                  approve=approve if self.approve else None, **options)
        if self.channel_memory is not None and isinstance(result.get('text'), str) and result['text'].strip():
            self.channel_memory.capture('feishu', user_id, kind='private', user_id=user_id,
                                        speaker='assistant', owner=False, is_bot=True, text=result['text'])
        if 'artifacts' in result:
            result = {**result, 'artifacts': [str(self.artifact_path(user_id, path)) for path in result['artifacts']]}
        return result
