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
    philosophy_port = os.getenv('MCP_PHILOSOPHY_PORT', '').strip()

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
    philosophy_app = None
    if philosophy_port:
        philosophy_token = (os.getenv('MCP_PHILOSOPHY_TOKEN', '').strip() or private_token)
        philosophy_collection = os.getenv('MCP_PHILOSOPHY_COLLECTION', 'philosophy_chunks_v1').strip()
        if not philosophy_collection:
            raise RuntimeError('MCP_PHILOSOPHY_COLLECTION cannot be empty')
        previous_collection = os.environ.get('OAK_DOCS_COLLECTION')
        os.environ['OAK_DOCS_COLLECTION'] = philosophy_collection
        try:
            philosophy_service = build_service(public_only=False)
        finally:
            if previous_collection is None:
                os.environ.pop('OAK_DOCS_COLLECTION', None)
            else:
                os.environ['OAK_DOCS_COLLECTION'] = previous_collection
        philosophy_app = MCPServer(
            philosophy_service,
            http_token=philosophy_token,
            trust_http_identity=os.getenv('MCP_TRUST_HTTP_IDENTITY', '1') == '1',
            read_only=False,
            allowed_origins=allowed_origins,
            owns_service=True,
        )

    stop_event = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop_event.set())

    servers = [
        threading.Thread(target=_run_server, args=(public_app, public_port, stop_event), daemon=True),
    ]
    if philosophy_app is not None:
        servers.append(threading.Thread(
            target=_run_server, args=(philosophy_app, int(philosophy_port), stop_event), daemon=True))
    for thread in servers:
        thread.start()
    try:
        _run_server(private_app, private_port, stop_event)
    finally:
        stop_event.set()
        for thread in servers:
            thread.join(timeout=5)


if __name__ == '__main__':
    sys.exit(main() or 0)
