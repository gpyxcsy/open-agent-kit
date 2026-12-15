#!/usr/bin/env bash
# Read one post from stdin. Run the draft worker under an isolated transient unit.
set -euo pipefail
if [[ $# -ne 1 ]]; then
    echo '用法：sudo /usr/local/bin/oak-tieba-draft 帖子ID < 主帖.txt' >&2
    exit 2
fi
exec systemd-run --quiet --wait --pipe --collect \
    --property=DynamicUser=yes \
    --property=StateDirectory=oak-tieba-drafts \
    --property=StateDirectoryMode=0700 \
    --property=UMask=0077 \
    --property=NoNewPrivileges=yes \
    --property=InaccessiblePaths=/var/lib/open-agent-kit \
    --property=RuntimeMaxSec=280 \
    --property=MemoryMax=250M \
    --property=LoadCredential=model.key:/etc/open-agent-kit/vibeai.key \
    --property=WorkingDirectory=/opt/oak-tieba-draft \
    --setenv=OAK_TIEBA_MODEL_URL=https://vibeai.tech/v1 \
    --setenv=OAK_TIEBA_MODEL_ID=gpt-6.2-sol \
    /opt/open-agent-kit/.venv/bin/python -B -m gateways.tieba_draft "$1"
