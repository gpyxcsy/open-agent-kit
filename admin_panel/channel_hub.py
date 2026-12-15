"""Universal OAK multi-channel memory, preset metadata, compaction, and adapter hub."""
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import yaml

from fastapi import HTTPException


OPERATIONS = {
    'overview', 'persona', 'save-persona', 'extract', 'reset-cursor', 'stats',
    'chats', 'read', 'forget', 'compress', 'save-settings', 'get-model', 'save-model',
}
MAX_FRAME = 1024 * 1024
_PRESETS_DIR = Path(__file__).resolve().parents[1] / 'dsh-bundle' / 'open-agent-kit' / 'presets'
MCP_TARGET_LABELS = {
    'private': '私有通用 MCP (:8071 · 个人+文档)',
    'public': '公开只读 MCP (:8072 · 禁私密记忆)',
    'philosophy': '专库检索 MCP (:8073 · Parent-Child 专库)',
}
_COMPACTION_BLOCK = re.compile(
    r"(name:\s*['\"]?@deepseek-ai/dsh-compaction-basic['\"]?\s*\r?\n"
    r"(?:[ \t]+[^\r\n]*\r?\n)*?[ \t]+config:\s*\{[^}]*\})"
)


class _PresetLoader(yaml.SafeLoader):
    pass


_PresetLoader.add_constructor('tag:yaml.org,2002:js', lambda loader, node: loader.construct_scalar(node))


def load_builtin_presets():
    presets = []
    if _PRESETS_DIR.is_dir():
        for path in sorted(_PRESETS_DIR.glob('*.patch.yml')):
            try:
                rows = yaml.load(path.read_text(encoding='utf-8'), Loader=_PresetLoader) or []
            except (OSError, yaml.YAMLError):
                continue
            for row in rows:
                for entry in row.get('insert', ()):
                    cfg = entry.get('config') or {}
                    pid = cfg.get('id')
                    if not pid:
                        continue
                    plugins = cfg.get('plugins') or []
                    persona_cfg = next((p.get('config') or {} for p in plugins if p.get('id') == 'persona'), {})
                    mcp_plugin = next((p for p in plugins if p.get('name') == '@deepseek-ai/dsh-mcp-client'), {})
                    mcp_url = str((mcp_plugin.get('config') or {}).get('url', ''))
                    if 'OAK_PHILOSOPHY_MCP_URL' in mcp_url:
                        mcp_target = 'philosophy'
                    elif 'OAK_PUBLIC_MCP_URL' in mcp_url:
                        mcp_target = 'public'
                    else:
                        mcp_target = 'private'
                    scope_note = {
                        'se-partner': 'DSH Web / 飞书私聊（工程排障与方案协作）',
                        'sister': 'DSH Web / 飞书私聊（温柔俏皮日常陪伴）',
                        'orthodox-marxist': 'DSH Web / 学术渠道（严谨马克思主义论证）',
                        'tieba-readonly': '贴吧公开帖（只读公开库 + 草稿审批出站）',
                        'ops-engineer': '企业运维 / 飞书（允许联网 + 写脚本排障 + 私有库）',
                        'code-architect': '企业研发 / 飞书（代码与 Agent 架构阅读 + 改代码）',
                        'kb-assistant': '全员群 / 飞书公开问答（只读公开库 + 禁执行脚本）',
                    }.get(pid, 'DSH / SDK 渠道会话')
                    presets.append({
                        'id': pid,
                        'config_key': pid.replace('-', '_'),
                        'name': cfg.get('name', pid),
                        'description': cfg.get('description', ''),
                        'scope': scope_note,
                        'mcp_target': mcp_target,
                        'prefix': str(persona_cfg.get('prefix', '')).strip(),
                    })
    presets.append({
        'id': 'strict-ops',
        'config_key': 'strict_ops',
        'name': '严格运维（strict_ops）',
        'description': '只按可核验事实与最小改动执行，仅在配置为默认值或受控运维脚本时选用。',
        'scope': 'SDK / 运维子会话',
        'mcp_target': 'private',
        'prefix': '该预设由服务端配置标识触发，遵循严格最小权限与事实验证约束。',
    })
    return presets


