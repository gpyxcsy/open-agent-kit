#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( $# > 1 )); then
  printf '%s\n' 'Usage: upgrade_vm2.sh [--check|--apply]' >&2
  exit 2
fi
mode=${1:---apply}
case "$mode" in
  --check|--apply) ;;
  *) printf '%s\n' 'Usage: upgrade_vm2.sh [--check|--apply]' >&2; exit 2 ;;
esac

repository=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
app=/opt/open-agent-kit
state=/var/lib/open-agent-kit
env_file=/etc/open-agent-kit/open-agent-kit.env
unit_dir=/etc/systemd/system
venv_python="$app/.venv/bin/python"
python_bin=${PYTHON_BIN:-python3}
dsh=/usr/local/bin/dsh
units=(oak-mcp.service oak-mcp-public.service oak-admin.service oak-dsh.service)
components=(admin_panel mcp_hub pipelines gateways deploy dsh-bundle tests docs README.md requirements.txt .gitignore)

fail() { printf '%s\n' "$1" >&2; exit 1; }
problem() { printf '%s\n' "$1" >&2; preflight_failed=1; }

preflight() {
  local dsh_output service_state load_state unit version_pattern
  preflight_failed=0
  if "$python_bin" -I -c 'import sys; sys.exit(sys.version_info < (3, 12))' >/dev/null 2>&1; then
    printf '%s\n' 'Python 3.12+: OK'
  else
    problem 'Python 3.12+ is required. Set PYTHON_BIN if needed.'
  fi
  version_pattern='^([[:digit:]]+\.[[:digit:]]+\.[[:digit:]]+(-[[:alnum:].-]+)?)([[:space:]]*)$'
  if dsh_output=$("$dsh" --version 2>/dev/null) && [[ $dsh_output =~ $version_pattern ]]; then
    printf 'DSH version: %s\n' "${BASH_REMATCH[1]}"
  else
    problem 'Could not determine the DSH version.'
  fi
  if [[ -d $app && ! -L $app ]]; then
    printf '%s\n' 'Application directory: present'
  else
    problem 'Expected an existing application directory at /opt/open-agent-kit.'
  fi
  if [[ -f $env_file ]]; then
    printf '%s\n' 'Environment file: present'
  else
    problem 'Missing /etc/open-agent-kit/open-agent-kit.env.'
  fi
  if [[ -x $venv_python ]] && "$venv_python" -I -c 'import sys; sys.exit(sys.prefix == sys.base_prefix or sys.version_info < (3, 12))' >/dev/null 2>&1; then
    printf '%s\n' 'Application virtual environment: OK'
  else
    problem 'Application virtual environment is missing or needs Python 3.12+.'
  fi
  for unit in "${units[@]}"; do
    load_state=$(systemctl show --property=LoadState --value "$unit" 2>/dev/null || true)
    service_state=$(systemctl is-active "$unit" 2>/dev/null || true)
    if [[ $load_state == loaded ]]; then
      case "$service_state" in
        active|inactive|failed|activating|deactivating|reloading) printf '%s: %s\n' "$unit" "$service_state" ;;
        *) problem "Cannot determine service state for $unit." ;;
      esac
    else
      problem "Systemd unit is not loaded: $unit"
    fi
  done
  for unit in caddy authelia; do
    if command -v "$unit" >/dev/null 2>&1 || [[ -x /usr/local/bin/$unit ]]; then
      printf '%s: installed\n' "$unit"
    else
      printf '%s: absent (optional portal)\n' "$unit"
    fi
  done
  if [[ -f $unit_dir/oak-dsh.service.d/portal.conf ]]; then
    printf '%s\n' 'DSH portal drop-in: present'
  else
    printf '%s\n' 'DSH portal drop-in: absent (optional portal)'
  fi
  return "$preflight_failed"
}

if [[ $mode == --check ]]; then
  preflight
  exit
fi

(( EUID == 0 )) || fail 'Run --apply as root on VM-2.'
preflight || fail 'Preflight failed. Resolve reported checks before upgrading.'
for tool in rsync flock cmp sha256sum; do
  command -v "$tool" >/dev/null 2>&1 || fail "Required command missing: $tool"
done
for component in "${components[@]}"; do
  [[ -e $repository/$component ]] || fail "Release component missing: $component"
done

