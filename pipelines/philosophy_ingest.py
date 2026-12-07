"""Clean philosophy sources and build auditable, citation-bearing BGE chunks."""
import argparse
from bisect import bisect_right
from collections import defaultdict
from dataclasses import dataclass, replace
import hashlib
from html.parser import HTMLParser
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import unicodedata
from urllib.parse import unquote, urlsplit
from uuid import uuid4
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from mcp_hub.milvus_backend import MilvusBackend, PHILOSOPHY_COLLECTION
from mcp_hub.security import canonical, unsafe_reason
from mcp_hub.parent_store import PARENT_STORE_FILENAME, ParentStore
from pipelines.ingest_pipeline import HEADER, MAX_TOKENS, IngestPipeline, bge_token_counter, overlapping_prose_spans

_FORMAT_ORDER = {'.docx': 0, '.epub': 1, '.md': 2, '.txt': 3, '.pdf': 4}
_W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
_NUMBER = r'[0-9一二三四五六七八九十百千万零〇两]+'
_CHAPTER = re.compile(rf'^(第\s*{_NUMBER}\s*[卷篇章节编部])')
_SECTION = re.compile(rf'^(?:[一二三四五六七八九十百]+[、.]|\([一二三四五六七八九十百]+\))')
_NUMBER_LINE = re.compile(r'^(?:[-–—·\[（(]\s*)?([0-9]{1,6})(?:\s*[-–—·\]）)])?$')
_PAGE_LINE = re.compile(r'^(?:第\s*(\d{1,6})\s*页|(?:PDF\s*)?(?:Page|页码)\s*[: ]\s*(\d{1,6}))$', re.I)
_RUNNING_TITLE = rf'第\s*{_NUMBER}\s*[卷篇章节编]'
_RUNNING_HEADING = re.compile(rf'(?:\d{{1,4}}\s+{_RUNNING_TITLE}[^。!?;]*|'
                              rf'{_RUNNING_TITLE}[^。!?;]{{0,20}}\s+\d{{1,4}})')
_COVER_SLOGAN = re.compile(r'全\s*世\s*界\s*无\s*产\s*者\s*[,，]?\s*联\s*合\s*起\s*来\s*[!！]?')
_PARENT_MIN_CHARS = 1600
_PARENT_MAX_CHARS = 2400
_NOISE = re.compile(r'公众号\s*[: ]*\s*乐享岛|欢迎加入\s*马克思主义哲学吧|\bZ[ -]?Library\b|'
                    r'(?:关注|搜索|扫码关注)\s*(?:微信公众号|公众号)|(?:百度|夸克|阿里云|迅雷)网盘|'
                    r'扫码(?:下载|进群)|(?:网盘|资源)(?:下载链接|提取码)|^\s*(?:广告页|广告|推广)\s*$|'
                    r'(?:本|此)?(?:PDF|DF)?\s*文件\s*(?:(?:由|使用)\s*["“]?.*?(?:S?22PDF|pdfFactory(?:\s+Pro)?)'
                    r'|S?22PDF\s*产生).*$|pdf@home\.icm\.ac\.cn|\b(?:www\.)?fineprint\.com\.cn\b|'
                    r'^(?!.*[。!?;])(?=.*[^\W\d_]).+?(?:\.{4,}|…{2,}|·{4,})\s*\d+$', re.I)
_UNTRUSTED_AUTHORS = frozenset({
    'lenovo', 'kdc', 'mvehu', 'weidong', 'user', 'admin', 'administrator', 'owner',
    'wps', 'microsoft', 'adobe', 'ssreader', 'unknown', 'n/a', 'none', '作者未标', '未知',
})
_AUTHOR_CODE = re.compile(r'[a-z]{1,3}|(?=.*[0-9_-])[a-zA-Z0-9_-]{1,12}')
_PRINT_TITLE = re.compile(r'(?:[a-z][0-9]+|SSReader\s+Print.*|Microsoft\s+Word.*|.*\.pdf)', re.I)
_COPY_SUFFIX = re.compile(r'\s*\([1-9][0-9]{0,2}\)$')
_CLASSIC_AUTHORS = re.compile(
    r'(?P<joint>马克思\s*恩格斯|马恩)|(?:马克思|恩格斯)(?=\s*[:《])|列宁|斯大林|毛泽东'
)
_EDITION_HINT = re.compile(
    rf'(?:人民出版社\s*)?第\s*{_NUMBER}\s*版|\((\d{{4}}(?:年版)?)\)|人民出版社'
)
_META = re.compile(r'^(?:[-*]\s+)?(书名|标题|作者|版本|版次|title|author|edition)\s*:\s*(\S.*)$', re.I)
_META_KEYS = dict(zip(('书名', '标题', '作者', '版本', '版次', 'title', 'author', 'edition'),
                      ('title', 'title', 'author', 'edition', 'edition', 'title', 'author', 'edition')))