def preset_catalog_entry(preset, builtin=None):
    row = {**(builtin or {}), **(preset or {})}
    if builtin is not None:
        row.update(id=builtin['id'], config_key=builtin['config_key'])
    else:
        row['config_key'] = row['id']
    return {**row, 'source': 'builtin' if builtin is not None else 'custom',
            'builtin': builtin is not None, 'overridden': builtin is not None and preset is not None,
            'readonly': False, 'editable': True, 'mcp_target_label': MCP_TARGET_LABELS[row['mcp_target']]}


def load_preset_catalog(store=None):
    custom = store.get_config()['custom_presets'].copy() if store is not None else {}
    presets = []
    for builtin in load_builtin_presets():
        override = custom.pop(builtin['id'], None)
        alias_override = custom.pop(builtin['config_key'], None)
        presets.append(preset_catalog_entry(override if override is not None else alias_override, builtin))
    presets.extend(preset_catalog_entry(custom[preset_id]) for preset_id in sorted(custom))
    return presets


def prompt_architecture():
    return [
        {
            'id': 'dsh-presets',
            'channels': ['Web', 'SDK', 'DSH IM', 'Tieba'],
            'sources': ['@deepseek-ai/dsh-persona', 'OAK MCP runtime_switches.custom_persona_prompt'],
            'summary': 'DSH 通过 @deepseek-ai/dsh-persona 载入基础提示词。受信的私有 MCP 会话可从 runtime_switches 获取管理员配置的 custom_persona_prompt。DSH IM 按渠道和会话作用域调用记忆服务。贴吧只读入口使用公开预设和公开 MCP。',
        },
        {
            'id': 'independent-channel-service',
            'channels': ['Independent Channel Service'],
            'sources': ['persona.md', 'mode rules', 'memory injection', 'local Unix socket'],
            'summary': '独立通道服务（oak-qq / ChannelMemoryEngine）负责管理 persona.md、模式规则和记忆注入。通道适配器经本地 Unix 套接字接收上下文，第三方 QQ 插件只负责消息适配。',
        },
    ]


def acl_model():
    return {
        'summary': '按可信的渠道身份解析 POSIX 风格权限。模型运行前，网关可查询有效权限。',
        'roles': {
            'owner': {'default_bits': 'rwx', 'memory_scope': 'personal'},
            'group': {'default_bits': 'r--', 'memory_scope': 'group'},
            'other': {'default_bits': 'r--', 'memory_scope': 'public'},
        },
        'bits': {'r': '读取知识和范围内的记忆', 'w': '写入记忆或工作区', 'x': '执行工具'},
        'sudo': {'min_ttl_minutes': 1, 'max_ttl_minutes': 10080, 'revoke': 'DELETE /api/acl/{subject_id}?temp_only=true'},
        'admin_path': '/api/acl',
        'strict_path': '/api/acl/strict',
        'resolve_path': '/api/acl/resolve',
        'runtime_field': 'runtime_switches.acl',
        'strict_acl_env': 'OAK_STRICT_ACL',
        'commands': ['/授权', '/撤权', '/查权'],
        'compatible_when_empty': True,
    }


