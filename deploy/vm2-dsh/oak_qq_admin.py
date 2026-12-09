#!/usr/bin/env python3
"""Manage independent OAK QQ history through the owner-only local socket.

Run as root or oak-qq. No HTTP listener or QQ plugin routes are used.
"""
import argparse
import json
import socket


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=('stats', 'chats', 'read', 'forget', 'compress'))
    parser.add_argument('--chat-id')
    parser.add_argument('--day')
    parser.add_argument('--keyword')
    parser.add_argument('--lines', type=int, default=40)
    parser.add_argument('--confirm-forget', action='store_true')
    args = parser.parse_args()
    if args.operation in ('read', 'forget') and not args.chat_id:
        parser.error('--chat-id is required')
    if args.operation == 'forget' and not args.confirm_forget:
        parser.error('--confirm-forget is required to delete all three history layers for this chat')
    request = {'id': 1, 'method': 'history', 'data': {'operation': args.operation, 'arguments': {
        'chatId': args.chat_id, 'day': args.day, 'keyword': args.keyword, 'lines': args.lines}}}
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(180 if args.operation == 'compress' else 10)
        client.connect('/run/oak-qq/admin.sock')
        client.sendall((json.dumps(request) + '\n').encode())
        result = bytearray()
        while b'\n' not in result:
            part = client.recv(65536)
            if not part or len(result) + len(part) > 1024 * 1024:
                raise RuntimeError('Invalid OAK QQ response')
            result.extend(part)
    response = json.loads(result.split(b'\n', 1)[0])
    if response.get('error'):
        raise RuntimeError('OAK QQ operation failed')
    print(json.dumps(response.get('result'), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