_KINDS = {
    'editorial_note': re.compile(r'(?:编者(?:按|注|说明)|编辑说明|校订说明|editor(?:ial|[’\']s)\s+note)', re.I),
    'footnote': re.compile(r'(?:脚注|尾注|注释|footnotes?|endnotes?)', re.I),
    'commentary': re.compile(r'(?:导读|解读|评注|评论|学习提示|commentary)', re.I),
}
_MARKED_NOTE = re.compile(r'^\[\^\w+\]:')
_TYPE_LABELS = {'original': '正文', 'editorial_note': '编者按', 'footnote': '脚注', 'commentary': '评论'}


@dataclass(frozen=True)
class Block:
    text: str
    level: int = 0
    block_type: str = ''
    pdf_page: int | None = None
    printed_page: int | None = None


def _local(element):
    return element.tag.rsplit('}', 1)[-1]


def _children(element, name):
    return (child for child in element if _local(child) == name)


def _metadata(element):
    fields = {'title': 'title', 'creator': 'author', 'edition': 'edition', 'version': 'edition'}
    values = {}
    for child in element:
        key = fields.get(_local(child))
        if key and child.text:
            values.setdefault(key, child.text)
    return values


def _clean_lines(text, *, keep_page_labels=False, strip_running_headings=False):
    lines = []
    for raw in text.splitlines():
        line = ' '.join(''.join(c for c in canonical(raw) if c == '\t' or unicodedata.category(c) != 'Cc').split())
        if _NOISE.search(line) or (not keep_page_labels and (_NUMBER_LINE.fullmatch(line) or _PAGE_LINE.fullmatch(line))):
            continue
        if strip_running_headings and ((len(line) <= 40 and _RUNNING_HEADING.fullmatch(line))
                                       or _COVER_SLOGAN.fullmatch(line)):
            continue
        lines.append(line)
    return '\n'.join(lines).strip()


def _decode(data):
    try:
        return data.decode('utf-8-sig')
    except UnicodeDecodeError:
        return data.decode('gb18030')


def _heading(text):
    if match := HEADER.fullmatch(text):
        return len(match[1]), match[2]
    if match := _CHAPTER.match(text):
        return (2 if match[1][-1] == '节' else 1), text
    if _SECTION.match(text):
        return 3, text
    return 0, text


def _group_lines(text, *, pdf_page=None, printed_page=None):
    pending = []
    for line in [*text.splitlines(), '']:
        level, content = _heading(line)
        if pending and (not line.strip() or level):
            yield Block('\n'.join(pending), pdf_page=pdf_page, printed_page=printed_page)
            pending.clear()
        if level:
            yield Block(content, level, pdf_page=pdf_page, printed_page=printed_page)
        elif line.strip():
            pending.append(line)


def _text_file(path):
    text = canonical(_decode(path.read_bytes()))
    lines = text.splitlines()
    metadata = {}
    index, markdown_title = 0, False
    while index < len(lines):
        line = lines[index].strip()
        if not line or line == '---':
            pass
        elif match := _META.fullmatch(line):
            metadata.setdefault(_META_KEYS[match[1].lower()], match[2])
        elif (path.suffix.lower() == '.md' and not markdown_title
              and (heading := HEADER.fullmatch(line)) and len(heading[1]) == 1):
            metadata.setdefault('title', heading[2])
            markdown_title = True
        else:
            break
        index += 1
    body = lines[index:]
    if markdown_title:
        # Clean Markdown reserves H1 for the book title. Restore the chapter depths.
        body = [line[1:] if line.startswith('##') and HEADER.fullmatch(line) else line for line in body]
    blocks = list(_group_lines('\n'.join(body)))
    if not blocks and markdown_title:
        blocks.append(Block(metadata['title'], level=1))
    return metadata, blocks, []