exec 9>/run/lock/open-agent-kit-upgrade.lock
flock -n 9 || fail 'Another Open Agent Kit upgrade holds the lock.'
staging=$(mktemp -d /opt/.open-agent-kit-upgrade.XXXXXXXX)
[[ $staging == /opt/.open-agent-kit-upgrade.* && -d $staging && ! -L $staging ]] || fail 'Unexpected staging path.'
trap 'rm -rf -- "$staging"' EXIT
backup_root=/var/backups/open-agent-kit
install -d -m 0700 -- "$backup_root"
backup=$(mktemp -d "$backup_root/upgrade.XXXXXXXX")
printf 'Backup directory: %s\n' "$backup"

# Keep local deployments, caches, and host secrets out of release sync and backups.
sync_options=(-rt --checksum --no-links --exclude=.git --exclude=__pycache__ --exclude='*.pyc'
  --exclude='.env' --include='.env.example' --exclude='.env.*'
  --exclude='*.local.*' --exclude='*.pem' --exclude='*.key'
  --exclude='*.sqlite*' --exclude='*.db' --exclude='web-launch-url')
mkdir -- "$staging/source" "$staging/test-home" "$backup/source" "$backup/sqlite" "$backup/systemd"
for component in "${components[@]}"; do
  rsync "${sync_options[@]}" -- "$repository/$component" "$staging/source/"
  if [[ -e $app/$component ]]; then
    rsync "${sync_options[@]}" -- "$app/$component" "$backup/source/"
  fi
done
(
  cd -- "$backup/source"
  find . -type f -print0 | sort -z | xargs -0r sha256sum -- >"$backup/code.sha256"
)

# Python's standard SQLite backup API makes a consistent snapshot of each live DB,
# including WAL contents. The source database connection uses read-only mode.
"$python_bin" -I - "$state" "$backup/sqlite" <<'PY'
from contextlib import closing
from pathlib import Path
import sqlite3
import sys

state, output = map(Path, sys.argv[1:])
try:
    for name in ('config.sqlite', 'docs.sqlite', 'memory.sqlite', 'session-distill.sqlite'):
        path = state / name
        if path.is_file() and not path.is_symlink():
            with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as src:
                with closing(sqlite3.connect(output / name)) as dst:
                    src.backup(dst)
except (OSError, sqlite3.Error):
    sys.exit('SQLite backup failed. Check database availability and permissions before retrying.')
PY

# Test the staged source with a clean environment and isolated temporary directories.
# Dependency download may use the configured pip index or an operator-provided wheelhouse.
"$venv_python" -m pip install -r "$staging/source/requirements.txt"
(
  cd -- "$staging/source"
  env -i PATH=/usr/bin:/bin HOME="$staging/test-home" TMPDIR="$staging/test-home" \
    "$venv_python" -B -m unittest discover -s tests -v
)

shopt -s nullglob
unit_templates=("$staging/source"/deploy/vm2-dsh/systemd/oak-*.service "$staging/source"/deploy/vm2-dsh/systemd/oak-*.timer)
(( ${#unit_templates[@]} )) || fail 'No systemd unit templates in staged release.'
if [[ ! -f /etc/open-agent-kit/philosophy.env ]]; then
  unit_templates=("${unit_templates[@]//*oak-mcp-philosophy.service}")
fi

# Copy only release components. Leave local files, systemd drop-ins, and data in place.
for component in "${components[@]}"; do
  rsync "${sync_options[@]}" -- "$staging/source/$component" "$app/"
done
for template in "${unit_templates[@]}"; do
  installed="$unit_dir/${template##*/}"
  if [[ -f $installed ]]; then
    install -m 0600 -- "$installed" "$backup/systemd/"
  fi
  if ! cmp -s -- "$template" "$installed"; then
    install -m 0644 -- "$template" "$installed"
  fi
done
systemctl daemon-reload
active_units=()
for unit in "${units[@]}"; do
  if systemctl is-active --quiet "$unit"; then
    active_units+=("$unit")
  else
    printf 'Skipping service that is not active: %s\n' "$unit"
  fi
done
for unit in "${active_units[@]}"; do
  systemctl try-restart "$unit"
  systemctl is-active --quiet "$unit" || fail "Service did not return to active: $unit"
  printf 'Verified active after restart: %s\n' "$unit"
done
printf '%s\n' 'Upgrade finished.'
