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
    'chats', 'read', 'forget', 'compress', 'save-settings', 'get-model', 'save-model', 'list-models',
    'delete-pin', 'sync-pins',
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


_COMPACTION_NAME_RE = re.compile(r"name:\s*['\"]?@deepseek-ai/dsh-compaction-basic['\"]?(?:\s|$)")
_COMPACTION_ID_RE = re.compile(r"-\s+id:\s*['\"]?compaction-basic['\"]?(?:\s|$)")


def _is_compaction_header(line, next_lines):
    """Match either explicit `@deepseek-ai/dsh-compaction-basic` or `- id: compaction-basic` overrides."""
    if _COMPACTION_NAME_RE.search(line):
        return True
    if not _COMPACTION_ID_RE.search(line):
        return False
    # Avoid double-counting when `- id: compaction-basic` is followed by `name: '@deepseek-ai/dsh-compaction-basic'`.
    entry_indent = len(line) - len(line.lstrip(' '))
    for nxt in next_lines:
        s = nxt.lstrip(' ')
        if not s.strip() or s.startswith('#'):
            continue
        ind = len(nxt) - len(s)
        if ind < entry_indent or (ind <= entry_indent and re.match(r'-\s+(?:id|name):', s)):
            return True
        if _COMPACTION_NAME_RE.search(nxt):
            return False
        if s.startswith('config:'):
            return True
    return True


def _compaction_patch_paths():
    raw_paths = os.environ.get('OAK_COMPACTION_PATCH_FILES', '').strip()
    if not raw_paths:
        return []
    return [Path(item.strip()) for item in raw_paths.split(os.pathsep) if item.strip()]


def _format_inline_compaction_config(inner, *, threshold_ratio, retain_ratio, max_tokens,
                                     summarization_provider, summarization_model):
    # Preserve unrelated keys (e.g. auto, headroomTokens) in inline YAML flow mappings.
    parts = [part.strip() for part in inner.split(',') if part.strip()]
    updates = {
        'thresholdRatio': str(threshold_ratio),
        'retainRatio': str(retain_ratio),
        'maxTokens': str(int(max_tokens)),
    }
    remove_keys = set()
    if summarization_provider and summarization_model:
        updates['summarizationProvider'] = summarization_provider
        updates['summarizationModel'] = summarization_model
    else:
        remove_keys.update(('summarizationProvider', 'summarizationModel'))
    out_parts = []
    seen = set()
    for part in parts:
        m = re.match(r'^([A-Za-z_][A-Za-z0-9_]*)\s*:(.*)$', part)
        if not m:
            out_parts.append(part)
            continue
        k = m.group(1)
        if k in remove_keys:
            continue
        if k in updates:
            out_parts.append(f'{k}: {updates[k]}')
            seen.add(k)
        else:
            out_parts.append(part)
    for k, v in updates.items():
        if k not in seen:
            out_parts.append(f'{k}: {v}')
    return '{ ' + ', '.join(out_parts) + ' }'