def _word_text(paragraph):
    parts = []
    for node in paragraph.iter():
        if node.tag == _W + 't':
            parts.append(node.text or '')
        elif node.tag == _W + 'tab':
            parts.append(' ')
        elif node.tag in {_W + 'br', _W + 'cr'}:
            parts.append('\n')
    return ''.join(parts)


def _word_notes(archive):
    notes = {}
    for note_type in ('footnote', 'endnote'):
        name = f'word/{note_type}s.xml'
        if name in archive.namelist():
            for note in ET.fromstring(archive.read(name)):
                notes[(note_type + 'Reference', note.get(_W + 'id'))] = [
                    Block(_word_text(p), block_type='footnote') for p in note.iter(_W + 'p')]
    return notes


def _docx(path):
    with ZipFile(path) as archive:
        metadata = (_metadata(ET.fromstring(archive.read('docProps/core.xml')))
                    if 'docProps/core.xml' in archive.namelist() else {})
        styles = {}
        if 'word/styles.xml' in archive.namelist():
            for style in ET.fromstring(archive.read('word/styles.xml')).iter(_W + 'style'):
                name = style.find(_W + 'name')
                if name is not None:
                    styles[style.get(_W + 'styleId')] = name.get(_W + 'val', '')
        notes = _word_notes(archive)
        document = ET.fromstring(archive.read('word/document.xml'))
        blocks, seen = [], set()
        for paragraph in document.iter(_W + 'p'):
            style = paragraph.find(f'{_W}pPr/{_W}pStyle')
            style_name = style.get(_W + 'val', '') if style is not None else ''
            heading = re.search(r'(?:heading|标题)\s*([123])\b', styles.get(style_name, style_name), re.I)
            blocks.append(Block(_word_text(paragraph), int(heading[1]) if heading else 0))
            for reference in paragraph.iter():
                key = (_local(reference), reference.get(_W + 'id'))
                if key in notes and key not in seen:
                    blocks.extend(notes[key])
                    seen.add(key)
        return metadata, blocks, []


class _ChapterParser(HTMLParser):
    _CONTAINERS = {'article', 'aside', 'blockquote', 'div', 'li', 'p', 'section', 'table', 'tr', 'dt', 'dd'}
    _IGNORED = {'head', 'script', 'style', 'svg', 'nav', 'noscript'}
    _VOID = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'}
    _HEADINGS = dict(zip(('h1', 'h2', 'h3', 'h4', 'h5', 'h6'), range(1, 7)))

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.blocks = []
        self.parts = []
        self.stack = []

    def _flush(self):
        text = ''.join(self.parts).strip()
        if text:
            level = next((level for _, level, _ in reversed(self.stack) if level), 0)
            note = next((kind for _, _, kind in reversed(self.stack) if kind), '')
            self.blocks.append(Block(text, level, note))
        self.parts.clear()

    def handle_starttag(self, tag, attrs):
        if tag == 'br':
            self.parts.append('\n')
        if tag in self._VOID:
            return
        values = dict(attrs)
        role = ' '.join(values.get(key) or '' for key in ('epub:type', 'role', 'class')).lower()
        note = 'footnote' if re.search(r'\b(?:footnotes?|endnotes?)\b', role) else ''
        if tag in self._CONTAINERS or tag in self._HEADINGS or tag in self._IGNORED:
            self._flush()
        self.stack.append((tag, self._HEADINGS.get(tag, 0), note))

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                if tag in self._CONTAINERS or tag in self._HEADINGS or tag in self._IGNORED:
                    self._flush()
                del self.stack[index:]
                break

    def handle_data(self, data):
        if all(tag not in self._IGNORED for tag, _, _ in self.stack):
            self.parts.append(re.sub(r'\s+', ' ', data))

    def close(self):
        super().close()
        self._flush()


def _archive_link(parent, href):
    url = urlsplit(href)
    if not url.netloc and not url.scheme and url.path:
        return posixpath.normpath(posixpath.join(posixpath.dirname(parent), unquote(url.path)))
    return ''


