"""Single-container launcher hosting both private (:8071) and public (:8072) MCP servers."""

import os
import signal
import sys
import threading

import uvicorn

from mcp_hub.mcp_server import MCPServer, build_service


def _run_server(app, port: int, stop_event: threading.Event):
    config = uvicorn.Config(app, host='0.0.0.0', port=port, access_log=False, log_level='info')
    server = uvicorn.Server(config)

    def _watch():
        stop_event.wait()
        server.should_exit = True

    threading.Thread(target=_watch, daemon=True).start()
    try:
        server.run()
    finally:
        stop_event.set()


def main():
    private_port = int(os.getenv('MCP_PRIVATE_PORT', '8071'))
    public_port = int(os.getenv('MCP_PUBLIC_PORT', '8072'))
    private_token = os.getenv('MCP_HTTP_TOKEN', '').strip()
    if not private_token:
        raise RuntimeError('MCP_HTTP_TOKEN is required for private MCP server')
    allowed_origins = os.getenv('MCP_ALLOWED_ORIGINS', '').split()

    private_app = MCPServer(
        build_service(public_only=False),
        http_token=private_token,
        trust_http_identity=os.getenv('MCP_TRUST_HTTP_IDENTITY', '1') == '1',
        read_only=False,
        allowed_origins=allowed_origins,
        owns_service=True,
    )
    public_app = MCPServer(
        build_service(public_only=True),
        read_only=True,
        allowed_origins=allowed_origins,
        owns_service=True,
    )

    stop_event = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop_event.set())

    t_pub = threading.Thread(target=_run_server, args=(public_app, public_port, stop_event), daemon=True)
    t_pub.start()
    try:
        _run_server(private_app, private_port, stop_event)
    finally:
        stop_event.set()
        t_pub.join(timeout=5)


if __name__ == '__main__':
    sys.exit(main() or 0)