def channel_contract():
    return {
        'rag_modes': [
            {
                'id': 'auto',
                'label': '自动（auto · 推荐）',
                'summary': '按话题漂移与工作集重叠度（阈值 0.27）按需检索；同话题追问复用 L1 会话缓存，闲聊跳过检索以省耗时与 Token。',
            },
            {
                'id': 'strict',
                'label': '严格（strict）',
                'summary': '每轮用户提问强制检索后端知识库与私有记忆，不跳过；适合高严谨度查证场景。',
            },
            {
                'id': 'off',
                'label': '关闭（off）',
                'summary': '关闭自动检索，仅当用户显式发送 `/rag ...` 或模型主动调用检索工具时才查库。',
            },
        ],
        'memory_layers': [
            {'layer': 'L1 · WAL 事件缓冲', 'summary': '各渠道对话事件先无阻塞落盘 SQLite WAL，支持按群/个人/线程隔离与密钥/注入脱敏。'},
            {'layer': 'L2 · AI 提炼与指纹去重', 'summary': '纯寒暄零模型调用直接推进游标；达到条数/间隔/静默阈值才直连推理模型提炼事实，经 SQLite 真值去重后写入。'},
            {'layer': 'L3 · FSRS 衰减与混合召回', 'summary': 'SQLite 存权威正文与半衰期（30–365 天），Mem0/Milvus 提供向量召回与 BGE 精排，高价值条目晋升 Markdown 冷归档。'},
        ],
        'mcp_endpoints': [
            {'name': '私有记忆 + Parent-Child 专库', 'url': 'http://127.0.0.1:8073/mcp', 'headers': 'Authorization: Bearer <OAK_PHILOSOPHY_MCP_TOKEN>\nX-User-Id: <trusted_principal_id>', 'tools': 'smart_rag_query / memory_recall / memory_remember'},
            {'name': '私有记忆 + 通用文档', 'url': 'http://127.0.0.1:8071/mcp', 'headers': 'Authorization: Bearer <OAK_MCP_TOKEN>\nX-User-Id: <trusted_principal_id>', 'tools': 'smart_rag_query / memory_recall / memory_remember / distill_and_promote'},
            {'name': '公开只读（贴吧/访客）', 'url': 'http://127.0.0.1:8072/mcp', 'headers': '无需私有身份头（严禁读写个人记忆）', 'tools': 'smart_rag_query / runtime_switches / ping'},
        ],
        'python_snippet': (
            "from mcp_hub.channel_memory import ChannelMemoryEngine, OpenAICompatModel\n"
            "ask = OpenAICompatModel.from_env()  # 读取 OAK_CHANNEL_MODEL_URL / ID / KEY_FILE\n"
            "engine = ChannelMemoryEngine('channel_memory.sqlite', oak_service, ask=ask)\n"
            "ctx = engine.recall_context('feishu', user_id, text)\n"
            "engine.capture('feishu', user_id, kind='private', user_id=user_id,\n"
            "               speaker=user_id, owner=True, is_bot=False, text=text)"
        ),
        'rotation_guide': (
            '管理员可通过通道服务配置接口更新独立提炼模型的端点、模型 ID 和推理参数，保存后立即生效。'
            'API 密钥只写，留空保留当前凭据，清除自定义密钥后恢复系统凭据。'
        ),
    }


def _sync_compaction_patch_files(threshold_ratio, retain_ratio):
    raw_paths = os.environ.get('OAK_COMPACTION_PATCH_FILES', '').strip()
    if not raw_paths:
        return False, 0, []
    synced = 0
    errors = []
    for item in raw_paths.split(os.pathsep):
        path = Path(item.strip())
        try:
            if not path.is_file():
                continue
            text = path.read_text(encoding='utf-8')
        except OSError as exc:
            errors.append(f'{path.name}: {exc.strerror or exc}')
            continue
        lines = text.splitlines(keepends=True)
        changed = False
        in_compaction = False
        has_retain = False
        out = []
        for idx, line in enumerate(lines):
            stripped = line.lstrip()
            if 'dsh-compaction-basic' in line:
                in_compaction = True
                has_retain = False
                if '{' in line and 'thresholdRatio' in line:
                    updated = re.sub(r'thresholdRatio\s*:\s*[-.\d]+', f'thresholdRatio: {threshold_ratio}', line)
                    if 'retainRatio' in updated:
                        updated = re.sub(r'retainRatio\s*:\s*[-.\d]+', f'retainRatio: {retain_ratio}', updated)
                    else:
                        updated = re.sub(r'\s*\}', f', retainRatio: {retain_ratio} }}', updated, count=1)
                    changed |= updated != line
                    line = updated
                    in_compaction = False
            elif in_compaction:
                if re.match(r'\s*-\s+(?:id|name):', line):
                    if not has_retain and out:
                        indent = ' ' * (len(out[-1]) - len(out[-1].lstrip()))
                        out.append(f'{indent}retainRatio: {retain_ratio}\n')
                        changed = True
                    in_compaction = False
                elif stripped.startswith('config:') and '{' in stripped:
                    updated = re.sub(r'thresholdRatio\s*:\s*[-.\d]+', f'thresholdRatio: {threshold_ratio}', line)
                    if 'retainRatio' in updated:
                        updated = re.sub(r'retainRatio\s*:\s*[-.\d]+', f'retainRatio: {retain_ratio}', updated)
                    else:
                        updated = re.sub(r'\s*\}', f', retainRatio: {retain_ratio} }}', updated, count=1)
                    changed |= updated != line
                    line = updated
                    in_compaction = False
                elif stripped.startswith('thresholdRatio:'):
                    updated = re.sub(r'(thresholdRatio:\s*)[-.\d]+', rf'\g<1>{threshold_ratio}', line)
                    changed |= updated != line
                    line = updated
                elif stripped.startswith('retainRatio:'):
                    updated = re.sub(r'(retainRatio:\s*)[-.\d]+', rf'\g<1>{retain_ratio}', line)
                    changed |= updated != line
                    line = updated
                    has_retain = True
            out.append(line)
        if changed:
            try:
                path.write_text(''.join(out), encoding='utf-8')
                synced += 1
            except OSError as exc:
                errors.append(f'{path.name}: {exc.strerror or exc}')
    return synced > 0, synced, errors