def _epub_order(archive, names):
    opf = ''
    if 'META-INF/container.xml' in names:
        container = ET.fromstring(archive.read('META-INF/container.xml'))
        opf = next((node.get('full-path', '') for node in container.iter() if _local(node) == 'rootfile'), '')
    opf = opf if opf in names else next((name for name in sorted(names) if name.lower().endswith('.opf')), '')
    metadata, chapters = {}, []
    if opf:
        package = ET.fromstring(archive.read(opf))
        metadata = _metadata(next(_children(package, 'metadata'), ()))
        items = {item.get('id'): _archive_link(opf, item.get('href', '')) for manifest in _children(package, 'manifest')
                 for item in _children(manifest, 'item') if 'nav' not in item.get('properties', '').split()}
        chapters = [items.get(ref.get('idref')) for spine in _children(package, 'spine')
                    for ref in _children(spine, 'itemref')]
        chapters = [name for name in chapters if name in names]
    if not chapters:
        ncx = next((name for name in sorted(names) if name.lower().endswith('.ncx')), '')
        if ncx:
            toc = ET.fromstring(archive.read(ncx))
            chapters = [_archive_link(ncx, node.get('src', '')) for node in toc.iter() if _local(node) == 'content']
            chapters = [name for name in chapters if name in names]
    if not chapters:
        chapters = [name for name in sorted(names) if PurePosixPath(name).suffix.lower() in {'.html', '.htm', '.xhtml'}
                    and PurePosixPath(name).stem.lower() not in {'cover', 'toc', 'nav'}]
    return metadata, dict.fromkeys(chapters)


def _epub(path):
    with ZipFile(path) as archive:
        metadata, chapters = _epub_order(archive, set(archive.namelist()))
        blocks = []
        for name in chapters:
            parser = _ChapterParser()
            parser.feed(_decode(archive.read(name)))
            parser.close()
            blocks.extend(parser.blocks)
    return metadata, blocks, []


def _pdf(path):
    from pypdf import PdfReader
    from pypdf.errors import PdfReadError, PdfStreamError

    blocks, skipped = [], []
    with path.open('rb') as handle:
        try:
            reader = PdfReader(handle)
        except (PdfReadError, PdfStreamError, ValueError, KeyError, OSError, EOFError):
            return {}, [], [(0, 'corrupt_or_truncated_pdf')]
        info = reader.metadata or {}
        metadata = {key: value for key in ('title', 'author', 'edition')
                    if isinstance(value := info.get('/' + key.title()), str)}
        try:
            root = reader.trailer['/Root']
            labels = reader.page_labels if '/PageLabels' in root else ()
        except (KeyError, ValueError, PdfReadError, PdfStreamError):
            labels = ()
        for number, page in enumerate(reader.pages, 1):
            try:
                text = page.extract_text() or ''
            except (UnicodeError, PdfReadError, PdfStreamError, ValueError, KeyError, OverflowError, RuntimeError):
                skipped.append((number, 'text_extraction_failed'))
                continue
            lines = _clean_lines(text, keep_page_labels=True).splitlines()
            printed = None
            if labels and labels[number - 1].isascii() and labels[number - 1].isdigit():
                printed = int(labels[number - 1])
            for edge in [*lines[:1], *lines[-1:]]:
                match = _PAGE_LINE.fullmatch(edge) or _NUMBER_LINE.fullmatch(edge)
                if printed is None and match:
                    printed = int(next(group for group in match.groups() if group is not None))
            clean = _clean_lines('\n'.join(lines), strip_running_headings=True)
            garbled = _garbled(text)
            if garbled or sum(c.isalnum() for c in clean) < 12:
                skipped.append((number, 'garbled_text_layer' if garbled else 'insufficient_text_layer'))
                continue
            blocks.extend(_group_lines(clean, pdf_page=number, printed_page=printed))
    return metadata, blocks, skipped


def _garbled(text):
    return any(c == '\ufffd' or unicodedata.category(c) in {'Cs', 'Co'}
               or (unicodedata.category(c) == 'Cc' and c not in '\t\r\n\f') for c in text) or bool(
        re.search(r'\(cid:\d+\)', text, re.I))