def update_compaction_yaml(text, *, threshold_ratio, retain_ratio, max_tokens=4096,
                           summarization_provider='', summarization_model=''):
    """Update every @deepseek-ai/dsh-compaction-basic config block without altering YAML tags or unrelated lines."""
    lines = text.splitlines(keepends=True)
    if not lines:
        return text, False, 0
    default_eol = '\r\n' if '\r\n' in text else '\n'
    target_kv = {
        'thresholdRatio': str(threshold_ratio),
        'retainRatio': str(retain_ratio),
        'maxTokens': str(int(max_tokens)),
    }
    if summarization_provider and summarization_model:
        target_kv['summarizationProvider'] = summarization_provider
        target_kv['summarizationModel'] = summarization_model
        remove_keys = set()
    else:
        remove_keys = {'summarizationProvider', 'summarizationModel'}

    out = []
    changed = False
    blocks_updated = 0
    i = 0
    n = len(lines)

    while i < n:
        line = lines[i]
        out.append(line)
        i += 1
        if not _is_compaction_header(line, lines[i:]):
            continue
        entry_indent = len(line) - len(line.lstrip(' '))
        # Walk optional sibling lines until we hit `config:` or the next list item / shallower line.
        found_config = False
        while i < n:
            cur = lines[i]
            cur_stripped = cur.lstrip(' ')
            cur_indent = len(cur) - len(cur_stripped)
            if not cur_stripped.strip() or cur_stripped.startswith('#'):
                out.append(cur)
                i += 1
                continue
            if cur_indent < entry_indent or (cur_indent <= entry_indent and re.match(r'-\s+(?:id|name):', cur_stripped)):
                break
            if cur_stripped.startswith('config:'):
                found_config = True
                eol = '\r\n' if cur.endswith('\r\n') else ('\n' if cur.endswith('\n') else '')
                body = cur[:-len(eol)] if eol else cur
                cfg_indent = cur_indent
                m_flow = re.match(r'^(\s*config:\s*)\{([^}]*)\}(\s*)$', body)
                if m_flow:
                    new_inner = _format_inline_compaction_config(
                        m_flow.group(2),
                        threshold_ratio=threshold_ratio,
                        retain_ratio=retain_ratio,
                        max_tokens=max_tokens,
                        summarization_provider=summarization_provider,
                        summarization_model=summarization_model,
                    )
                    new_line = f'{m_flow.group(1)}{new_inner}{m_flow.group(3)}{eol}'
                    changed |= new_line != cur
                    out.append(new_line)
                    blocks_updated += 1
                    i += 1
                    break
                # Block mapping under `config:`
                out.append(cur)
                i += 1
                block_lines = []
                key_indent = None
                while i < n:
                    bl = lines[i]
                    bl_stripped = bl.lstrip(' ')
                    bl_indent = len(bl) - len(bl_stripped)
                    if not bl_stripped.strip() or bl_stripped.startswith('#'):
                        block_lines.append(bl)
                        i += 1
                        continue
                    if bl_indent <= cfg_indent:
                        break
                    if key_indent is None:
                        key_indent = bl_indent
                    if bl_indent < key_indent:
                        break
                    block_lines.append(bl)
                    i += 1
                # Separate trailing blank/comment lines so newly appended keys sit inside the block.
                trailing = []
                while block_lines and (not block_lines[-1].strip() or block_lines[-1].lstrip(' ').startswith('#')):
                    trailing.append(block_lines.pop())
                trailing.reverse()
                eff_indent = ' ' * (key_indent if key_indent is not None else cfg_indent + 2)
                seen_keys = set()
                new_block = []
                for bl in block_lines:
                    bl_eol = '\r\n' if bl.endswith('\r\n') else ('\n' if bl.endswith('\n') else default_eol)
                    bl_body = bl[:-len(bl_eol)] if bl.endswith(bl_eol) else bl
                    bl_s = bl_body.lstrip(' ')
                    m_kv = re.match(r'^([A-Za-z_][A-Za-z0-9_]*)\s*:.*$', bl_s)
                    if m_kv:
                        k = m_kv.group(1)
                        if k in remove_keys:
                            changed = True
                            continue
                        if k in target_kv:
                            seen_keys.add(k)
                            replacement = f'{bl_body[:len(bl_body) - len(bl_s)]}{k}: {target_kv[k]}{bl_eol}'
                            changed |= replacement != bl
                            new_block.append(replacement)
                            continue
                    new_block.append(bl)
                # Ensure last existing line ends with a newline before appending missing keys.
                if any(k not in seen_keys for k in target_kv):
                    if new_block and not new_block[-1].endswith(('\n', '\r\n')):
                        new_block[-1] = new_block[-1] + default_eol
                    elif not new_block and not out[-1].endswith(('\n', '\r\n')):
                        out[-1] = out[-1] + default_eol
                    for k, v in target_kv.items():
                        if k not in seen_keys:
                            new_block.append(f'{eff_indent}{k}: {v}{default_eol}')
                            changed = True
                out.extend(new_block)
                out.extend(trailing)
                blocks_updated += 1
                break
            out.append(cur)
            i += 1
        if not found_config:
            # No explicit config mapping; append one using sibling indent.
            if out and not out[-1].endswith(('\n', '\r\n')):
                out[-1] = out[-1] + default_eol
            cfg_pad = ' ' * entry_indent
            kv_pad = ' ' * (entry_indent + 2)
            out.append(f'{cfg_pad}config:{default_eol}')
            for k, v in target_kv.items():
                out.append(f'{kv_pad}{k}: {v}{default_eol}')
            changed = True
            blocks_updated += 1
    return ''.join(out), changed, blocks_updated


def _inspect_compaction_patch_files():
    details = []
    for path in _compaction_patch_paths():
        exists = path.is_file()
        writable = os.access(path, os.W_OK) if exists else False
        blocks = 0
        if exists:
            try:
                text = path.read_text(encoding='utf-8')
                tlines = text.splitlines()
                blocks = sum(1 for idx, ln in enumerate(tlines) if _is_compaction_header(ln, tlines[idx + 1:]))
            except OSError:
                writable = False
        details.append({
            'path': str(path),
            'name': path.name,
            'exists': exists,
            'writable': writable,
            'blocks': blocks,
            'changed': False,
            'error': '' if exists else '文件不存在',
        })
    return details


