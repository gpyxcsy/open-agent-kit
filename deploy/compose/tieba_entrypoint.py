"""Container transport adapter preserving the original Tieba request validation."""
import http.client
import ipaddress
import os
from pathlib import Path
import signal
import socket
import stat
import sys
from threading import Event, Thread
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

FORWARDED_HEADERS = ('X-User-Id', 'Accept', 'MCP-Protocol-Version', 'Content-Type')


def gateway_handler(gateway_url, token):
    target = urlsplit(gateway_url)
    if target.scheme not in ('http', 'https') or not target.hostname or target.username or target.password:
        raise ValueError('invalid_gateway_url')

    class GatewayHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.close_connection = True
            try:
                if self.path != '/mcp' or self.headers.get('Transfer-Encoding'):
                    self.send_error(400)
                    return
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 1024 * 1024:
                    self.send_error(413)
                    return
                body = self.rfile.read(length)
                if len(body) != length:
                    self.send_error(400)
                    return
                headers = {key: self.headers[key] for key in FORWARDED_HEADERS if key in self.headers}
                headers.update({'Authorization': 'Bearer ' + token, 'Connection': 'close'})
                connection_type = http.client.HTTPSConnection if target.scheme == 'https' else http.client.HTTPConnection
                connection = connection_type(target.hostname, target.port, timeout=90)
                try:
                    connection.request('POST', '/mcp/philosophy', body=body, headers=headers)
                    response = connection.getresponse()
                    payload = response.read(1024 * 1024 + 1)
                    if len(payload) > 1024 * 1024:
                        raise ValueError('upstream_response_too_large')
                    self.send_response(response.status)
                    self.send_header('Content-Type', response.getheader('Content-Type', 'application/json'))
                    self.send_header('Content-Length', str(len(payload)))
                    self.send_header('Connection', 'close')
                    self.end_headers()
                    self.wfile.write(payload)
                finally:
                    connection.close()
            except (OSError, ValueError, http.client.HTTPException):
                self.send_error(502, 'Upstream unavailable')

        def log_message(self, *_args):
            return

    return GatewayHandler


def container_handler(module):
    class TiebaContainerProxyHandler(module.ProxyHandler):
        def do_POST(self):
            address = ipaddress.ip_address(self.client_address[0])
            if not (address.is_loopback or address.is_private):
                self.respond(403, {'error': 'private_network_only'})
                return
            hosts = self.headers.get_all('Host', [])
            if len(hosts) != 1 or hosts[0] not in ('127.0.0.1:8075', 'localhost:8075'):
                self.respond(403, {'error': 'invalid_host'})
                return
            original_address = self.client_address
            self.client_address = ('127.0.0.1', original_address[1])
            try:
                super().do_POST()
            finally:
                self.client_address = original_address

        def log_message(self, *_args):
            return

    return TiebaContainerProxyHandler


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'vm2-dsh' / 'oak-tieba'))
    import mem_service as module

    os.umask(0o077)
    stop = Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, lambda *_: stop.set())
    relay = ThreadingHTTPServer(('127.0.0.1', 18073), gateway_handler(
        os.getenv('GATEWAY_URL', 'http://gateway:8000'), os.environ['GATEWAY_API_TOKEN']))
    relay.daemon_threads = True
    proxy = module.TiebaMCPProxy(os.environ['GATEWAY_API_TOKEN'], url='http://127.0.0.1:18073/mcp')
    root = os.getenv('OAK_TIEBA_MEMORY_DIR', '/var/lib/open-agent-kit/oak-tieba-mem')
    service = module.TiebaMemoryService(root, '/var/lib/oak-tieba/dsh', proxy)
    socket_path = Path('/run/oak-tieba-mem/admin.sock')
    socket_path.parent.mkdir(parents=True, exist_ok=True)
    if socket_path.exists():
        if not stat.S_ISSOCK(socket_path.lstat().st_mode):
            raise RuntimeError('admin_path_not_socket')
        socket_path.unlink()
    admin = module.AdminServer(str(socket_path), module.AdminHandler)
    os.chmod(socket_path, 0o660)
    admin.service = service
    http = ThreadingHTTPServer(('0.0.0.0', 8075), container_handler(module))
    http.daemon_threads = True
    http.proxy, http.service = proxy, service
    servers = (relay, admin, http)
    threads = [Thread(target=server.serve_forever, daemon=True) for server in servers]
    threads.extend([Thread(target=service.work, daemon=True), Thread(target=service.work_compactions, daemon=True)])
    for thread in threads:
        thread.start()
    try:
        stop.wait()
    finally:
        service.stop.set()
        service.compaction_ready.set()
        for server in servers:
            server.shutdown()
            server.server_close()
        for thread in threads:
            thread.join(timeout=5)
        socket_path.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
