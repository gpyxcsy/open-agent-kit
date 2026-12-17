#!/usr/bin/env python3
"""Daily/periodic resource & service watchdog for OAK systems.

Checks disk usage, available RAM, Swap usage, systemd units, and HTTP/Docker health.
Only sends alerts (via NapCat QQ OneBot HTTP or Feishu OpenAPI) when a threshold is
breached or --test-alert / --always-report is explicitly passed, with cooldown dedup.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


def read_meminfo():
    info = {}
    for line in Path('/proc/meminfo').read_text(encoding='utf-8').splitlines():
        if ':' not in line:
            continue
        k, rest = line.split(':', 1)
        val_kb = int(rest.strip().split()[0])
        info[k] = val_kb
    total = info.get('MemTotal', 1)
    avail = info.get('MemAvailable', info.get('MemFree', 0))
    swap_total = info.get('SwapTotal', 0)
    swap_free = info.get('SwapFree', 0)
    mem_used_pct = round((1.0 - avail / total) * 100.0, 1)
    swap_used_pct = round((1.0 - swap_free / swap_total) * 100.0, 1) if swap_total > 0 else 0.0
    return {
        'mem_total_mb': round(total / 1024),
        'mem_avail_mb': round(avail / 1024),
        'mem_used_pct': mem_used_pct,
        'swap_total_mb': round(swap_total / 1024),
        'swap_used_pct': swap_used_pct,
    }


def read_disks(paths):
    seen_devs = set()
    rows = []
    for p in paths:
        path = Path(p)
        if not path.exists():
            continue
        st = os.stat(path)
        if st.st_dev in seen_devs:
            continue
        seen_devs.add(st.st_dev)
        du = shutil.disk_usage(path)
        used_pct = round((du.used / du.total) * 100.0, 1) if du.total else 0.0
        rows.append({
            'path': str(path),
            'total_gb': round(du.total / (1024 ** 3), 1),
            'free_gb': round(du.free / (1024 ** 3), 1),
            'used_pct': used_pct,
        })
    return rows


def check_units(units, *, keys=None, label=''):
    bad = []
    for u in units:
        if not u:
            continue
        try:
            res = subprocess.run(['systemctl', 'is-active', u], capture_output=True, text=True, timeout=5)
            state = res.stdout.strip() or 'unknown'
        except subprocess.TimeoutExpired:
            state = 'timeout'
        if state != 'active':
            bad.append(f'{u}={state}')
            if keys is not None:
                keys.append(f'unit:{label}:{u}')
    return bad


class _SameOriginRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Keep a probe's bearer token from following a cross-origin redirect."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        def origin(url):
            parts = urllib.parse.urlsplit(url)
            return parts.scheme, parts.hostname, parts.port or (443 if parts.scheme == 'https' else 80)

        if origin(req.full_url) != origin(newurl):
            raise urllib.error.HTTPError(req.full_url, code, 'Cross-origin authenticated redirect refused', headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def check_urls(urls, bearer_env=None, *, keys=None, label=''):
    """Probe URLs; ENVNAME@http(s)://... overrides the default bearer env name.

    --bearer-env / OAK_WATCHDOG_BEARER_ENV applies to plain URL entries.
    Tokens are read only from the environment and never included in diagnostics.
    """
    bad = []
    default_env = bearer_env if bearer_env is not None else os.environ.get('OAK_WATCHDOG_BEARER_ENV', '')
    for spec in urls:
        if not spec:
            continue
        u = spec
        env_name = default_env
        if not spec.startswith(('http://', 'https://')):
            prefix, separator, candidate = spec.partition('@')
            if separator and candidate.startswith(('http://', 'https://')):
                env_name, u = prefix, candidate
        try:
            headers = {}
            if env_name:
                token = os.environ.get(env_name)
                if not token:
                    bad.append(f'{u} (bearer environment variable {env_name} is missing or empty)')
                    if keys is not None:
                        keys.append(f'url:{label}:{u}')
                    continue
                headers['Authorization'] = f'Bearer {token}'
            req = urllib.request.Request(u, headers=headers)
            open_url = (urllib.request.build_opener(_SameOriginRedirectHandler()).open
                        if headers else urllib.request.urlopen)
            with open_url(req, timeout=4) as r:
                if r.status >= 400:
                    bad.append(f'{u} HTTP {r.status}')
                else:
                    continue
        except urllib.error.HTTPError as e:
            bad.append(f'{u} HTTP {e.code}')
        except Exception as e:
            bad.append(f'{u} ({type(e).__name__})')
        if keys is not None:
            keys.append(f'url:{label}:{u}')
    return bad


def check_remote_hosts(specs, *, keys=None):
    """specs: list of 'label|ssh_target|port|paths_csv|urls_csv'"""
    alerts = []
    summaries = []
    for spec in specs:
        parts = spec.split('|')
        if len(parts) < 4:
            continue
        label, target, port, paths_csv = parts[:4]
        urls_csv = parts[4] if len(parts) > 4 else ''
        remote_py = (
            "import json,os,shutil,urllib.request\n"
            "from pathlib import Path\n"
            "info={l.split(':',1)[0]:int(l.split(':',1)[1].strip().split()[0]) for l in Path('/proc/meminfo').read_text().splitlines() if ':' in l}\n"
            "avail=info.get('MemAvailable',0);total=info.get('MemTotal',1)\n"
            "mem_pct=round((1-avail/total)*100,1)\n"
            "swap_t=info.get('SwapTotal',0);swap_f=info.get('SwapFree',0)\n"
            "swap_pct=round((1-swap_f/swap_t)*100,1) if swap_t else 0\n"
            "disks=[]\n"
            f"for p in {json.dumps([x for x in paths_csv.split(',') if x])}:\n"
            " if Path(p).exists():\n"
            "  du=shutil.disk_usage(p);disks.append({'path':p,'free_gb':round(du.free/1024**3,1),'used_pct':round(du.used/du.total*100,1)})\n"
            "bad_u=[]\n"
            f"for u in {json.dumps([x for x in urls_csv.split(',') if x])}:\n"
            " try:\n"
            "  with urllib.request.urlopen(u,timeout=3) as r:\n"
            "   if r.status>=400: bad_u.append(u)\n"
            " except Exception: bad_u.append(u)\n"
            "print(json.dumps({'mem_pct':mem_pct,'avail_mb':round(avail/1024),'swap_pct':swap_pct,'disks':disks,'bad_urls':bad_u}))\n"
        )
        try:
            cmd = ['ssh', '-p', str(port or 22), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', target, 'python3', '-']
            res = subprocess.run(cmd, input=remote_py, capture_output=True, text=True, timeout=15)
            if res.returncode != 0:
                alerts.append(f'[{label}] SSH 巡检失败 (rc={res.returncode})')
                if keys is not None:
                    keys.append(f'remote:{label}:{target}:{port}')
                continue
            data = json.loads(res.stdout.strip())
            summaries.append((label, data))
        except Exception as e:
            alerts.append(f'[{label}] 巡检异常: {type(e).__name__}')
            if keys is not None:
                keys.append(f'remote:{label}:{target}:{port}')
    return alerts, summaries


def check_metrics_urls(specs, *, keys=None):
    """specs: list of 'label|http://host:port/' returning json {mem_pct, avail_mb, swap_pct, disk_pct, free_gb, bad_containers}"""
    alerts = []
    summaries = []
    for spec in specs:
        parts = spec.split('|', 1)
        if len(parts) != 2:
            continue
        label, url = parts
        try:
            with urllib.request.urlopen(url, timeout=4) as r:
                data = json.loads(r.read().decode('utf-8'))
            summaries.append((label, {
                'mem_pct': data.get('mem_pct', 0),
                'avail_mb': data.get('avail_mb', 0),
                'swap_pct': data.get('swap_pct', 0),
                'disks': [{'path': '/', 'used_pct': data.get('disk_pct', 0), 'free_gb': data.get('free_gb', 0)}],
                'bad_urls': [f"容器异常:{','.join(data['bad_containers'])}"] if data.get('bad_containers') else [],
                'bad_url_keys': [f'container:{label}:{name}' for name in (data.get('bad_containers') or [])],
            }))
        except Exception as e:
            alerts.append(f'[{label}] 指标拉取失败: {type(e).__name__}')
            if keys is not None:
                keys.append(f'metrics:{label}')
    return alerts, summaries


def write_state(path, state):
    """Replace a complete JSON snapshot atomically on the same filesystem."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent,
                                         prefix=f'.{path.name}.', suffix='.tmp', delete=False) as stream:
            temp_path = Path(stream.name)
            json.dump(state, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_path, path)
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)