def _short_label(text, default, limit, *, keep_page_labels=False):
    text = _clean_lines(text, keep_page_labels=keep_page_labels).replace('\n', ' ')
    if not text or unsafe_reason(text) or _garbled(text):
        return default
    return text if len(text) <= limit else text[:limit - 1] + '…'


def _inferred_author(components):
    for component in components:
        authors = {'马克思、恩格斯' if match['joint'] else match[0]
                   for match in _CLASSIC_AUTHORS.finditer(component)}
        if authors:
            return next(iter(authors)) if len(authors) == 1 else ''
    return ''


def _work_metadata(details, path):
    stem = canonical(path.stem).strip()
    while match := _COPY_SUFFIX.search(stem):
        base = stem[:match.start()]
        # An initial number on a collected edition is its volume number.
        if not base or base.endswith(('全集', '选集', '文集')):
            break
        stem = base
    components = (stem, *(canonical(part) for part in reversed(path.parent.parts)))
    title = _short_label(details.get('title', ''), '', 200)
    if not title or _PRINT_TITLE.fullmatch(title):
        title = _short_label(stem, '书名未标', 200)
    author = _short_label(details.get('author', ''), '', 120)
    if not author or author.casefold() in _UNTRUSTED_AUTHORS or _AUTHOR_CODE.fullmatch(author):
        inferred = _inferred_author(components)
        if inferred or author.casefold() in _UNTRUSTED_AUTHORS:
            author = inferred
    edition = _short_label(details.get('edition', ''), '', 160, keep_page_labels=True)
    if not edition:
        for component in components:
            if match := _EDITION_HINT.search(component):
                edition = _short_label(match[1] or match[0], '', 160, keep_page_labels=True)
                if edition:
                    break
    return {'title': title, 'author': author or '作者未标', 'edition': edition or '版本未标'}


def _block_kind(text, level):
    if _MARKED_NOTE.match(text):
        return 'footnote'
    for kind, pattern in _KINDS.items():
        if (level and pattern.search(text)) or (match := pattern.match(text)) and re.match(r'\s*:', text[match.end():]):
            return kind
    return ''


def _clean_blocks(blocks, *, strip_running_headings=False):
    for block in blocks:
        if _garbled(block.text):
            continue
        text = _clean_lines(block.text, strip_running_headings=strip_running_headings)
        if not text or unsafe_reason(text):
            continue
        level, text = _heading(text) if '\n' not in text else (0, text)
        level = block.level or level
        yield replace(block, text=text, level=level, block_type=block.block_type or _block_kind(text, level))


