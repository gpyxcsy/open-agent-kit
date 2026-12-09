"""Admin-only client for the private OAK QQ console socket."""
import json
import os
import socket

from fastapi import HTTPException


OPERATIONS = {'overview', 'persona', 'save-persona', 'extract', 'stats', 'chats', 'read', 'forget', 'compress', 'save-settings'}
MAX_FRAME = 1024 * 1024


def qq_console_call(operation, arguments):
    if operation not in OPERATIONS:
        raise HTTPException(404, '未知 QQ 管理操作')
    if operation == 'forget' and (arguments.get('confirm') is not True or not arguments.get('chatId')):
        raise HTTPException(422, '清除历史需要确认目标聊天')
    request = json.dumps({'id': 1, 'method': 'console', 'data': {'operation': operation, 'arguments': arguments}},
                         ensure_ascii=False).encode('utf-8') + b'\n'
    if len(request) > MAX_FRAME:
        raise HTTPException(413, '请求过大')
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(180 if operation in ('extract', 'compress') else 10)
            client.connect(os.environ.get('OAK_QQ_ADMIN_SOCKET', '/run/oak-qq/admin.sock'))
            client.sendall(request)
            with client.makefile('rb') as stream:
                frame = stream.readline(MAX_FRAME + 1)
        if len(frame) > MAX_FRAME or not frame.endswith(b'\n'):
            raise ValueError('Invalid frame')
        response = json.loads(frame)
        if response.get('id') != 1 or response.get('error') or 'result' not in response:
            raise ValueError('Invalid reply')
    except (OSError, AttributeError, ValueError):
        raise HTTPException(503, 'QQ 服务不可用或操作未完成，请刷新核对状态') from None
    result = response['result']
    if isinstance(result, dict) and result.get('ok') is False:
        raise HTTPException(409, str(result.get('message') or '操作未完成')[:240])
    return result
