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
if [[ ${1:-} == --runtime-only ]]; then
  exit 0
fi
if ! id open-agent-kit >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$state" --shell /usr/sbin/nologin open-agent-kit
fi
install -d -m 0750 -o open-agent-kit -g open-agent-kit "$state" "$state/dsh" "$state/philosophy"
install -d -m 0755 "$app"
install -d -m 0700 "$config"
if [[ $repository != "$app" ]]; then
  cp -a "$repository"/{mcp_hub,admin_panel,pipelines,gateways,deploy,dsh-bundle,tests,docs,README.md,requirements.txt} "$app/"
fi
python_bin=${PYTHON_BIN:-python3}
if ! "$python_bin" -c 'import sys; sys.exit(sys.version_info < (3, 12))'; then
  printf '%s\n' 'Python 3.12 or newer is required. Set PYTHON_BIN if installed outside PATH.' >&2
  exit 1
fi
"$python_bin" -m venv "$app/.venv"
"$app/.venv/bin/python" -m pip install -r "$app/requirements.txt"
if [[ ! -f $config/open-agent-kit.env ]]; then
  install -m 0600 "$app/deploy/vm2-dsh/.env.example" "$config/open-agent-kit.env"
fi
if [[ ! -f $config/philosophy.env && -f $app/deploy/vm2-dsh/philosophy.env.example ]]; then
  install -m 0640 -o root -g open-agent-kit "$app/deploy/vm2-dsh/philosophy.env.example" "$config/philosophy.env"
fi
install -m 0644 "$app"/deploy/vm2-dsh/systemd/oak-*.service "$app"/deploy/vm2-dsh/systemd/oak-*.timer /etc/systemd/system/
systemctl daemon-reload
printf '%s\n' 'Templates installed. Fill /etc/open-agent-kit/open-agent-kit.env and start the services listed in README.md.'
