"""Incrementally index MinerU/Docling Markdown exports."""
import argparse
from bisect import bisect_left, bisect_right
from contextlib import closing, nullcontext
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
from uuid import uuid4
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from mcp_hub.milvus_backend import BGE_MODEL

MAX_TOKENS = 400
CHUNKING_REVISION = 2
DEFAULT_EXTENSIONS = frozenset({'.md'})
CODE_FENCE_BY_SUFFIX = {
    '.py': 'python', '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.ts': 'typescript', '.tsx': 'tsx', '.jsx': 'jsx', '.sh': 'bash', '.bash': 'bash',
    '.yml': 'yaml', '.yaml': 'yaml', '.json': 'json', '.toml': 'toml', '.sql': 'sql',
    '.conf': 'ini', '.ini': 'ini', '.env': 'dotenv', '.service': 'ini',
}
DOC_TEXT_EXTENSIONS = frozenset({'.md', '.markdown', '.txt', '.docx', '.pdf'})
ENTERPRISE_EXTENSIONS = DOC_TEXT_EXTENSIONS | frozenset(CODE_FENCE_BY_SUFFIX)
_WORD_NS = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
HEADER = re.compile(r'^ {0,3}(#{1,6})\s+(.*\S)\s*$')
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
TABLE_DIVIDER = re.compile(r'^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$')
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
            stack.append((level, f'{header[1]} {header[2]}'))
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


def chunk_markdown(markdown, token_counter=None, *, max_tokens=MAX_TOKENS, split_long_lines=False, overlap_tokens=0):
    count = token_counter or bge_token_counter()
    if type(max_tokens) is not int or not 1 <= max_tokens <= MAX_TOKENS:
        raise ValueError('max_tokens must be between 1 and 400')
    if type(overlap_tokens) is not int or not 0 <= overlap_tokens < max_tokens:
        raise ValueError('overlap_tokens must be nonnegative and below max_tokens')

    def fits(text):
        return count(text) <= max_tokens

    chunks = []
    for prefix, kind, lines, closer in _markdown_blocks(markdown):
        def decorate(body):
            return '\n\n'.join(part for part in (prefix, body) if part)

        body = '\n'.join([*lines, closer] if closer else lines)
        if fits(decorate(body)):
            chunks.append(decorate(body))
        elif kind == 'code' and len(lines) > 1:
            def render_code(rows):
                return decorate('\n'.join([lines[0], *rows, closer]))

            chunks.extend(_structured_chunks(lines[1:], render_code, lambda row: render_code([row]), fits,
                                             split_long_lines=split_long_lines))
        elif kind == 'table' and len(lines) > 2:
            def render_table(rows):
                return decorate('\n'.join([*lines[:2], *rows]))

            chunks.extend(_structured_chunks(lines[2:], render_table,
                                             lambda row: render_table([f'| {row.strip().strip("|")} |']), fits,
                                             split_long_lines=split_long_lines))
        elif kind == 'prose' and body:
            if overlap_tokens:
                spans = overlapping_prose_spans(body, count, render=decorate, max_tokens=max_tokens,
                                                 overlap_tokens=overlap_tokens)
                chunks.extend(decorate(body[start:end].strip()) for start, end in spans)
            else:
                chunks.extend(decorate(part) for part in _split_text(body, decorate, fits, allow_character_split=True))
        else:
            raise ValueError('Markdown heading, code fence or table header exceeds the token gate')
    return chunks


def decode_text_bytes(data: bytes) -> str:
    try:
        return data.decode('utf-8-sig')
    except UnicodeDecodeError:
        return data.decode('gb18030', errors='replace')


def _extract_docx_markdown(data: bytes, title: str) -> str:
    from io import BytesIO
    with ZipFile(BytesIO(data)) as archive:
        xml_bytes = archive.read('word/document.xml')
    root = ET.fromstring(xml_bytes)
    lines = [f'# {title}', '']
    for para in root.iter(f'{_WORD_NS}p'):
        text = ''.join(node.text or '' for node in para.iter(f'{_WORD_NS}t')).strip()
        if text:
            lines.append(text)
            lines.append('')
    return '\n'.join(lines)