def _hash(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def _candidate_groups(source, out_md_dir):
    groups = defaultdict(list)
    for path in source.rglob('*'):
        suffix = path.suffix.lower()
        if suffix not in _FORMAT_ORDER or path.is_symlink() or not path.is_file():
            continue
        target = path.resolve()
        if not target.is_relative_to(source) or target.is_relative_to(out_md_dir):
            continue
        relative = path.relative_to(source).as_posix()
        if not unsafe_reason(relative):
            groups[(str(path.parent.relative_to(source)).casefold(), path.stem.casefold())].append(path)
    return [sorted(paths, key=lambda file: (_FORMAT_ORDER[file.suffix.lower()], file.name))
            for _, paths in sorted(groups.items())]


def _section_runs(blocks):
    """Yield consecutive blocks sharing a heading path and a content type."""
    stack, pending, group = [], None, []
    group_kind = ''
    for order, block in enumerate(blocks, 1):
        if block.level:
            if group:
                yield tuple(stack), group_kind, group
                group = []
            stack = [item for item in stack if item.level < block.level]
            stack.append(block)
            pending = order, block
            continue
        inherited = next((item.block_type for item in reversed(stack) if item.block_type), 'original')
        kind = block.block_type or inherited
        if group and kind != group_kind:
            yield tuple(stack), group_kind, group
            group = []
        if pending:
            heading = _short_label(pending[1].text, '', 30)
            if heading:
                block = replace(block, text=f'{heading}\n{block.text}')
            pending = None
        group.append((order, block))
        group_kind = kind
    if group:
        yield tuple(stack), group_kind, group
    elif pending:
        kind = next((item.block_type for item in reversed(stack) if item.block_type), 'original')
        yield tuple(stack), kind, [pending]


def _page_location(block):
    if block.pdf_page is None:
        return ''
    pdf = f'PDF第{block.pdf_page}页'
    return pdf if block.printed_page is None else f'第{block.printed_page}页（{pdf}）'


def _parent_windows(spans, capacity):
    """Pack source spans without re-appending any overlapping child body."""
    first = 0
    while first < len(spans):
        start = spans[first][0]
        end = first + 1
        while end < len(spans) and spans[end][1] - start <= capacity:
            end += 1
        stop = spans[end - 1][1]
        if end == len(spans) and stop - start < _PARENT_MIN_CHARS and first:
            # Add earlier context for a short final parent within the same run.
            while first > 0 and stop - spans[first - 1][0] <= capacity:
                first -= 1
            yield spans[first][0], stop, end
            return
        yield start, stop, end
        first = end


def _records(blocks, metadata, relative, count):
    work_id = _hash('\0'.join(metadata[key] for key in ('title', 'author', 'edition')) + '\0' + relative)
    identity = f'{_short_label(metadata["author"], "作者未标", 16)}/{_short_label(metadata["title"], "书名未标", 32)}'
    edition = ''
    if metadata['edition'] != '版本未标':
        edition = _short_label(metadata['edition'], '版本未标', 24, keep_page_labels=True)
    parent_index = 0
    parts = defaultdict(int)
    for stack, kind, group in _section_runs(blocks):
        labels = [_short_label(item.text, '', 30) for item in stack]
        section = ' > '.join(label for label in labels if label) or '未标页章'
        # Keep the most local headings when a deeply nested path would consume the token budget.
        compact = ' > '.join(label for label in labels[-2:] if label) or '未标页章'
        framing = f'{_TYPE_LABELS[kind]} · {edition}' if edition else _TYPE_LABELS[kind]

        def header(location):
            return f'[出处: {identity} | {location}]\n[{framing}]\n\n'

        # A parent may span PDF pages. Each child retains its exact source page.
        parent_location = section
        first_page, last_page = _page_location(group[0][1]), _page_location(group[-1][1])
        if first_page:
            pages = first_page if first_page == last_page else f'{first_page}–{last_page}'
            parent_location = f'{section} | {pages}' if labels else pages
        parent_header = header(parent_location)
        capacity = _PARENT_MAX_CHARS - len(parent_header)
        text = '\n'.join(block.text for _, block in group)
        offsets, position = [], 0
        for _, block in group:
            offsets.append(position)
            position += len(block.text) + 1

        spans, child_headers = [], []
        first = 0
        while first < len(group):
            page = _page_location(group[first][1])
            end = first + 1
            while end < len(group) and _page_location(group[end][1]) == page:
                end += 1
            start_offset = offsets[first]
            stop_offset = offsets[end] - 1 if end < len(group) else len(text)
            location = f'{page} | {compact}' if page and labels else page or compact
            child_header = header(location)
            if count(child_header) > MAX_TOKENS - 100:
                child_header = header(page or (labels[-1] if labels else compact))
            for start, stop in overlapping_prose_spans(text[start_offset:stop_offset], count,
                                                      render=lambda body: child_header + body,
                                                      max_chars=min(capacity, 800)):
                spans.append((start_offset + start, start_offset + stop))
                child_headers.append(child_header)
            first = end

        child = 0
        for start, end, stop_child in _parent_windows(spans, capacity):
            parent_text = parent_header + text[start:end].strip()
            if unsafe_reason(f'{relative}\n{parent_text}'):
                raise ValueError(f'{relative}: unsafe decorated parent')
            parent_id = _hash('\0'.join((work_id, parent_location, str(parent_index), parent_text)))[:32]
            parent_index += 1
            for index in range(child, stop_child):
                start, end = spans[index]
                order, block = group[bisect_right(offsets, start) - 1]
                decorated = child_headers[index] + text[start:end].strip()
                if count(decorated) > MAX_TOKENS or unsafe_reason(f'{relative}\n{decorated}'):
                    raise ValueError(f'{relative}: unsafe or oversized decorated chunk')
                part = parts[order]
                parts[order] += 1
                chunk_id = _hash(f'{work_id}\0{order}\0{part}\0{kind}\0{decorated}')
                yield dict(chunk_id=chunk_id, work_id=work_id, **metadata, pdf_page=block.pdf_page,
                           printed_page=block.printed_page, block_order=order, block_type=kind,
                           source_path=relative, text=decorated, parent_id=parent_id, parent_text=parent_text)
            child = stop_child


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f'.{path.name}.{uuid4().hex}.tmp')
    try:
        temporary.write_text(data, encoding='utf-8')
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def _clean_component(name):
    name = re.sub(r'[^\w .()《》\-]', '_', canonical(name)).strip(' .')[:80].rstrip(' .')
    if re.fullmatch(r'(?i)(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?', name):
        return '_' + name
    return name or '未命名'


