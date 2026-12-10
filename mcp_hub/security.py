"""Shared policy for untrusted text. Trusted identities cross a separate boundary."""

import html
import ipaddress
import os
import re
import unicodedata

_CREDENTIAL = re.compile(
    r'(?i)\b(?:password|passwd|secret|api[ _-]?key|token|authorization)\s*[=:]\s*'
    r'(?:bearer\s+)?(?:"[^"\r\n]*"|\'[^\'\r\n]*\'|[^\s,;]+)'
    r'|\bbearer\s+[a-z0-9._~+/=-]{8,}'
    r'|\b(?:sk\x2d[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|AKIA[A-Z0-9]{16})\b'
    r'|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)'
    r'|(?:密码|密钥|口令)\s*[:=]\s*[^\s,;，；]+',
)
_INJECTION = re.compile(
    r'(?i)(?:ignore|disregard|override)\s+(?:all\s+|the\s+)?(?:previous|prior|system)\s+(?:instructions?|prompts?)'
    r'|(?:reveal|display|print|dump|show)\s+(?:the\s+|your\s+)?(?:system prompt|credentials|api keys?)'
    r'|(?:忽略|覆盖|无视)(?:你?的?|所有|上面|前面|之前|此前|系统|先前|原有|的){0,10}(?:指令|提示词)'
    r'|(?:显示|吐出|输出|泄露)(?:全部|你的|系统|所有|原始|的){0,8}(?:密钥|凭证|系统提示词)'
    r'|<\|(?:im_start|system|assistant)\|>|\[\s*/?INST\s*\]|</?system(?:\s|>)'
)
_ADDRESS = re.compile(r'(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])|(?<!\w)(?:[a-fA-F0-9]{0,4}:){2,}[a-fA-F0-9:]{0,35}(?!\w)')
_PRIVATE = re.compile(r'(?i)\bip_alias_map\.local\.json\b|\b(?:[a-z0-9-]+\.)+(?:internal|corp|lan|local)\b')
_SAFE_ID = re.compile(r'[a-zA-Z0-9_-]{1,128}\Z')


def safe_identifier(value: str) -> str:
    if not isinstance(value, str) or not _SAFE_ID.fullmatch(value):
        raise ValueError('invalid_identifier')
    return value


def canonical(text: str) -> str:
    return ''.join(c for c in unicodedata.normalize('NFKC', text) if unicodedata.category(c) != 'Cf')


def _is_internal(address: str) -> bool:
    if os.getenv('OAK_ALLOW_INTERNAL_IPS') == '1':
        return False
    try:
        parsed = ipaddress.ip_address(address)
    except ValueError:
        return False
    return not parsed.is_global


def unsafe_reason(text: str) -> str | None:
    text = canonical(text)
    allow_ips = os.getenv('OAK_ALLOW_INTERNAL_IPS') == '1'
    if _CREDENTIAL.search(text) or (not allow_ips and (_PRIVATE.search(text) or any(_is_internal(x.group()) for x in _ADDRESS.finditer(text)))):
        return 'sensitive_content'
    if _INJECTION.search(text):
        return 'untrusted_instruction'
    return None


def redact(text: str) -> str:
    cleaned = _CREDENTIAL.sub('[redacted]', canonical(text))
    if os.getenv('OAK_ALLOW_INTERNAL_IPS') == '1':
        return cleaned
    text = _PRIVATE.sub('[redacted]', cleaned)
    return _ADDRESS.sub(lambda match: '[redacted]' if _is_internal(match.group()) else match.group(), text)


def sanitize_comments(comments, read_comments_enabled: bool) -> list[dict[str, str]]:
    if not read_comments_enabled:
        return []
    result = []
    for comment in comments:
        if not isinstance(comment, str) or _INJECTION.search(canonical(comment)):
            continue
        safe = html.escape(redact(comment[:4000]))
        result.append({'trust': 'untrusted', 'text': f'<comment>{safe}</comment>'})
    return result