def _extract_pdf_markdown(data: bytes, title: str) -> str:
    from io import BytesIO
    from pypdf import PdfReader
    reader = PdfReader(BytesIO(data))
    lines = [f'# {title}', '']
    for idx, page in enumerate(reader.pages, start=1):
        text = (page.extract_text() or '').strip()
        if text:
            lines.append(f'## Page {idx}')
            lines.append('')
            lines.append(text)
            lines.append('')
    return '\n'.join(lines)


def source_to_markdown(relative: str, data: bytes) -> str:
    """Convert enterprise docs, plain text, or source/config files to structured Markdown."""
    suffix = Path(relative).suffix.lower()
    if suffix in ('.md', '.markdown'):
        return decode_text_bytes(data)
    if suffix == '.docx':
        return _extract_docx_markdown(data, relative)
    if suffix == '.pdf':
        return _extract_pdf_markdown(data, relative)
    text = decode_text_bytes(data).replace('\r\n', '\n').replace('\r', '\n')
    if suffix in CODE_FENCE_BY_SUFFIX:
        lang = CODE_FENCE_BY_SUFFIX[suffix]
        fence = '~~~~' if '```' in text else '```'
        return f'# {relative}\n\n{fence}{lang}\n{text.rstrip()}\n{fence}\n'
    return f'# {relative}\n\n{text.strip()}\n'


class IngestPipeline:
    def __init__(self, backend, increment_epoch, manifest, *, token_counter=None, extensions=None):
        self.backend, self.increment_epoch = backend, increment_epoch
        self.manifest = Path(manifest).resolve()
        self.token_counter = token_counter
        self.extensions = DEFAULT_EXTENSIONS if extensions is None else frozenset(extensions)

    def _read(self):
        if not self.manifest.exists():
            return {'version': 1, 'files': {}}
        manifest = json.loads(self.manifest.read_text(encoding='utf-8'))
        if manifest['version'] != 1 or not isinstance(manifest['files'], dict):
            raise ValueError('unsupported manifest')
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
            texts = chunk_markdown(markdown, self.token_counter, split_long_lines=split_long_lines)
        except (UnicodeError, ValueError, KeyError, ET.ParseError) as error:
            raise ValueError(f'{relative}: {error}') from error
        return [{'id': hashlib.sha256(f'{CHUNKING_REVISION}\0{relative}\0{digest}\0{i}'.encode()).hexdigest(),
                 'source': relative, 'text': text} for i, text in enumerate(texts)]

    def _sync_sidecar(self, upsert, delete):
        """Persist subclass-specific local metadata before committing the manifest."""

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
            same_chunking = manifest.get('chunking_revision') == CHUNKING_REVISION
            if same_chunking and old and old.get('sha256') == digest:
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
            files[relative] = {'sha256': digest, 'chunk_ids': ids, 'updated_at': datetime.now(UTC).isoformat()}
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
        same_chunking = manifest.get('chunking_revision') == CHUNKING_REVISION
        current, upsert, delete = {}, [], []
        stats = dict(added=0, modified=0, deleted=0, unchanged=0, chunks=0, kb_epoch=None)
        for relative, data in self._sources(source):
            digest = hashlib.sha256(data).hexdigest()
            old = previous.get(relative)
            if same_chunking and old and old['sha256'] == digest:
                current[relative] = old
                stats['unchanged'] += 1
                continue
            rows = self._rows(relative, data, digest, split_long_lines)
            ids = [row['id'] for row in rows]
            current[relative] = {'sha256': digest, 'chunk_ids': ids}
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
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-dir', type=Path, required=True)
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--split-long-lines', action=argparse.BooleanOptionalAction, default=True,
                        help='Allow splitting oversized code lines and table rows inside words (default: enabled).')
    args = parser.parse_args()
    service = None if args.dry_run else build_service()
    pipeline = IngestPipeline(service.document_backend if service else None,
                              service.config_store.increment_epoch if service else None,
                              args.manifest or data_dir() / 'docs_manifest.json')
    try:
        stats = pipeline.run(args.source_dir, dry_run=args.dry_run, split_long_lines=args.split_long_lines)
        print(json.dumps(stats, ensure_ascii=False))
    finally:
        if service:
            service.memory.close()


if __name__ == '__main__':
    main()
