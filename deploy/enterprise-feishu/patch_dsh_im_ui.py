#!/usr/bin/env python3
"""Patch the Feishu UI in the enterprise profile's dsh-im 5.12.0 bundle.

Pass the installed @xmanrui/dsh-im/lib/index.js as the positional argument.
The patch is checked with Node before the installed file is replaced.
"""

import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import NamedTemporaryFile


_MARKER = '/* OAK Feishu card UI v1 */'
# These delimiters are from the bundle pinned in setup_feishu_vm2.sh. Keep the
# patch inside the Feishu card renderers and bridge in this multi-channel bundle.
_CARD_START = 'function II(n){return{tag:"plain_text",content:String(n)}}'
_CARD_END = 'import{mkdir as zZe,readFile as WZe,rename as VZe,writeFile as ZZe}'
_BRIDGE_START = 'var RT=class{#e;#t;#A;#r;#a;#l;#n;#g;'
_BRIDGE_END = 'import{spawn as AXe}from"node:child_process"'
_CONTEXT_NOTICE = re.compile(r'已注入会话上下文|\\u5DF2\\u6CE8\\u5165\\u4F1A\\u8BDD\\u4E0A\\u4E0B\\u6587', re.IGNORECASE)
_DECORATIONS = '⚙📋🛠💭🤖🧠📂💬📊📖🆕⏹📐🧹🗄➕✏🔧📎⏳🔄✅❌🔐👁🔍🗂🔙▶◀➖❓📦🎮💡🧪⚠👤▸'


def _spelling(char):
    point = ord(char)
    if point <= 0xffff:
        return rf'\u{point:04X}'
    return rf'\u{{{point:X}}}'


_ESCAPED_ICONS = '|'.join(re.escape(_spelling(char)) for char in _DECORATIONS)
_ICON = rf'(?:[{_DECORATIONS}]|{_ESCAPED_ICONS})(?:\ufe0f|\\uFE0F)?'
_LABEL_OR_ICON = re.compile(
    rf'\bw\((?P<key>"(?:[^"\\]|\\.)*?{_ICON}(?:[^"\\]|\\.)*")|{_ICON}[ \t]*', re.IGNORECASE,
)
_CLEAN_LABEL = rf'''function oakFeishuCardLabel(key, ...args){{
  const label = w(key, ...args).replace(/[ \t]*[{_DECORATIONS}]\uFE0F?[ \t]*/gu, " ").trim();
  if (key === "\u2699\uFE0F \u4EFB\u52A1\u8FC7\u7A0B") {{
    if (label === "任务过程") return "执行概览";
    if (label === "Task progress") return "Execution overview";
  }}
  return label;
}}
'''


def _replace_one(source, old, new, label):
    if source.count(old) != 1:
        raise ValueError(f'Unsupported dsh-im bundle: expected one {label}')
    return source.replace(old, new, 1)


def _patch_section(source, start, end, patch):
    if source.count(start) != 1 or source.count(end) != 1:
        raise ValueError('Unsupported dsh-im bundle: Feishu module markers changed')
    left = source.index(start)
    right = source.index(end, left)
    return source[:left] + patch(source[left:right]) + source[right:]


def _clean_labels(source):
    # Keep the original i18n keys so other channels and translations still work.
    def clean(match):
        key = match['key']
        return 'oakFeishuCardLabel(' + key if key is not None else ''

    return _LABEL_OR_ICON.sub(clean, source)


def _patch_cards(cards):
    old = 't!=="sealed"&&i.push({tag:"markdown",content:`_${f1(t)}_`})'
    new = ('t!=="sealed"&&(t!=="completed"||A.length>0||i[0]?.content===" ")'
           '&&i.push({tag:"markdown",content:a?`_${f1(t)}_`:f1(t)})')
    cards = _replace_one(cards, old, new, 'streaming status footer')
    cards = _replace_one(cards, r'\u4EFB\u52A1\u8FC7\u7A0B")),template:"blue"',
                         r'\u4EFB\u52A1\u8FC7\u7A0B")),template:"grey"', 'streaming header')
    # These menu columns hold only decorative icons. The adjacent controls
    # and their callbacks stay in the same order once the columns are gone.
    cards = re.sub(rf'\bH\("{_ICON}"\),', '', cards, flags=re.IGNORECASE)
    return _CLEAN_LABEL + _clean_labels(cards)


def _patch_bridge(bridge):
    notice = re.compile(
        r'!\w+&&\(\w+\|\|\w+\)&&\(\w+\?await this\.\#\w+\([^;]{0,1100}?\}\)\);',
    )
    candidates = [m for m in notice.finditer(bridge) if len(_CONTEXT_NOTICE.findall(m[0])) == 3]
    if len(candidates) != 1:
        raise ValueError('Unsupported dsh-im bundle: context notification block changed')
    match = candidates[0]
    bridge = bridge[:match.start()] + bridge[match.end():]
    tool_marker = r'`\u2705 ${hm(t.name)'
    if bridge.count(tool_marker) != 2:
        raise ValueError('Unsupported dsh-im bundle: tool summary anchors changed')
    bridge = bridge.replace(tool_marker, r'`\u2022 ${hm(t.name)')
    return _clean_labels(bridge)


def patch_bundle(source):
    if source.startswith(_MARKER):
        return source
    source = _patch_section(source, _CARD_START, _CARD_END, _patch_cards)
    source = _patch_section(source, _BRIDGE_START, _BRIDGE_END, _patch_bridge)
    return _MARKER + '\n' + source


def _check_node(path, node):
    try:
        subprocess.run([node, '--check', str(path)], check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as error:
        raise ValueError(error.stderr.strip() or 'Node rejected the patched bundle') from error


def patch_file(path, node='node'):
    path = Path(path).resolve(strict=True)
    original = path.read_bytes()
    source = original.decode('utf-8')
    patched = patch_bundle(source)
    if patched == source:
        _check_node(path, node)
        return False

    backup = path.with_suffix(path.suffix + '.bak-orig')
    with NamedTemporaryFile(dir=path.parent, prefix='.oak-feishu-ui-', suffix='.mjs', delete=False) as output:
        candidate = Path(output.name)
    try:
        candidate.write_bytes(patched.encode('utf-8'))
        _check_node(candidate, node)
        shutil.copymode(path, candidate)
        try:
            with backup.open('xb') as saved:
                saved.write(original)
        except FileExistsError:
            pass
        if path.read_bytes() != original:
            raise ValueError('The installed bundle changed during the syntax check')
        os.replace(candidate, path)
    finally:
        candidate.unlink(missing_ok=True)
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('index_js', type=Path, help='Path to @xmanrui/dsh-im/lib/index.js')
    parser.add_argument('--node', default='node', help='Node executable used for the syntax check')
    args = parser.parse_args()
    try:
        node = shutil.which(args.node)
        if node is None:
            raise ValueError(f'Node executable unavailable: {args.node}')
        changed = patch_file(args.index_js, node)
    except (OSError, ValueError) as error:
        parser.exit(1, f'{error}\n')
    print('Patched Feishu card UI' if changed else 'Feishu card UI already patched')


if __name__ == '__main__':
    main()
