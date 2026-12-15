#!/usr/bin/env bash
# JSON-RPC stdio reader only. This package exposes no post/sign/follow tools.
set -euo pipefail
exec systemd-run --quiet --wait --pipe --collect \
    --property=DynamicUser=yes \
    --property=StateDirectory=oak-tieba-reader \
    --property=StateDirectoryMode=0700 \
    --property=UMask=0077 \
    --property=NoNewPrivileges=yes \
    --property=InaccessiblePaths=/var/lib/open-agent-kit \
    --property=RuntimeMaxSec=180 \
    --property=MemoryMax=180M \
    /bin/sh -c 'export DSH_HOME="$STATE_DIRECTORY"; exec /usr/local/bin/node /opt/oak-tieba-draft/reader/mcp-server.mjs'
