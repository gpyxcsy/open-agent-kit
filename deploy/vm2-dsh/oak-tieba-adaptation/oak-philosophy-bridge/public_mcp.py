"""Strict model-facing MCP facade for OAK's isolated tieba_forum memory proxy.

The upstream proxy owns identity and scope. No caller-controlled identity, zone
other than the proxy's Tieba zones, session, or transport settings are accepted.
Connection is lazy: starting this stdio adapter never connects to port 8075.
"""
import hashlib
import json
import os
import sys
import urllib.request

URL = os.environ.get('OAK_TIEBA_MCP_URL', 'http://127.0.0.1:8075/mcp')
MAX_BYTES = 512 * 1024


def schema(name, description, properties, required=()):
    return {'name': name, 'description': description, 'inputSchema': {
        'type': 'object', 'additionalProperties': False,
        'properties': properties, 'required': list(required)}}


QUERY = {'type': 'string', 'minLength': 1, 'maxLength': 1000}
CONTENT = {'type': 'string', 'minLength': 1, 'maxLength': 12000}
TOOLS = [
    schema('ping', '检查贴吧专用 OAK 记忆代理连通性。', {}),
    schema('smart_rag_query', '检索哲学原文并返回真实出处。', {'query': QUERY}, ('query',)),
    schema('memory_recall', '回忆贴吧长期观察、吧友与话题脉络；与 QQ 私人记忆隔离。',
           {'query': QUERY, 'brief': {'type': 'boolean'}}, ('query',)),
    schema('memory_remember', '保存贴吧长期观察；身份与 tieba_forum 作用域由代理固定。',
           {'content': CONTENT, 'zone': {'type': 'string', 'enum': ['tieba_forum']}}, ('content',)),
    schema('distill_and_promote', '提炼贴吧观察到独立长期记忆，不占用 QQ 热记忆。',
           {'content': CONTENT}, ('content',)),
    schema('tieba_user_history', '按真实贴吧 UID 查询最近公开发言摘要，仅用于辨识同一吧友。',
           {'uids': {'type': 'array', 'items': {'type': 'string', 'minLength': 1, 'maxLength': 128}, 'minItems': 1, 'maxItems': 20}}, ('uids',)),
]
SCHEMAS = {tool['name']: tool['inputSchema'] for tool in TOOLS}


def forward(name, arguments):
    request = urllib.request.Request(URL, data=json.dumps({
        'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
        'params': {'name': name, 'arguments': arguments},
    }, ensure_ascii=False).encode('utf-8'), headers={
        'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream',
    })
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=80) as response:
        data = response.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError('response_limit')
    message = json.loads(data)
    if 'error' in message:
        raise ValueError('upstream_error')
    result = message['result']
    if name == 'smart_rag_query' and not result.get('isError'):
        value = result.get('structuredContent')
        if value is None:
            value = json.loads(result['content'][0]['text'])
        if any(item.get('collection') != 'philosophy_chunks_v1' for item in value.get('evidence', [])):
            raise ValueError('wrong_collection')
    return result


def call(name, args):
    definition = SCHEMAS.get(name)
    if definition is None or not isinstance(args, dict):
        raise ValueError('unknown_tool_or_arguments')
    if set(args) - set(definition['properties']) or set(definition['required']) - set(args):
        raise ValueError('unknown_or_missing_arguments')
    for key, value in args.items():
        field = definition['properties'][key]
        if field['type'] == 'boolean':
            if type(value) is not bool:
                raise ValueError('invalid_boolean')
        elif field['type'] == 'array':
            if not isinstance(value, list) or not 1 <= len(value) <= field.get('maxItems', 20) or any(
                    not isinstance(uid, str) or not uid.strip() or len(uid) > 128 for uid in value):
                raise ValueError('invalid_uids')
        elif not isinstance(value, str) or not value.strip() or len(value) > field.get('maxLength', 12000):
            raise ValueError('invalid_string')
        if 'enum' in field and value not in field['enum']:
            raise ValueError('invalid_zone')
    upstream = dict(args)
    if name == 'smart_rag_query':
        upstream.update(session_id='tieba-forum-' + hashlib.sha256(args['query'].encode()).hexdigest()[:24], force=True)
    # No requested_user_id: the isolated :8075 proxy inserts its fixed identity.
    return forward(name, upstream)


def dispatch(message):
    identifier = message.get('id')
    method = message.get('method')
    if method == 'initialize':
        result = {'protocolVersion': '2024-11-05', 'capabilities': {'tools': {}},
                  'serverInfo': {'name': 'oak-tieba-philosophy', 'version': '2.0.0'}}
    elif method == 'tools/list':
        result = {'tools': TOOLS}
    elif method == 'tools/call':
        try:
            params = message.get('params') or {}
            result = call(params.get('name'), params.get('arguments', {}))
        except (OSError, ValueError, KeyError, TypeError):
            result = {'isError': True, 'content': [{'type': 'text', 'text': 'Tieba OAK request rejected or unavailable; isolated scope retained.'}]}
    elif identifier is None:
        return None
    else:
        return {'jsonrpc': '2.0', 'id': identifier, 'error': {'code': -32601, 'message': 'Method not found'}}
    return {'jsonrpc': '2.0', 'id': identifier, 'result': result}


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    for line in sys.stdin:
        if len(line.encode()) > MAX_BYTES:
            continue
        try:
            message = json.loads(line)
            if not isinstance(message, dict) or message.get('jsonrpc') != '2.0':
                continue
            response = dispatch(message)
        except (ValueError, TypeError):
            response = {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'Parse error'}}
        if response is not None:
            print(json.dumps(response, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