def send_qq(text, *, owner_qq, napcat_cfg_path='/var/lib/napcat/config/onebot11.example.json'):
    cfg = json.loads(Path(napcat_cfg_path).read_text(encoding='utf-8'))
    http_srv = (cfg.get('network', {}).get('httpServers') or [{}])[0]
    port = int(http_srv.get('port', 3000))
    token = http_srv.get('token', '')
    url = f'http://127.0.0.1:{port}/send_private_msg'
    body = json.dumps({'user_id': int(owner_qq), 'message': text}, ensure_ascii=False).encode('utf-8')
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = f'Bearer {token}'
    req = urllib.request.Request(url, data=body, headers=headers)
    with urllib.request.urlopen(req, timeout=10) as r:
        resp = json.loads(r.read().decode('utf-8'))
        if resp.get('status') not in ('ok', None) and resp.get('retcode', 0) != 0:
            raise RuntimeError(f'OneBot send failed: {resp}')
    return True


def send_feishu(text, *, app_id, secret_ref, open_ids, creds_file='/var/lib/open-agent-kit/dsh/.credentials.yaml'):
    import yaml
    creds = yaml.safe_load(Path(creds_file).read_text(encoding='utf-8')).get('refs', {})
    secret = creds[secret_ref]
    if isinstance(secret, dict):
        secret = secret.get('value', '')
    token_req = urllib.request.Request(
        'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
        data=json.dumps({'app_id': app_id, 'app_secret': secret}).encode('utf-8'),
        headers={'Content-Type': 'application/json'},
    )
    with urllib.request.urlopen(token_req, timeout=10) as r:
        tok = json.loads(r.read().decode('utf-8')).get('tenant_access_token')
    if not tok:
        raise RuntimeError('Failed to fetch Feishu tenant_access_token')
    sent = 0
    for oid in open_ids:
        oid = oid.strip()
        if not oid:
            continue
        msg_req = urllib.request.Request(
            'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id',
            data=json.dumps({
                'receive_id': oid,
                'msg_type': 'text',
                'content': json.dumps({'text': text}, ensure_ascii=False),
            }, ensure_ascii=False).encode('utf-8'),
            headers={'Content-Type': 'application/json', 'Authorization': f'Bearer {tok}'},
        )
        with urllib.request.urlopen(msg_req, timeout=10) as r:
            resp = json.loads(r.read().decode('utf-8'))
            if resp.get('code', 0) != 0:
                raise RuntimeError(f'Feishu send failed: {resp.get("code")} {resp.get("msg")}')
            sent += 1
    return sent > 0


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--label', required=True)
    p.add_argument('--disk-paths', default='/')
    p.add_argument('--disk-threshold', type=float, default=85.0)
    p.add_argument('--min-free-gb', type=float, default=3.0)
    p.add_argument('--mem-threshold', type=float, default=90.0)
    p.add_argument('--swap-threshold', type=float, default=85.0)
    p.add_argument('--units', default='')
    p.add_argument('--urls', default='', help='Comma-separated URLs or ENVNAME@http(s)://... entries')
    p.add_argument('--bearer-env', default=None,
                   help='Environment variable containing the bearer token for plain --urls entries '
                        '(default: OAK_WATCHDOG_BEARER_ENV)')
    p.add_argument('--remote', action='append', default=[])
    p.add_argument('--metrics-url', action='append', default=[])
    p.add_argument('--channel', choices=['qq', 'feishu', 'none'], default='none')
    p.add_argument('--qq-owner', default='')
    p.add_argument('--napcat-cfg', default=os.environ.get('OAK_NAPCAT_CFG', '/var/lib/napcat/config/onebot11.json'))
    p.add_argument('--feishu-app-id', default='')
    p.add_argument('--feishu-secret-ref', default='')
    p.add_argument('--feishu-open-ids', default='')
    p.add_argument('--state-file', default='/tmp/oak-watchdog-state.json')
    p.add_argument('--cooldown-sec', type=int, default=21600)
    p.add_argument('--always-report', action='store_true')
    p.add_argument('--test-alert', action='store_true')
    args = p.parse_args()

    mem = read_meminfo()
    disks = read_disks([x.strip() for x in args.disk_paths.split(',') if x.strip()])
    keys = []
    bad_units = check_units([x.strip() for x in args.units.split(',') if x.strip()], keys=keys, label=args.label)
    bad_urls = check_urls([x.strip() for x in args.urls.split(',') if x.strip()], args.bearer_env,
                          keys=keys, label=args.label)
    rem_alerts, rem_summaries = check_remote_hosts(args.remote, keys=keys)
    m_alerts, m_summaries = check_metrics_urls(args.metrics_url, keys=keys)
    rem_alerts.extend(m_alerts)
    rem_summaries.extend(m_summaries)

    alerts = []
    for d in disks:
        if d['used_pct'] >= args.disk_threshold or d['free_gb'] <= args.min_free_gb:
            alerts.append(f"[{args.label}] 磁盘告警 {d['path']} 已用 {d['used_pct']}%（仅剩 {d['free_gb']} GB）")
            keys.append(f"disk:{args.label}:{d['path']}")
    if mem['mem_used_pct'] >= args.mem_threshold:
        alerts.append(f"[{args.label}] 内存告警 已用 {mem['mem_used_pct']}%（可用 {mem['mem_avail_mb']} MB / {mem['mem_total_mb']} MB）")
        keys.append(f'mem:{args.label}')
    if mem['swap_total_mb'] > 0 and mem['swap_used_pct'] >= args.swap_threshold:
        alerts.append(f"[{args.label}] Swap 告警 已用 {mem['swap_used_pct']}%")
        keys.append(f'swap:{args.label}')
    if bad_units:
        alerts.append(f"[{args.label}] 服务异常: {', '.join(bad_units)}")
    if bad_urls:
        alerts.append(f"[{args.label}] 接口异常: {', '.join(bad_urls)}")

    alerts.extend(rem_alerts)
    for rlabel, rdata in rem_summaries:
        for d in rdata.get('disks', []):
            if d['used_pct'] >= args.disk_threshold or d['free_gb'] <= args.min_free_gb:
                alerts.append(f"[{rlabel}] 磁盘告警 {d['path']} 已用 {d['used_pct']}%（仅剩 {d['free_gb']} GB）")
                keys.append(f"disk:{rlabel}:{d['path']}")
        if rdata.get('mem_pct', 0) >= args.mem_threshold:
            alerts.append(f"[{rlabel}] 内存告警 已用 {rdata['mem_pct']}%（可用 {rdata['avail_mb']} MB）")
            keys.append(f'mem:{rlabel}')
        if rdata.get('swap_pct', 0) >= args.swap_threshold:
            alerts.append(f"[{rlabel}] Swap 告警 已用 {rdata['swap_pct']}%")
            keys.append(f'swap:{rlabel}')
        if rdata.get('bad_urls'):
            alerts.append(f"[{rlabel}] 接口异常: {', '.join(rdata['bad_urls'])}")
            keys.extend(rdata.get('bad_url_keys', [f'url:{rlabel}:{url}' for url in rdata['bad_urls']]))

    keys = sorted(set(keys))
    now = time.time()
    state_p = Path(args.state_file)
    try:
        prev = json.loads(state_p.read_text(encoding='utf-8')) if state_p.exists() else {}
    except Exception:
        prev = {}

    disk_summary = ' | '.join(f"{d['path']} {d['used_pct']}% (剩{d['free_gb']}G)" for d in disks)
    rem_lines = []
    for rlabel, rdata in rem_summaries:
        rds = ' '.join(f"{d['path']} {d['used_pct']}% (剩{d['free_gb']}G)" for d in rdata.get('disks', []))
        rem_lines.append(f"- {rlabel}: 内存已用 {rdata['mem_pct']}% (剩 {rdata['avail_mb']}MB), Swap {rdata['swap_pct']}%, 磁盘 {rds}")

    recovering = not alerts and bool(prev.get('keys') or prev.get('sig')) and not args.test_alert
    if args.test_alert:
        msg = (
            f"【系统资源监控自检 · {args.label}】\n"
            f"当前一切正常（测试通知）：\n"
            f"- {args.label}: 内存已用 {mem['mem_used_pct']}% (剩 {mem['mem_avail_mb']}MB), Swap {mem['swap_used_pct']}%, 磁盘 {disk_summary}\n"
            + ('\n'.join(rem_lines) + '\n' if rem_lines else '')
            + f"告警阈值：磁盘 ≥{args.disk_threshold}% 或剩余 ≤{args.min_free_gb}G，内存 ≥{args.mem_threshold}%，Swap ≥{args.swap_threshold}%。"
        )
    elif alerts:
        # Old snapshots remain readable; the first new alert migrates them to resource keys.
        same_alerts = prev.get('keys') == keys if 'keys' in prev else prev.get('sig') == '|'.join(sorted(alerts))
        if same_alerts and (now - prev.get('sent_at', 0)) < args.cooldown_sec:
            print(f"ALERTS (suppressed by cooldown): {alerts}")
            return 0
        msg = (
            f"⚠️【系统资源告警 · {args.label}】\n"
            + '\n'.join(f"• {a}" for a in alerts)
            + f"\n\n当前快照：\n- {args.label}: 内存已用 {mem['mem_used_pct']}% (剩 {mem['mem_avail_mb']}MB), 磁盘 {disk_summary}"
            + ('\n' + '\n'.join(rem_lines) if rem_lines else '')
        )
    elif recovering:
        msg = f"✅【系统已恢复正常 · {args.label}】\n- {args.label}: 内存已用 {mem['mem_used_pct']}%, 磁盘 {disk_summary}"
    elif args.always_report:
        msg = (
            f"【系统每日巡检 · {args.label}】全部正常\n"
            f"- {args.label}: 内存已用 {mem['mem_used_pct']}% (剩 {mem['mem_avail_mb']}MB), Swap {mem['swap_used_pct']}%, 磁盘 {disk_summary}\n"
            + ('\n'.join(rem_lines) if rem_lines else '')
        )
    else:
        print(f"OK [{args.label}] mem={mem['mem_used_pct']}% swap={mem['swap_used_pct']}% disk=[{disk_summary}]")
        return 0

    if args.channel == 'qq':
        if not args.qq_owner:
            raise ValueError('--qq-owner is required for QQ alerts')
        if not send_qq(msg, owner_qq=args.qq_owner, napcat_cfg_path=args.napcat_cfg):
            raise RuntimeError('QQ notification was not sent')
        print("Sent alert/notice via QQ")
    elif args.channel == 'feishu':
        if not send_feishu(
            msg,
            app_id=args.feishu_app_id,
            secret_ref=args.feishu_secret_ref,
            open_ids=args.feishu_open_ids.split(','),
        ):
            raise RuntimeError('Feishu notification was not sent')
        print("Sent alert/notice via Feishu")
    else:
        print(msg)

    if recovering:
        write_state(state_p, {})
    elif alerts and not args.test_alert:
        write_state(state_p, {'keys': keys, 'sent_at': now})
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