def get_compaction_policy(store):
    cfg = store.get_config()
    return {
        'compaction_threshold_ratio': float(cfg.get('compaction_threshold_ratio', 0.45)),
        'compaction_retain_ratio': float(cfg.get('compaction_retain_ratio', 0.08)),
        'compaction_sync_archive': bool(cfg.get('compaction_sync_archive', True)),
        'patch_files_configured': bool(os.environ.get('OAK_COMPACTION_PATCH_FILES', '').strip()),
        'description': (
            '由 OAK 统一管理所有渠道会话的上下文压缩线（thresholdRatio）、原文保留比例（retainRatio）'
            '与压缩归档联动开关：触发压缩后自动写入 OAK zone=context 归档并触发预召回。'
        ),
    }


def save_compaction_policy(store, updates):
    allowed = {}
    for key in ('compaction_threshold_ratio', 'compaction_retain_ratio', 'compaction_sync_archive'):
        if key in updates:
            allowed[key] = updates[key]
    if not allowed:
        raise ValueError('empty compaction update')
    saved = store.update_config(allowed)
    threshold = float(saved.get('compaction_threshold_ratio', 0.45))
    retain = float(saved.get('compaction_retain_ratio', 0.08))
    synced, synced_count, sync_errors = _sync_compaction_patch_files(threshold, retain)
    return {
        **get_compaction_policy(store),
        'patch_synced': synced,
        'patch_files_updated': synced_count,
        'patch_errors': sync_errors,
        'restart_required': synced,
    }


RESTARTABLE_UNITS = {
    'oak-dsh': 'oak-dsh.service',
    'oak-qq': 'oak-qq.service',
    'oak-feishu-mem': 'oak-feishu-mem.service',
    'oak-mcp': 'oak-mcp.service',
    'oak-mcp-public': 'oak-mcp-public.service',
    'oak-mcp-philosophy': 'oak-mcp-philosophy.service',
    'oak-admin': 'oak-admin.service',
    'oak-tieba': 'oak-tieba.service',
    'oak-tieba-mem': 'oak-tieba-mem.service',
}


def get_system_services():
    enabled = os.environ.get('OAK_SYSTEM_CONTROL_ENABLED') == '1'
    services = []
    for key, unit in RESTARTABLE_UNITS.items():
        if key in ('oak-tieba', 'oak-tieba-mem') and not (os.environ.get('OAK_TIEBA_ADMIN_SOCKET') or Path('/run/oak-tieba-mem/admin.sock').exists()):
            continue
        state = 'unknown'
        if enabled:
            try:
                load = subprocess.run(
                    ['systemctl', 'show', '-p', 'LoadState', '--value', unit],
                    capture_output=True, text=True, timeout=3, check=False,
                )
                if (load.stdout or '').strip() == 'not-found':
                    continue
                out = subprocess.run(
                    ['systemctl', 'is-active', unit],
                    capture_output=True, text=True, timeout=3, check=False,
                )
                state = (out.stdout or out.stderr).strip() or 'unknown'
            except (OSError, subprocess.SubprocessError):
                state = 'unavailable'
        services.append({'id': key, 'unit': unit, 'state': state})
    return {'enabled': enabled, 'services': services}


