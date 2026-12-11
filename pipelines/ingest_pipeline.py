"""Incrementally index enterprise documents, PDFs, Office files, and code repositories."""
import argparse
from bisect import bisect_left, bisect_right
from contextlib import closing, nullcontext
from functools import lru_cache
import hashlib
from html.parser import HTMLParser
from io import BytesIO
import json
import os
from pathlib import Path
import posixpath
import re
import sqlite3
import unicodedata
from uuid import uuid4
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

from mcp_hub.milvus_backend import BGE_MODEL
from mcp_hub.security import canonical

MAX_TOKENS = 400
CHUNKING_REVISION = 4
_PACK_TARGET_TOKENS = 360
_PARENT_TARGET_CHARS = 1800
_PARENT_MAX_CHARS = 2400
DEFAULT_EXTENSIONS = frozenset({'.md'})
CODE_FENCE_BY_SUFFIX = {
    '.py': 'python', '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.ts': 'typescript', '.tsx': 'tsx', '.jsx': 'jsx', '.sh': 'bash', '.bash': 'bash',
    '.yml': 'yaml', '.yaml': 'yaml', '.json': 'json', '.toml': 'toml', '.sql': 'sql',
    '.conf': 'ini', '.ini': 'ini', '.env': 'dotenv', '.service': 'ini',
}
DOC_TEXT_EXTENSIONS = frozenset({'.md', '.markdown', '.txt', '.docx', '.pdf', '.xlsx', '.html', '.htm'})
ENTERPRISE_EXTENSIONS = DOC_TEXT_EXTENSIONS | frozenset(CODE_FENCE_BY_SUFFIX)
HEADER = re.compile(r'^ {0,3}(#{1,6})\s+(.*\S)\s*$')
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
TABLE_DIVIDER = re.compile(r'^(?=.*\|)\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$')
_TABLE_PIPE = re.compile(r'(?<!\\)(?:\\\\)*\|')
_SENTENCE_END = re.compile(r'''(?:[。！？；!?;]+|\.(?!\S))[”’」』）\]"']*\s*|\n+''')


@lru_cache(maxsize=1)
def bge_token_counter():
    tok_file = os.getenv('OAK_BGE_TOKENIZER_FILE') or str(Path(os.getenv('OAK_DATA_DIR', 'data')) / 'bge-tokenizer.json')
    if Path(tok_file).is_file():
        try:
            from tokenizers import Tokenizer
            tok = Tokenizer.from_file(tok_file)
            return lambda text: len(tok.encode(text, add_special_tokens=True).ids)
        except (ImportError, OSError, ValueError, RuntimeError):
            pass
    try:
        from transformers import AutoTokenizer
        tokenizer = AutoTokenizer.from_pretrained(BGE_MODEL, local_files_only=True, trust_remote_code=False)
    except (ImportError, OSError, ValueError, RuntimeError):
        # Three extra positions cover framing. UTF-8 byte count bounds BGE subwords conservatively.
        return lambda text: len(text.encode('utf-8')) + 3
    return lambda text: len(tokenizer.encode(text, add_special_tokens=True, truncation=False, verbose=False))


def _markdown_blocks(markdown):
    lines = markdown.splitlines()
    stack = []
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        if not line.strip():
            continue
        if (header := HEADER.fullmatch(line)):
            level = len(header[1])
            stack = [(depth, title) for depth, title in stack if depth < level]
            title_text = header[2]
            if len(title_text) > 120:
                title_text = title_text[:117] + '...'
            stack.append((level, f'{header[1]} {title_text}'))
            continue
        prefix = '\n'.join(title for _, title in stack)
        block = [line]
        kind, closer = 'prose', ''
        if (fence := FENCE.match(line)):
            kind = 'code'
            end = re.compile(r'^ {0,3}' + re.escape(fence[1][0]) + '{' + str(len(fence[1])) + r',}\s*$')
            while i < len(lines):
                block.append(lines[i])
                i += 1
                if end.fullmatch(block[-1]):
                    closer = block.pop()
                    break
            closer = closer or fence[1]
        elif '|' in line and i < len(lines) and TABLE_DIVIDER.fullmatch(lines[i]):
            kind = 'table'
            block.append(lines[i])
            i += 1
            while i < len(lines) and '|' in lines[i] and not (HEADER.fullmatch(lines[i]) or FENCE.match(lines[i])):
                block.append(lines[i])
                i += 1
        else:
            while i < len(lines) and lines[i].strip() and not HEADER.fullmatch(lines[i]) and not FENCE.match(lines[i]):
                if '|' in lines[i] and i + 1 < len(lines) and TABLE_DIVIDER.fullmatch(lines[i + 1]):
                    break
                block.append(lines[i])
                i += 1
        yield prefix, kind, block, closer
    if stack and HEADER.fullmatch(next((item for item in reversed(lines) if item.strip()), '')):
        yield '\n'.join(title for _, title in stack), 'prose', [], ''


