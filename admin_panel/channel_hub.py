"""Universal OAK multi-channel memory, preset metadata, and adapter hub."""
import json
import os
from pathlib import Path
import socket
import yaml

from fastapi import HTTPException


OPERATIONS = {
    'overview', 'persona', 'save-persona', 'extract', 'stats',
    'chats', 'read', 'forget', 'compress', 'save-settings', 'get-model', 'save-model',
}
MAX_FRAME = 1024 * 1024
_PRESETS_DIR = Path(__file__).resolve().parents[1] / 'dsh-bundle' / 'open-agent-kit' / 'presets'
MCP_TARGET_LABELS = {
    'private': '私有通用 MCP (:8071 · 个人+文档)',
    'public': '公开只读 MCP (:8072 · 禁私密记忆)',
    'philosophy': '哲学专库 MCP (:8073 · philosophy_chunks_v1)',
}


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
                        'orthodox-marxist': 'DSH Web / 学术渠道（严谨马克思主义哲学论证）',
                        'tieba-readonly': '贴吧公开帖（只读公开库 + 草稿审批出站）',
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


def load_preset_catalog(store=None):
    presets = [{**row, 'readonly': True} for row in load_builtin_presets()]
    if store is not None:
        presets.extend({**row, 'config_key': row['id'], 'readonly': False}
                       for row in store.list_custom_presets())
    for row in presets:
        row['mcp_target_label'] = MCP_TARGET_LABELS[row['mcp_target']]
    return presets


def prompt_architecture():
    return [
        {
            'id': 'dsh-presets',
            'channels': ['Web', 'SDK', 'Feishu', 'Tieba'],
            'sources': ['@deepseek-ai/dsh-persona', 'OAK MCP runtime_switches.custom_persona_prompt'],
            'summary': 'DSH 通过 @deepseek-ai/dsh-persona 载入基础提示词。受信的私有 MCP 会话可从 runtime_switches 获取管理员配置的 custom_persona_prompt。贴吧只读入口继续使用公开预设和公开 MCP。',
        },
        {
            'id': 'independent-channel-service',
            'channels': ['Independent Channel Service'],
            'sources': ['persona.md', 'mode rules', 'memory injection', 'local Unix socket'],
            'summary': '独立通道服务（oak-qq / ChannelMemoryEngine）负责管理 persona.md、模式规则和记忆注入。通道适配器经本地 Unix 套接字接收上下文，第三方 QQ 插件只负责消息适配。',
        },
    ]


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
            {'name': '私有记忆 + 哲学专库', 'url': 'http://127.0.0.1:8073/mcp', 'headers': 'Authorization: Bearer <OAK_PHILOSOPHY_MCP_TOKEN>\nX-User-Id: <trusted_principal_id>', 'tools': 'smart_rag_query / memory_recall / memory_remember'},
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


def channel_console_call(operation, arguments):
    if operation not in OPERATIONS:
        raise HTTPException(404, '未知通道管理操作')
    if operation == 'forget' and (arguments.get('confirm') is not True or not arguments.get('chatId')):
        raise HTTPException(422, '清除历史需要确认目标聊天')
    request = json.dumps({'id': 1, 'method': 'console', 'data': {'operation': operation, 'arguments': arguments}},
                         ensure_ascii=False).encode('utf-8') + b'\n'
    if len(request) > MAX_FRAME:
        raise HTTPException(413, '请求过大')
    socket_path = os.environ.get('OAK_CHANNEL_ADMIN_SOCKET') or os.environ.get('OAK_QQ_ADMIN_SOCKET', '/run/oak-qq/admin.sock')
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