def _markdown_path(relative, used):
    source = PurePosixPath(relative)
    parent = PurePosixPath(*map(_clean_component, source.parts[:-1]))
    stem = _clean_component(source.stem)
    path = parent / (stem + '.md')
    if path.as_posix().casefold() in used:
        path = parent / f'{stem}-{_hash(relative)[:12]}.md'
    used.add(path.as_posix().casefold())
    return path


def _markdown(metadata, blocks):
    output = [f'# {metadata["title"]}', f'作者：{metadata["author"]}  \n版本：{metadata["edition"]}']
    for block in blocks:
        if block.level:
            output.append(f'{"#" * min(6, block.level + 1)} {block.text}')
        else:
            output.append(block.text)
    return '\n\n'.join(output) + '\n'


class _PhilosophyIndex(IngestPipeline):
    def __init__(self, backend, increment_epoch, manifest, collection, records, parent_store, *, clean_reset=False):
        super().__init__(backend, increment_epoch, manifest)
        self.collection, self.records, self.parent_store = collection, records, parent_store
        self.clean_reset = clean_reset

    def _read(self):
        existing = super()._read()
        if self.manifest.exists() and existing.get('collection') != self.collection:
            raise ValueError('Use a dedicated manifest bound to the philosophy collection')
        if self.clean_reset or not self.parent_store.path.is_file():
            # Force refresh while preserving the old IDs needed for safe retirement.
            existing.pop('chunking_revision', None)
        return existing

    def _write(self, manifest):
        super()._write({**manifest, 'collection': self.collection})

    def _sources(self, source):
        for relative, rows in self.records.items():
            yield relative, json.dumps(rows, ensure_ascii=False).encode('utf-8')

    def _rows(self, relative, data, digest, split_long_lines):
        return [{'id': row['chunk_id'], 'source': relative, 'text': row['text'],
                 'parent_id': row['parent_id'], 'work_id': row['work_id']} for row in self.records[relative]]

    def _sync_sidecar(self, upsert, delete):
        changed_sources = dict.fromkeys(row['source'] for row in upsert)
        self.parent_store.sync((row for source in changed_sources for row in self.records[source]), delete)