def _split_text(text, render, fits, *, allow_character_split):
    while not fits(render(text)):
        low, high, fit = 1, len(text) - 1, 0
        while low <= high:
            mid = (low + high) // 2
            if fits(render(text[:mid])):
                fit = mid
                low = mid + 1
            else:
                high = mid - 1
        if fit == 0:
            raise ValueError('Markdown framing leaves no token budget for content')
        edge = max(text.rfind(separator, 0, fit) for separator in (' ', '\n', '\t'))
        if edge >= (fit // 2 if allow_character_split else 0) and fits(render(text[:edge + 1])):
            fit = edge + 1
        elif not allow_character_split and text[fit] not in ' \n\t':
            raise ValueError('Markdown line exceeds the token gate at an indivisible word')
        yield text[:fit]
        text = text[fit:]
    yield text


def _last_fitting(low, high, fits):
    while low < high:
        middle = (low + high + 1) // 2
        if fits(middle):
            low = middle
        else:
            high = middle - 1
    return low


def overlapping_prose_spans(text, token_counter, *, render=None,
                            max_tokens=MAX_TOKENS, overlap_tokens=75, max_chars=None):
    """Yield source spans. Prefer whole sentences for both cuts and overlap."""
    if not 0 < overlap_tokens < max_tokens:
        raise ValueError('overlap_tokens must be positive and below max_tokens')
    boundaries = [0, *(match.end() for match in _SENTENCE_END.finditer(text))]
    maximum = len(text)
    start = previous_end = 0
    special_tokens = token_counter('')
    while start < maximum:
        while start < maximum and text[start].isspace():
            start += 1
        if start == maximum:
            return
        limit = min(maximum, start + max_chars) if max_chars is not None else maximum

        def fits(end):
            body = text[start:end].strip()
            return token_counter(render(body) if render else body) <= max_tokens

        # Bound the search without re-encoding the entire remainder at each cut.
        probe = min(limit, start + 64)
        while probe < limit and fits(probe):
            probe = min(limit, start + 2 * (probe - start))
        end = _last_fitting(start, probe, fits)
        if end <= previous_end:
            if start < previous_end:
                start = previous_end
                continue
            raise ValueError('Markdown framing leaves no token budget for content')
        if end < maximum:
            natural = boundaries[bisect_right(boundaries, end) - 1]
            floor = max(previous_end + 1, start + (end - start) // 2)
            if natural >= floor and fits(natural):
                end = natural
            else:
                space = max(text.rfind(separator, floor, end) for separator in (' ', '\t', '\n'))
                if space >= floor and fits(space + 1):
                    end = space + 1
        yield start, end
        if end == maximum:
            return

        def suffix_tokens(offset):
            return token_counter(text[offset:end].strip()) - special_tokens

        # Keep room to advance even when the rendered header occupies most of the budget.
        budget = min(overlap_tokens, suffix_tokens(start) // 2)
        tolerance = overlap_tokens // 5
        overlap_start = end
        if budget > 0:
            first = bisect_right(boundaries, start)
            last = bisect_left(boundaries, end)
            for index in range(last - 1, first - 1, -1):
                edge = boundaries[index]
                amount = suffix_tokens(edge)
                if amount > budget + tolerance:
                    break
                if amount >= max(1, budget - tolerance):
                    overlap_start = edge
                    break
            if overlap_start == end:
                length = _last_fitting(0, end - start - 1, lambda size: suffix_tokens(end - size) <= budget)
                overlap_start = end - length
                # If possible, begin at a word boundary after a hard sentence cut.
                word = text.find(' ', overlap_start, end)
                if word >= 0 and suffix_tokens(word + 1) >= max(1, budget - tolerance):
                    overlap_start = word + 1
        start, previous_end = overlap_start, end


def _structured_chunks(lines, render, render_line, fits, *, split_long_lines):
    pending = []
    for line in lines:
        if pending and not fits(render([*pending, line])):
            yield render(pending)
            pending.clear()
        if fits(render([line])):
            pending.append(line)
        else:
            for part in _split_text(line, render_line, fits, allow_character_split=split_long_lines):
                yield render_line(part)
    if pending:
        yield render(pending)


def _table_cells(line):
    line = line.strip()
    pipes = [match.end() - 1 for match in _TABLE_PIPE.finditer(line)]
    edges = [-1, *pipes, len(line)]
    if pipes and pipes[0] == 0:
        edges.pop(0)
    if pipes and pipes[-1] == len(line) - 1:
        edges.pop()
    return [line[left + 1:right].strip() for left, right in zip(edges, edges[1:])]


def _table_row(cells):
    return '| ' + ' | '.join(cells) + ' |'


def _table_chunks(lines, decorate, count, max_tokens, *, split_long_lines):
    header, divider = lines[:2]
    rows = lines[2:]

    def fits(text):
        return count(text) <= max_tokens

    def render(body):
        return decorate('\n'.join([header, divider, *body]))

    cells = _table_cells(header)
    columns = len(cells)

    def render_cell(index, text):
        return render([_table_row([''] * index + [text] + [''] * (columns - index - 1))])

    if split_long_lines and not (fits(render([])) and (not rows or fits(render_cell(0, '中')))):
        def compact(size):
            return _table_row([cell if len(cell) <= size else cell[:size].rstrip('\\') + '…' for cell in cells])

        # Reserve room for row content when truncating a header with long cells.
        header = compact(0)
        if not (fits(render([])) and (not rows or fits(render_cell(0, '中')))):
            # A very wide table can exceed the budget with only delimiters. Keep
            # its values searchable without requiring that impossible framing.
            yield from _split_text('\n'.join([lines[0], *rows]), decorate, fits, allow_character_split=True)
            return

        header_budget = max(count(render([])), max_tokens // 2) if rows else max_tokens

        def header_fits(size):
            nonlocal header
            header = compact(size)
            return count(render([])) <= header_budget and (not rows or fits(render_cell(0, '中')))

        header = compact(_last_fitting(0, max(map(len, cells), default=0), header_fits))

    if not rows:
        if not fits(render([])):
            raise ValueError('Markdown heading, code fence or table header exceeds the token gate')
        yield render([])
        return

    pending = []
    for row in rows:
        if pending and not fits(render([*pending, row])):
            yield render(pending)
            pending.clear()
        if fits(render([row])):
            pending.append(row)
        else:
            row_cells = _table_cells(row)
            if len(row_cells) != columns:
                yield from _split_text(row, decorate, fits, allow_character_split=split_long_lines)
                continue
            longest = max(range(columns), key=lambda index: count(row_cells[index]))

            def render_with_other_cells(part):
                return render([_table_row([*row_cells[:longest], _escape_cell(part), *row_cells[longest + 1:]])])

            if split_long_lines and fits(render_with_other_cells('中')):
                text = re.sub(r'\\([\\|])', r'\1', row_cells[longest])
                yield from (render_with_other_cells(part) for part in _split_text(
                    text, render_with_other_cells, fits, allow_character_split=True,
                ))
                continue
            for index, cell in enumerate(row_cells):
                if not cell:
                    continue
                text = re.sub(r'\\([\\|])', r'\1', cell)

                def render_part(part):
                    return render_cell(index, _escape_cell(part))

                yield from (render_part(part) for part in _split_text(
                    text, render_part, fits, allow_character_split=split_long_lines,
                ))
    if pending:
        yield render(pending)


def chunk_markdown(markdown, token_counter=None, *, max_tokens=MAX_TOKENS, split_long_lines=False,
                   overlap_tokens=0, pack_adjacent=False):
    count = token_counter or bge_token_counter()
    if type(max_tokens) is not int or not 1 <= max_tokens <= MAX_TOKENS:
        raise ValueError('max_tokens must be between 1 and 400')
    if type(overlap_tokens) is not int or not 0 <= overlap_tokens < max_tokens:
        raise ValueError('overlap_tokens must be nonnegative and below max_tokens')

    def fits(text):
        return count(text) <= max_tokens

    pack_budget = min(max_tokens, _PACK_TARGET_TOKENS) if pack_adjacent else 0
    chunks = []
    pending_prefix = None
    pending_bodies = []

    def flush_pending():
        nonlocal pending_prefix, pending_bodies
        if pending_bodies:
            joined = '\n\n'.join(([pending_prefix] if pending_prefix else []) + pending_bodies)
            chunks.append(joined)
            pending_prefix = None
            pending_bodies = []

    for prefix, kind, lines, closer in _markdown_blocks(markdown):
        def decorate(body):
            return '\n\n'.join(part for part in (prefix, body) if part)

        body = '\n'.join([*lines, closer] if closer else lines)
        if fits(decorate(body)):
            if pack_adjacent and kind == 'prose' and body:
                if pending_bodies and pending_prefix == prefix:
                    candidate = '\n\n'.join(([prefix] if prefix else []) + [*pending_bodies, body])
                    if count(candidate) <= pack_budget:
                        pending_bodies.append(body)
                        continue
                flush_pending()
                pending_prefix = prefix
                pending_bodies = [body]
            else:
                flush_pending()
                chunks.append(decorate(body))
        elif kind == 'code' and len(lines) > 1:
            flush_pending()
            def render_code(rows):
                return decorate('\n'.join([lines[0], *rows, closer]))

            chunks.extend(_structured_chunks(lines[1:], render_code, lambda row: render_code([row]), fits,
                                             split_long_lines=split_long_lines))
        elif kind == 'table':
            flush_pending()
            chunks.extend(_table_chunks(lines, decorate, count, max_tokens, split_long_lines=split_long_lines))
        elif kind == 'prose' and body:
            flush_pending()
            if overlap_tokens:
                spans = overlapping_prose_spans(body, count, render=decorate, max_tokens=max_tokens,
                                                 overlap_tokens=overlap_tokens)
                chunks.extend(decorate(body[start:end].strip()) for start, end in spans)
            else:
                chunks.extend(decorate(part) for part in _split_text(body, decorate, fits, allow_character_split=True))
        else:
            raise ValueError('Markdown heading, code fence or table header exceeds the token gate')
    flush_pending()
    return chunks


def decode_text_bytes(data: bytes) -> str:
    try:
        return data.decode('utf-8-sig')
    except UnicodeDecodeError:
        return data.decode('gb18030', errors='replace')


def _local(element):
    return element.tag.rsplit('}', 1)[-1]


def _escape_cell(text):
    return text.replace('\\', '\\\\').replace('|', r'\|')


def _markdown_table(rows):
    if not rows:
        return ''
    width = max(map(len, rows))
    if not width:
        return ''
    rendered = []
    for row in rows:
        cells = [_escape_cell(' '.join(str(value).split())) if value is not None else '' for value in row]
        rendered.append(_table_row(cells + [''] * (width - len(row))))
    rendered.insert(1, _table_row(['---'] * width))
    return '\n'.join(rendered)


def _word_paragraph(para):
    return ''.join(
        (node.text or '') if _local(node) == 't' else ' '
        for node in para.iter() if _local(node) in {'t', 'tab', 'br', 'cr'}
    ).strip()


def _extract_docx_markdown(data: bytes, title: str) -> str:
    with ZipFile(BytesIO(data)) as archive:
        root = ET.fromstring(archive.read('word/document.xml'))
    body = root.find('{*}body')
    if body is None:
        raise ValueError('Word document has no body')
    blocks = [f'# {title}']
    for child in body:
        if _local(child) == 'p':
            text = _word_paragraph(child)
            if not text:
                continue
            style = child.find('{*}pPr/{*}pStyle')
            value = next((value for name, value in style.attrib.items()
                          if name.rsplit('}', 1)[-1] == 'val'), '') if style is not None else ''
            if match := re.fullmatch(r'Heading([1-6])', value):
                text = f'{"#" * int(match[1])} {text}'
            blocks.append(text)
        elif _local(child) == 'tbl':
            rows = [
                [' / '.join(filter(None, map(_word_paragraph, cell.findall('{*}p'))))
                 for cell in row.findall('{*}tc')]
                for row in child.findall('{*}tr')
            ]
            if len(rows) == 1 and len(rows[0]) == 1 and len(rows[0][0]) > 120:
                # Word documents often put shell/code blocks inside a 1x1 box table.
                fence = '~~~~' if '```' in rows[0][0] else '```'
                blocks.append(f'{fence}text\n{rows[0][0]}\n{fence}')
            elif table := _markdown_table([row for row in rows if row]):
                blocks.append(table)
    return '\n\n'.join(blocks) + '\n'


def _sheet_string(element):
    return ''.join(node.text or '' for path in ('{*}t', '{*}r/{*}t') for node in element.findall(path))


def _xlsx_sheets(data):
    with ZipFile(BytesIO(data)) as archive:
        workbook = ET.fromstring(archive.read('xl/workbook.xml'))
        relationships = ET.fromstring(archive.read('xl/_rels/workbook.xml.rels'))
        targets = {rel.attrib['Id']: rel.attrib['Target'] for rel in relationships
                   if rel.get('TargetMode') != 'External'}
        shared = []
        if 'xl/sharedStrings.xml' in archive.namelist():
            strings = ET.fromstring(archive.read('xl/sharedStrings.xml'))
            shared = [_sheet_string(item) for item in strings.findall('{*}si')]
        for sheet in workbook.findall('{*}sheets/{*}sheet'):
            relation = next((value for key, value in sheet.attrib.items() if key.endswith('}id')), None)
            target = targets.get(relation)
            if target is None:
                raise ValueError('XLSX sheet relationship is missing')
            path = posixpath.normpath(posixpath.join('xl', target))
            root = ET.fromstring(archive.read(path.lstrip('/')))
            if _local(root) != 'worksheet':
                continue
            rows = []
            for row in root.findall('{*}sheetData/{*}row'):
                values = []
                for cell in row.findall('{*}c'):
                    column = len(values) + 1
                    if match := re.match(r'^[A-Z]{1,3}(?=\d+$)', cell.get('r', '')):
                        column = 0
                        for letter in match[0]:
                            column = column * 26 + ord(letter) - ord('A') + 1
                    value = cell.findtext('{*}v', '')
                    kind = cell.get('t')
                    if kind == 'inlineStr':
                        inline = cell.find('{*}is')
                        value = _sheet_string(inline) if inline is not None else ''
                    elif kind == 's' and value:
                        index = int(value)
                        if not 0 <= index < len(shared):
                            raise ValueError('Invalid XLSX shared string index')
                        value = shared[index]
                    elif kind == 'b' and value:
                        value = 'TRUE' if value == '1' else 'FALSE'
                    if not value.strip():
                        continue
                    values.extend([''] * (column - len(values)))
                    values[column - 1] = value
                rows.append(values)
            yield sheet.attrib['name'], rows


def _extract_xlsx_markdown(data: bytes, title: str) -> str:
    blocks = [f'# {title}']
    for name, rows in _xlsx_sheets(data):
        blocks.append(f'## Sheet: {name}')
        if table := _markdown_table([row for row in rows if row]):
            blocks.append(table)
    return '\n\n'.join(blocks) + '\n'


class _HtmlMarkdownParser(HTMLParser):
    _HEADINGS = {f'h{level}': '#' * level + ' ' for level in range(1, 7)}
    _BLOCKS = {'p', 'li', 'div', 'section', 'article', 'main', 'blockquote', 'pre', 'ul', 'ol', *_HEADINGS}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.blocks = []
        self.parts = []
        self.prefix = ''
        self.skip = None
        self.tables = []

    def _flush(self):
        text = ' '.join(''.join(self.parts).split())
        if text:
            self.blocks.append(self.prefix + text)
        self.parts.clear()
        self.prefix = ''

    def handle_starttag(self, tag, attrs):
        if self.skip:
            return
        if tag in {'head', 'script', 'style'}:
            self.skip = tag
        elif tag == 'table':
            if not self.tables:
                self._flush()
            self.tables.append({'rows': [], 'row': None, 'cell': None})
        elif self.tables:
            table = self.tables[-1]
            if tag == 'tr':
                self.handle_endtag('tr')
                table['row'] = []
            elif tag in {'td', 'th'}:
                self.handle_endtag('td')
                if table['row'] is None:
                    table['row'] = []
                table['cell'] = []
            elif tag in self._BLOCKS or tag == 'br':
                self.handle_data(' ')
        elif tag in self._BLOCKS:
            self._flush()
            self.prefix = self._HEADINGS.get(tag, '- ' if tag == 'li' else '')
        elif tag == 'br':
            self.parts.append(' ')

    def handle_endtag(self, tag):
        if self.skip:
            if self.skip == tag:
                self.skip = None
            return
        if self.tables:
            table = self.tables[-1]
            if tag in {'td', 'th', 'tr', 'table'} and table['cell'] is not None:
                table['row'].append(''.join(table['cell']))
                table['cell'] = None
            if tag in {'tr', 'table'} and table['row'] is not None:
                table['rows'].append(table['row'])
                table['row'] = None
            if tag == 'table':
                self.tables.pop()
                if self.tables:
                    self.handle_data(' ' + ' / '.join(' '.join(row) for row in table['rows']) + ' ')
                elif markdown := _markdown_table(table['rows']):
                    self.blocks.append(markdown)
        elif tag in self._BLOCKS:
            self._flush()

    def handle_data(self, data):
        if self.skip:
            return
        if not self.tables:
            self.parts.append(data)
        elif (cell := self.tables[-1]['cell']) is not None:
            cell.append(data)

    def close(self):
        super().close()
        self.skip = None
        while self.tables:
            self.handle_endtag('table')
        self._flush()


def _extract_html_markdown(data: bytes, title: str) -> str:
    parser = _HtmlMarkdownParser()
    parser.feed(decode_text_bytes(data))
    parser.close()
    return '\n\n'.join([f'# {title}', *parser.blocks]) + '\n'


_PDF_PAGE_LINE = re.compile(r'^(?:第\s*(\d{1,6})\s*页|(?:PDF\s*)?(?:Page|页码)\s*[: ]\s*(\d{1,6}))$', re.I)
_PDF_NUMBER_LINE = re.compile(r'^(?:[-–—·\[（(]\s*)?([0-9]{1,6})(?:\s*[-–—·\]）)])?$')
_PDF_NOISE = re.compile(
    r'(?:本|此)?(?:PDF|DF)?\s*文件\s*(?:(?:由|使用)\s*["“]?.*?(?:S?22PDF|pdfFactory(?:\s+Pro)?)|S?22PDF\s*产生).*$|'
    r'pdf@home\.icm\.ac\.cn|\b(?:www\.)?fineprint\.com\.cn\b|'
    r'^(?!.*[。!?;])(?=.*[^\W\d_]).+?(?:\.{4,}|…{2,}|·{4,})\s*\d+$',
    re.I,
)
_PDF_CHAPTER = re.compile(r'^第\s*[0-9一二三四五六七八九十百千万零〇两]+\s*[卷篇章节编部]')
_PDF_SECTION = re.compile(r'^(?:[0-9]+(?:\.[0-9]+){1,3}\s+\S|[一二三四五六七八九十百]+[、.]\s*\S)')


def _pdf_garbled(text: str) -> bool:
    return (
        any(
            c == '\ufffd' or unicodedata.category(c) in {'Cs', 'Co'}
            or (unicodedata.category(c) == 'Cc' and c not in '\t\r\n\f')
            for c in text
        )
        or bool(re.search(r'\(cid:\d+\)', text, re.I))
    )


def _clean_pdf_lines(text: str, *, keep_page_labels: bool = False) -> str:
    lines = []
    for raw in text.splitlines():
        line = ' '.join(''.join(c for c in canonical(raw) if c == '\t' or unicodedata.category(c) != 'Cc').split())
        if not line or _PDF_NOISE.search(line):
            continue
        if not keep_page_labels and (_PDF_NUMBER_LINE.fullmatch(line) or _PDF_PAGE_LINE.fullmatch(line)):
            continue
        lines.append(line)
    return '\n'.join(lines).strip()


def _reflow_pdf_page(clean_text: str) -> list[str]:
    blocks: list[str] = []
    pending: list[str] = []
    for line in clean_text.splitlines():
        if HEADER.fullmatch(line):
            if pending:
                blocks.append(' '.join(pending))
                pending.clear()
            blocks.append(line)
        elif match := _PDF_CHAPTER.match(line):
            if pending:
                blocks.append(' '.join(pending))
                pending.clear()
            level = '##' if match[0].endswith('节') else '##'
            blocks.append(f'{level} {line}')
        elif _PDF_SECTION.match(line) and len(line) <= 80:
            if pending:
                blocks.append(' '.join(pending))
                pending.clear()
            blocks.append(f'### {line}')
        else:
            pending.append(line)
            if line.endswith(('。', '！', '？', '；', '.', '!', '?', ';', ':', '：')):
                blocks.append(' '.join(pending))
                pending.clear()
    if pending:
        blocks.append(' '.join(pending))
    return blocks


def _extract_pdf_markdown(data: bytes, title: str) -> str:
    from pypdf import PdfReader
    from pypdf.errors import PdfReadError, PdfStreamError

    try:
        reader = PdfReader(BytesIO(data))
    except (PdfReadError, PdfStreamError, ValueError, KeyError, OSError, EOFError):
        return f'# {title}\n'
    try:
        root = reader.trailer['/Root']
        labels = reader.page_labels if '/PageLabels' in root else ()
    except (KeyError, ValueError, PdfReadError, PdfStreamError):
        labels = ()

    sections = [f'# {title}']
    for idx, page in enumerate(reader.pages, start=1):
        try:
            raw = page.extract_text() or ''
        except (UnicodeError, PdfReadError, PdfStreamError, ValueError, KeyError, OverflowError, RuntimeError):
            continue
        if _pdf_garbled(raw):
            continue
        edge_lines = _clean_pdf_lines(raw, keep_page_labels=True).splitlines()
        printed = None
        if labels and idx - 1 < len(labels) and labels[idx - 1].isascii() and labels[idx - 1].isdigit():
            printed = int(labels[idx - 1])
        for edge in (*edge_lines[:1], *edge_lines[-1:]):
            if printed is None and (match := _PDF_PAGE_LINE.fullmatch(edge) or _PDF_NUMBER_LINE.fullmatch(edge)):
                printed = int(next(group for group in match.groups() if group is not None))
        clean = _clean_pdf_lines('\n'.join(edge_lines), keep_page_labels=False)
        if sum(c.isalnum() for c in clean) < 12:
            continue
        page_label = f'Page {printed} (PDF p.{idx})' if printed is not None and printed != idx else f'Page {idx}'
        body_blocks = _reflow_pdf_page(clean)
        if body_blocks:
            sections.append(f'## {page_label}')
            sections.extend(body_blocks)
    return '\n\n'.join(sections) + '\n'


def source_to_markdown(relative: str, data: bytes) -> str:
    """Convert enterprise docs, plain text, or source/config files to structured Markdown."""
    suffix = Path(relative).suffix.lower()
    if suffix in ('.md', '.markdown'):
        return decode_text_bytes(data)
    if suffix == '.docx':
        return _extract_docx_markdown(data, relative)
    if suffix == '.pdf':
        return _extract_pdf_markdown(data, relative)
    if suffix == '.xlsx':
        return _extract_xlsx_markdown(data, relative)
    if suffix in {'.html', '.htm'}:
        return _extract_html_markdown(data, relative)
    text = decode_text_bytes(data).replace('\r\n', '\n').replace('\r', '\n')
    if suffix in CODE_FENCE_BY_SUFFIX:
        lang = CODE_FENCE_BY_SUFFIX[suffix]
        fence = '~~~~' if '```' in text else '```'
        return f'# {relative}\n\n{fence}{lang}\n{text.rstrip()}\n{fence}\n'
    return f'# {relative}\n\n{text.strip()}\n'


def _section_key(chunk_text):
    headers = []
    for line in chunk_text.splitlines():
        if HEADER.fullmatch(line):
            headers.append(line)
        elif line.strip():
            break
    if len(headers) >= 2:
        return '\n'.join(headers[:2])
    return headers[0] if headers else ''


def _strip_heading_prefix(chunk_text, shared_prefix=''):
    lines = chunk_text.splitlines()
    if shared_prefix:
        prefix_lines = shared_prefix.splitlines()
        if lines[:len(prefix_lines)] == prefix_lines:
            body = '\n'.join(lines[len(prefix_lines):]).strip()
            return body or chunk_text.strip()
    index = 0
    while index < len(lines) and (not lines[index].strip() or HEADER.fullmatch(lines[index])):
        index += 1
    body = '\n'.join(lines[index:]).strip()
    return body or chunk_text.strip()


def _build_parent_mappings(relative, rows):
    """Group consecutive child chunks under the same section (H1+H2) into ~1.8k char parent windows."""
    if not rows:
        return []
    work_id = hashlib.sha256(relative.encode('utf-8')).hexdigest()[:16]
    groups = []
    cur_section = None
    cur_rows = []
    cur_parts = []
    cur_len = 0

    def flush():
        if cur_rows:
            groups.append((cur_rows[:], '\n\n'.join(cur_parts)))

    for row in rows:
        section = _section_key(row['text'])
        if cur_rows and section == cur_section:
            part = _strip_heading_prefix(row['text'], section)
            addition = len(part) + 2
        else:
            part = row['text'].strip()
            addition = len(part)
        if cur_rows and (section != cur_section or cur_len + addition > _PARENT_MAX_CHARS
                         or (cur_len >= _PARENT_TARGET_CHARS and addition > 200)):
            flush()
            cur_rows, cur_parts, cur_len = [], [], 0
            part = row['text'].strip()
            addition = len(part)
        cur_section = section
        cur_rows.append(row)
        cur_parts.append(part)
        cur_len += addition
    flush()

    mappings = []
    for index, (group_rows, parent_text) in enumerate(groups):
        digest_seed = f'{relative}\0{index}\0{group_rows[0]["id"]}'
        parent_id = hashlib.sha256(digest_seed.encode('utf-8')).hexdigest()[:24]
        for order, row in enumerate(group_rows):
            mappings.append({
                'chunk_id': row['id'],
                'parent_id': parent_id,
                'parent_text': parent_text,
                'work_id': work_id,
                'source_path': relative,
                'block_order': order,
                'title': relative,
            })
    return mappings


class IngestPipeline:
    def __init__(self, backend, increment_epoch, manifest, *, token_counter=None, extensions=None,
                 parent_store=None):
        self.backend, self.increment_epoch = backend, increment_epoch
        self.manifest = Path(manifest).resolve()
        self.token_counter = token_counter
        self.extensions = DEFAULT_EXTENSIONS if extensions is None else frozenset(extensions)
        self.parent_store = parent_store

    def _read(self):
        if not self.manifest.exists():
            return {'version': 1, 'files': {}}
        manifest = json.loads(self.manifest.read_text(encoding='utf-8'))
        if manifest['version'] != 1 or not isinstance(manifest['files'], dict):
            raise ValueError('unsupported manifest')
        for entry in manifest['files'].values():
            entry.setdefault('chunking_revision', manifest.get('chunking_revision'))
        return manifest

    def _write(self, manifest):
        temporary = self.manifest.with_name(f'.{self.manifest.name}.{uuid4().hex}.tmp')
        try:
            temporary.write_text(json.dumps(manifest, indent=2, ensure_ascii=False, sort_keys=True) + '\n', encoding='utf-8')
            temporary.replace(self.manifest)
        finally:
            temporary.unlink(missing_ok=True)

    def _sources(self, source):
        for path in sorted(source.rglob('*')):
            if (path.is_file() and not path.is_symlink()
                    and path.suffix.lower() in self.extensions
                    and not any(part.startswith('.') or part in ('__pycache__', 'node_modules') for part in path.relative_to(source).parts)
                    and path.resolve().is_relative_to(source)):
                yield path.relative_to(source).as_posix(), path.read_bytes()

    def _rows(self, relative, data, digest, split_long_lines):
        try:
            markdown = source_to_markdown(relative, data)
            texts = chunk_markdown(markdown, self.token_counter, split_long_lines=split_long_lines, pack_adjacent=True)
        except (UnicodeError, ValueError, KeyError, ET.ParseError, BadZipFile) as error:
            raise ValueError(f'{relative}: {error}') from error
        return [{'id': hashlib.sha256(f'{CHUNKING_REVISION}\0{relative}\0{digest}\0{i}'.encode()).hexdigest(),
                 'source': relative, 'text': text} for i, text in enumerate(texts)]

    def _sync_sidecar(self, upsert, delete):
        """Persist subclass-specific local metadata before committing the manifest."""
        if self.parent_store is None:
            return
        by_source = {}
        for row in upsert:
            by_source.setdefault(row['source'], []).append(row)
        mappings = [item for source, rows in by_source.items() for item in _build_parent_mappings(source, rows)]
        self.parent_store.sync(mappings, delete)

    def list_sources(self):
        manifest = self._read()
        return [
            {
                'source': key,
                'sha256': entry.get('sha256', ''),
                'chunk_count': len(entry.get('chunk_ids', ())),
                'updated_at': entry.get('updated_at', ''),
            }
            for key, entry in sorted(manifest['files'].items())
        ]

    def ingest_file(self, relative: str, data: bytes, *, split_long_lines=True):
        relative = relative.replace('\\', '/').lstrip('/')
        if not relative or '..' in Path(relative).parts:
            raise ValueError('invalid_source_name')
        self.manifest.parent.mkdir(parents=True, exist_ok=True)
        lock_path = self.manifest.with_name(self.manifest.name + '.lock.sqlite')
        with closing(sqlite3.connect(lock_path, timeout=60)) as lock:
            lock.execute('BEGIN IMMEDIATE')
            manifest = self._read()
            files = dict(manifest['files'])
            digest = hashlib.sha256(data).hexdigest()
            old = files.get(relative)
            if ('chunking_revision' in manifest and old and old.get('chunking_revision') == CHUNKING_REVISION
                    and old.get('sha256') == digest):
                return {'added': 0, 'modified': 0, 'unchanged': 1, 'chunks': len(old.get('chunk_ids', ())), 'kb_epoch': None}
            rows = self._rows(relative, data, digest, split_long_lines)
            if not rows:
                raise ValueError(f'{relative}: produced no indexable chunks')
            ids = [row['id'] for row in rows]
            delete = [cid for cid in old.get('chunk_ids', ()) if cid not in set(ids)] if old else []
            self.backend.upsert_docs(rows)
            if delete:
                self.backend.delete_docs(delete)
            self._sync_sidecar(rows, delete)
            from datetime import UTC, datetime
            files[relative] = {'sha256': digest, 'chunk_ids': ids, 'chunking_revision': CHUNKING_REVISION,
                               'updated_at': datetime.now(UTC).isoformat()}
            epoch = self.increment_epoch()
            self._write({'version': 1, 'chunking_revision': CHUNKING_REVISION, 'files': files})
            return {'added': 0 if old else 1, 'modified': 1 if old else 0, 'unchanged': 0, 'chunks': len(rows), 'kb_epoch': epoch}

    def delete_sources(self, sources):
        targets = [s for s in dict.fromkeys(sources) if isinstance(s, str) and s]
        if not targets:
            return {'deleted': [], 'chunks_deleted': 0, 'kb_epoch': None}
        self.manifest.parent.mkdir(parents=True, exist_ok=True)
        lock_path = self.manifest.with_name(self.manifest.name + '.lock.sqlite')
        with closing(sqlite3.connect(lock_path, timeout=60)) as lock:
            lock.execute('BEGIN IMMEDIATE')
            manifest = self._read()
            files = dict(manifest['files'])
            deleted, delete_ids = [], []
            for key in targets:
                entry = files.pop(key, None)
                if entry is not None:
                    deleted.append(key)
                    delete_ids.extend(entry.get('chunk_ids', ()))
            if not deleted:
                return {'deleted': [], 'chunks_deleted': 0, 'kb_epoch': None}
            if delete_ids:
                self.backend.delete_docs(delete_ids)
            self._sync_sidecar((), delete_ids)
            epoch = self.increment_epoch()
            self._write({'version': 1, 'chunking_revision': CHUNKING_REVISION, 'files': files})
            return {'deleted': deleted, 'chunks_deleted': len(delete_ids), 'kb_epoch': epoch}

    def _apply(self, source, dry_run, split_long_lines, prune_missing):
        manifest = self._read()
        previous = manifest['files']
        current, upsert, delete = {}, [], []
        stats = dict(added=0, modified=0, deleted=0, unchanged=0, chunks=0, kb_epoch=None)
        for relative, data in self._sources(source):
            digest = hashlib.sha256(data).hexdigest()
            old = previous.get(relative)
            if ('chunking_revision' in manifest and old and old.get('chunking_revision') == CHUNKING_REVISION
                    and old['sha256'] == digest):
                current[relative] = old
                stats['unchanged'] += 1
                continue
            rows = self._rows(relative, data, digest, split_long_lines)
            ids = [row['id'] for row in rows]
            current[relative] = {'sha256': digest, 'chunk_ids': ids, 'chunking_revision': CHUNKING_REVISION}
            upsert.extend(rows)
            if old:
                retained = set(ids)
                delete.extend(identifier for identifier in old['chunk_ids'] if identifier not in retained)
            stats['modified' if old else 'added'] += 1
        for relative in previous.keys() - current.keys():
            if prune_missing:
                delete.extend(previous[relative]['chunk_ids'])
                stats['deleted'] += 1
            else:
                current[relative] = previous[relative]
        stats['chunks'] = len(upsert)
        if not dry_run and any(stats[key] for key in ('added', 'modified', 'deleted')):
            if upsert:
                self.backend.upsert_docs(upsert)
            if delete:
                self.backend.delete_docs(delete)
            self._sync_sidecar(upsert, delete)
            # Commit the cache version first so every on-disk manifest implies invalidation.
            stats['kb_epoch'] = self.increment_epoch()
            self._write({'version': 1, 'chunking_revision': CHUNKING_REVISION, 'files': current})
        return stats

    def run(self, source_dir, *, dry_run=False, split_long_lines=False, prune_missing=True):
        source = Path(source_dir).resolve(strict=True)
        if not source.is_dir():
            raise ValueError('Source must be an existing Markdown directory')
        if not dry_run:
            self.manifest.parent.mkdir(parents=True, exist_ok=True)
        lock_path = self.manifest.with_name(self.manifest.name + '.lock.sqlite')
        context = nullcontext(None) if dry_run else closing(sqlite3.connect(lock_path, timeout=60))
        with context as lock:
            if lock is not None:
                lock.execute('BEGIN IMMEDIATE')
            return self._apply(source, dry_run, split_long_lines, prune_missing)


def main():
    from mcp_hub.mcp_server import build_service, data_dir
    from mcp_hub.parent_store import PARENT_STORE_FILENAME, ParentStore
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-dir', type=Path, required=True)
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--split-long-lines', action=argparse.BooleanOptionalAction, default=True,
                        help='Allow splitting oversized code lines and table rows inside words (default: enabled).')
    args = parser.parse_args()
    service = None if args.dry_run else build_service()
    manifest_path = args.manifest or data_dir() / 'docs_manifest.json'
    parent_store = None if args.dry_run else ParentStore(manifest_path.parent / PARENT_STORE_FILENAME)
    pipeline = IngestPipeline(service.document_backend if service else None,
                              service.config_store.increment_epoch if service else None,
                              manifest_path, parent_store=parent_store)
    try:
        stats = pipeline.run(args.source_dir, dry_run=args.dry_run, split_long_lines=args.split_long_lines)
        print(json.dumps(stats, ensure_ascii=False))
    finally:
        if service:
            service.memory.close()


if __name__ == '__main__':
    main()