def restart_system_service(service_id):
    if service_id not in RESTARTABLE_UNITS:
        raise HTTPException(404, '未知系统服务')
    if os.environ.get('OAK_SYSTEM_CONTROL_ENABLED') != '1':
        raise HTTPException(503, '未启用在线服务重启（请由系统运维配置 polkit 与 OAK_SYSTEM_CONTROL_ENABLED=1）')
    unit = RESTARTABLE_UNITS[service_id]
    if service_id == 'oak-admin':
        # Schedule delayed self-restart so the HTTP response returns 200 before uvicorn stops.
        try:
            subprocess.Popen(
                ['sh', '-c', f'sleep 0.6 && systemctl restart {unit}'],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
            )
        except OSError as exc:
            raise HTTPException(500, f'触发服务重启失败：{exc.strerror or exc}') from None
        return {'restarted': True, 'service': service_id, 'unit': unit, 'state': 'restarting', 'delayed': True}
    try:
        res = subprocess.run(
            ['systemctl', 'restart', unit],
            capture_output=True, text=True, timeout=30, check=False,
        )
    except subprocess.TimeoutExpired:
        raise HTTPException(504, f'重启 {unit} 超时，请稍后刷新状态') from None
    except OSError as exc:
        raise HTTPException(500, f'无法调用 systemctl：{exc.strerror or exc}') from None
    if res.returncode != 0:
        detail = (res.stderr or res.stdout or '').strip()[:200] or f'exit {res.returncode}'
        raise HTTPException(500, f'重启 {unit} 失败：{detail}')
    active = subprocess.run(
        ['systemctl', 'is-active', unit],
        capture_output=True, text=True, timeout=5, check=False,
    )
    state = (active.stdout or '').strip() or 'unknown'
    return {'restarted': True, 'service': service_id, 'unit': unit, 'state': state, 'delayed': False}


def _channel_sockets():
    return {
        'qq': os.environ.get('OAK_CHANNEL_ADMIN_SOCKET') or os.environ.get('OAK_QQ_ADMIN_SOCKET') or '/run/oak-qq/admin.sock',
        'tieba': os.environ.get('OAK_TIEBA_ADMIN_SOCKET') or '/run/oak-tieba-mem/admin.sock',
    }


def list_configured_channels():
    channels = []
    for channel, path in _channel_sockets().items():
        configured = (channel == 'qq' or bool(os.environ.get('OAK_TIEBA_ADMIN_SOCKET')) or Path(path).exists())
        if configured:
            try:
                connected = channel_console_call('overview', {}, channel=channel).get('connected') is True
            except HTTPException:
                connected = False
            channels.append({'id': channel, 'label': 'QQ 通道' if channel == 'qq' else '贴吧通道',
                             'connected': connected, 'native_url': '/api/tieba-dsh/enter' if channel == 'tieba' else '/channels?channel=qq'})
    return channels


def channel_console_call(operation, arguments, channel='qq'):
    if operation not in OPERATIONS:
        raise HTTPException(404, '未知通道管理操作')
    if operation == 'forget' and (arguments.get('confirm') is not True or not arguments.get('chatId')):
        raise HTTPException(422, '清除历史需要确认目标聊天')
    request = json.dumps({'id': 1, 'method': 'console', 'data': {'operation': operation, 'arguments': arguments}},
                         ensure_ascii=False).encode('utf-8') + b'\n'
    if len(request) > MAX_FRAME:
        raise HTTPException(413, '请求过大')
    if not isinstance(channel, str) or channel not in _channel_sockets():
        raise HTTPException(422, '未知通道')
    socket_path = _channel_sockets()[channel]
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(180 if operation in ('extract', 'compress') else 10)
            client.connect(socket_path)
            client.sendall(request)
            with client.makefile('rb') as stream:
                frame = stream.readline(MAX_FRAME + 1)
        if len(frame) > MAX_FRAME or not frame.endswith(b'\n'):
            raise ValueError('Invalid frame')
        response = json.loads(frame)
        if response.get('id') != 1 or response.get('error') or 'result' not in response:
            raise ValueError('Invalid reply')
    except (OSError, AttributeError, ValueError):
        raise HTTPException(503, '通道记忆服务暂未连接或操作未完成，请刷新核对状态') from None
    result = response['result']
    if isinstance(result, dict) and result.get('ok') is False:
        raise HTTPException(409, str(result.get('message') or '操作未完成')[:240])
    return result