def run(source_dir, out_md_dir, chunks_jsonl, *, collection=PHILOSOPHY_COLLECTION, manifest=None,
        ingest=False, max_files=None, dry_run=False, prune_missing=None, milvus_token=None, data_dir=None,
        clean_reset=False):
    """Prepare a complete offline snapshot. Index the same rows only with explicit opt-in."""
    if collection != PHILOSOPHY_COLLECTION:
        raise ValueError(f'Philosophy ingestion requires the dedicated {PHILOSOPHY_COLLECTION} collection')
    if max_files is not None and (type(max_files) is not int or max_files < 1):
        raise ValueError('max_files must be a positive integer')
    if prune_missing is None:
        prune_missing = max_files is None
    source = Path(source_dir).resolve(strict=True)
    output = Path(out_md_dir).resolve()
    audit = Path(chunks_jsonl).resolve()
    report = audit.with_name('ocr_pending_report.json')
    root = Path(data_dir or os.getenv('OAK_DATA_DIR', 'data')).resolve()
    parent_store = ParentStore(root / PARENT_STORE_FILENAME)
    manifest = Path(manifest or root / 'philosophy_manifest.json').resolve()
    if not source.is_dir() or source.is_relative_to(output):
        raise ValueError('Use an existing source directory and a separate Markdown output directory')
    if len({audit, report, manifest, parent_store.path}) != 4:
        raise ValueError('The JSONL, OCR report, manifest and parent store must have distinct paths')
    if audit.suffix.lower() in _FORMAT_ORDER or report in {source, output}:
        raise ValueError('Use a distinct JSONL output outside the source file formats')
    groups = _candidate_groups(source, output)
    extractors = {'.docx': _docx, '.epub': _epub, '.pdf': _pdf, '.md': _text_file, '.txt': _text_file}
    counter = bge_token_counter()
    stats = dict(scanned_files=0, accepted_files=0, duplicates=0, skipped_scan_pages=0, chunks=0)
    records, markdown = {}, {}
    digests, used_paths = set(), set()
    ocr = []
    for candidates in groups:
        has_docx = False
        for path in candidates:
            if max_files is not None and stats['scanned_files'] >= max_files:
                break
            stats['scanned_files'] += 1
            relative = path.relative_to(source).as_posix()
            suffix = path.suffix.lower()
            if has_docx and suffix == '.pdf':
                stats['duplicates'] += 1
                continue
            try:
                details, extracted, skipped = extractors[suffix](path)
            except (UnicodeError, ET.ParseError, KeyError) as error:
                raise ValueError(f'{relative}: failed to read source ({type(error).__name__})') from error
            except Exception as error:
                ocr.append({'source_path': relative, 'pdf_page': 0, 'reason': f'unreadable_source:{type(error).__name__}'})
                continue
            ocr.extend({'source_path': relative, 'pdf_page': page, 'reason': reason} for page, reason in skipped)
            blocks = list(_clean_blocks(extracted, strip_running_headings=suffix == '.docx'))
            if not blocks:
                continue
            has_docx = has_docx or suffix == '.docx'
            digest = _hash(re.sub(r'\s+', '', ''.join(block.text for block in blocks)))
            if digest in digests:
                stats['duplicates'] += 1
                continue
            digests.add(digest)
            metadata = _work_metadata(details, path)
            records[relative] = list(_records(blocks, metadata, relative, counter))
            markdown[_markdown_path(relative, used_paths)] = _markdown(metadata, blocks)
        if max_files is not None and stats['scanned_files'] >= max_files:
            break
    stats.update(accepted_files=len(records), skipped_scan_pages=len(ocr), chunks=sum(map(len, records.values())))
    if dry_run:
        return stats
    for relative, text in markdown.items():
        _write(output.joinpath(*relative.parts), text)
    _write(audit, ''.join(json.dumps(row, ensure_ascii=False) + '\n' for rows in records.values() for row in rows))
    _write(report, json.dumps({'skipped_scan_pages': ocr}, ensure_ascii=False, indent=2) + '\n')
    if ingest:
        from admin_panel.config_store import ConfigStore
        ingest_token = milvus_token or os.getenv('OAK_INGEST_MILVUS_TOKEN')
        backend = (MilvusBackend.from_env(docs_collection=collection, token=ingest_token)
                   if ingest_token else MilvusBackend.from_env(docs_collection=collection))
        try:
            root.mkdir(parents=True, exist_ok=True)
            store = ConfigStore(root / 'config.sqlite')
            pipeline = _PhilosophyIndex(backend, store.increment_epoch, manifest, collection, records, parent_store,
                                        clean_reset=clean_reset)
            stats['ingest'] = pipeline.run(source, prune_missing=bool(prune_missing))
        finally:
            close = getattr(getattr(backend, 'client', None), 'close', None)
            if close is not None:
                close()
    return stats


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ('source-dir', 'out-md-dir', 'chunks-jsonl'):
        parser.add_argument('--' + option, type=Path, required=True)
    parser.add_argument('--collection', default=PHILOSOPHY_COLLECTION)
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--ingest', action='store_true')
    parser.add_argument('--max-files', type=int)
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--clean-reset', action='store_true',
                        help='Reprocess and reindex every scanned source when used with --ingest.')
    parser.add_argument('--append-only', action='store_true',
                        help='Add/update files in --source-dir without pruning existing manifest entries.')
    args = vars(parser.parse_args())
    append_only = args.pop('append_only', False)
    if append_only:
        args['prune_missing'] = False
    print(json.dumps(run(**args), ensure_ascii=False))


if __name__ == '__main__':
    main()
