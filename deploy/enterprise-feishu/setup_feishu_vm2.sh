#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID != 0 ]]; then
  printf '%s\n' 'Run this installer as root on VM-2.' >&2
  exit 1
fi
repository=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
app=/opt/open-agent-kit
state=/var/lib/open-agent-kit
config=/etc/open-agent-kit
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get install -y ca-certificates curl git python3 python3-venv bubblewrap xz-utils

node_version=24.23.0
node_dist_base_url=${NODE_DIST_BASE_URL:-https://nodejs.org/dist}
npm_registry=${NPM_REGISTRY:-https://registry.npmjs.org}
case $(uname -m) in
  x86_64) node_arch=x64 ;;
  aarch64) node_arch=arm64 ;;
  *) printf '%s\n' 'Unsupported Node architecture.' >&2; exit 1 ;;
esac
node_dist=node-v${node_version}-linux-${node_arch}
if [[ ! -x /opt/$node_dist/bin/node ]]; then
  temp=$(mktemp -d)
  trap 'rm -rf -- "$temp"' EXIT
  curl --fail --silent --show-error --location --output "$temp/$node_dist.tar.xz" "${node_dist_base_url%/}/v$node_version/$node_dist.tar.xz"
  curl --fail --silent --show-error --location --output "$temp/SHASUMS256.txt" "${node_dist_base_url%/}/v$node_version/SHASUMS256.txt"
  (cd "$temp" && grep "  $node_dist.tar.xz\$" SHASUMS256.txt | sha256sum --check --strict)
  tar -xJf "$temp/$node_dist.tar.xz" -C /opt
fi
export PATH="/opt/$node_dist/bin:$PATH"
for executable in node npm npx; do
  ln -sfn "/opt/$node_dist/bin/$executable" "/usr/local/bin/$executable"
done

npm install -g --prefix /usr/local --registry "$npm_registry" @deepseek-ai/dsh@0.2.2-rc.5

if ! id open-agent-kit >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$state" --shell /usr/sbin/nologin open-agent-kit
fi
install -d -m 0750 -o open-agent-kit -g open-agent-kit "$state" "$state/dsh" "$state/enterprise" /opt/company-repos
install -d -m 0755 "$app"
install -d -m 0700 "$config"
if [[ $repository != "$app" ]]; then
  cp -a "$repository"/{mcp_hub,admin_panel,pipelines,gateways,deploy,dsh-bundle,tests,docs,README.md,requirements.txt} "$app/"
fi

python_bin=${PYTHON_BIN:-python3}
if ! "$python_bin" -c 'import sys; sys.exit(sys.version_info < (3, 12))'; then
  printf '%s\n' 'Python 3.12 or newer is required.' >&2
  exit 1
fi
"$python_bin" -m venv "$app/.venv"
"$app/.venv/bin/python" -m pip install -r "$app/requirements.txt"

if [[ ! -f $config/open-agent-kit.env ]]; then
  install -m 0600 "$app/deploy/enterprise-feishu/.env.example" "$config/open-agent-kit.env"
fi

# Install core OAK units (without oak-qq or oak-mcp-philosophy) + enterprise oak-dsh.service
for unit in oak-mcp.service oak-mcp-public.service oak-admin.service oak-maintenance.service oak-maintenance.timer; do
  install -m 0644 "$app/deploy/vm2-dsh/systemd/$unit" "/etc/systemd/system/$unit"
done
for unit in oak-dsh.service oak-feishu-mem.service; do
  install -m 0644 "$app/deploy/enterprise-feishu/$unit" "/etc/systemd/system/$unit"
done

# Default the admin socket for existing enterprise installations as well as fresh ones.
install -d -m 0755 /etc/systemd/system/oak-admin.service.d
printf '%s\n' '[Service]' 'Environment=OAK_CHANNEL_ADMIN_SOCKET=/run/oak-feishu-mem/admin.sock' \
  > /etc/systemd/system/oak-admin.service.d/feishu-memory.conf

# Allow oak-admin (User=open-agent-kit) to restart OAK systemd units without interactive polkit auth.
install -d -m 0755 /etc/polkit-1/localauthority/50-local.d
cat <<'EOF' > /etc/polkit-1/localauthority/50-local.d/50-oak-admin-systemd.pkla
[Allow open-agent-kit to manage OAK systemd units]
Identity=unix-user:open-agent-kit
Action=org.freedesktop.systemd1.manage-units
ResultAny=yes
ResultInactive=yes
ResultActive=yes
EOF

# Install the multi-channel dsh-im adapter into the DSH web profile.
sudo -u open-agent-kit env DSH_HOME="$state/dsh" dsh plugin --profile web add -w @xmanrui/dsh-im@5.12.0

systemctl daemon-reload
printf '%s\n' 'Enterprise DSH IM OAK environment installed. Fill /etc/open-agent-kit/open-agent-kit.env, then run:'
printf '%s\n' 'systemctl enable --now oak-mcp oak-mcp-public oak-feishu-mem oak-admin oak-dsh oak-maintenance.timer'