def _atomic_write_preserve_mode(path: Path, content: str):
    import tempfile
    meta = path.stat()
    fd, tmp_name = tempfile.mkstemp(prefix=f'.{path.name}.oak-', dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='') as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp_path, meta.st_mode & 0o777)
        if hasattr(os, 'chown'):
            try:
                os.chown(tmp_path, meta.st_uid, meta.st_gid)
            except PermissionError:
                # Non-root group-writable sync keeps the current owner when chown is disallowed.
                pass
        os.replace(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _sync_compaction_patch_files(threshold_ratio, retain_ratio, *, max_tokens=4096,
                                 summarization_provider='', summarization_model=''):
    paths = _compaction_patch_paths()
    if not paths:
        return False, 0, [], []
    synced = 0
    errors = []
    details = []
    for path in paths:
        entry = {
            'path': str(path),
            'name': path.name,
            'exists': path.is_file(),
            'writable': False,
            'blocks': 0,
            'changed': False,
            'error': '',
        }
        try:
            if not path.is_file():
                entry['error'] = '文件不存在'
                details.append(entry)
                continue
            text = path.read_text(encoding='utf-8')
            entry['writable'] = os.access(path, os.W_OK)
        except OSError as exc:
            msg = f'{path.name}: {exc.strerror or exc}'
            errors.append(msg)
            entry['error'] = exc.strerror or str(exc)
            details.append(entry)
            continue
        new_text, changed, blocks = update_compaction_yaml(
            text,
            threshold_ratio=threshold_ratio,
            retain_ratio=retain_ratio,
            max_tokens=max_tokens,
            summarization_provider=summarization_provider,
            summarization_model=summarization_model,
        )
        entry['blocks'] = blocks
        if changed:
            try:
                _atomic_write_preserve_mode(path, new_text)
                synced += 1
                entry['changed'] = True
            except OSError as exc:
                msg = f'{path.name}: {exc.strerror or exc}'
                errors.append(msg)
                entry['error'] = exc.strerror or str(exc)
        details.append(entry)
    return synced > 0, synced, errors, details


def get_compaction_policy(store):
    cfg = store.get_config()
    details = _inspect_compaction_patch_files()
    return {
        'compaction_threshold_ratio': float(cfg.get('compaction_threshold_ratio', 0.45)),
        'compaction_retain_ratio': float(cfg.get('compaction_retain_ratio', 0.08)),
        'compaction_max_tokens': int(cfg.get('compaction_max_tokens', 4096)),
        'compaction_summarization_provider': str(cfg.get('compaction_summarization_provider', '') or ''),
        'compaction_summarization_model': str(cfg.get('compaction_summarization_model', '') or ''),
        'compaction_sync_archive': bool(cfg.get('compaction_sync_archive', True)),
        'patch_files_configured': bool(details),
        'patch_files': details,
        'description': (
            '面向 DSH 的统一压缩与归档设置：同时同步所有绑定的 DSH 预设（QQ、贴吧 Web/headless 等）中的 '
            'compaction-basic 触发线、原文保留比例、摘要上限与摘要模型路由。'
            '摘要模型留空表示跟随各会话当前主对话模型；修改 YAML 后需重启对应 DSH 服务生效。'
        ),
    }


def save_compaction_policy(store, updates):
    allowed = {}
    for key in (
        'compaction_threshold_ratio',
        'compaction_retain_ratio',
        'compaction_max_tokens',
        'compaction_summarization_provider',
        'compaction_summarization_model',
        'compaction_sync_archive',
    ):
        if key in updates:
            allowed[key] = updates[key]
    if not allowed:
        raise ValueError('empty compaction update')
    saved = store.update_config(allowed)
    threshold = float(saved.get('compaction_threshold_ratio', 0.45))
    retain = float(saved.get('compaction_retain_ratio', 0.08))
    max_tokens = int(saved.get('compaction_max_tokens', 4096))
    sum_provider = str(saved.get('compaction_summarization_provider', '') or '')
    sum_model = str(saved.get('compaction_summarization_model', '') or '')
    synced, synced_count, sync_errors, details = _sync_compaction_patch_files(
        threshold,
        retain,
        max_tokens=max_tokens,
        summarization_provider=sum_provider,
        summarization_model=sum_model,
    )
    return {
        **get_compaction_policy(store),
        'patch_synced': synced,
        'patch_files_updated': synced_count,
        'patch_errors': sync_errors,
        'patch_details': details,
        'restart_required': synced,
        'restart_services': ['oak-dsh', 'oak-tieba'] if synced else [],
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
