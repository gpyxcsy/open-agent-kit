"""SQLite sidecar mapping indexed child IDs to full parent context."""
from contextlib import closing
import os
from pathlib import Path
import sqlite3

PARENT_STORE_FILENAME = 'parent_store.sqlite'
_BATCH_SIZE = 500  # Below SQLite's legacy 999-variable limit.


class ParentStore:
    """Persist parent text once and resolve child IDs with bounded SQL queries.

    ``upsert_mappings`` accepts mappings with ``chunk_id``, ``parent_id``,
    ``parent_text``, ``work_id``, ``source_path`` and ``block_order``.
    ``sync`` applies upserts and retirements together for incremental ingestion.
    """

    def __init__(self, path=None, *, read_only=False):
        self.path = Path(path or Path(os.getenv('OAK_DATA_DIR', 'data')) / PARENT_STORE_FILENAME).resolve()
        self.read_only = read_only

    def _connect(self, *, write=False):
        if not write:
            return sqlite3.connect(f'{self.path.as_uri()}?mode=ro', uri=True, timeout=5)
        if self.read_only:
            raise ValueError('Parent store is read-only')
        self.path.parent.mkdir(parents=True, exist_ok=True)
        return sqlite3.connect(self.path, timeout=60)

    @staticmethod
    def _batches(chunk_ids):
        ids = list(dict.fromkeys(chunk_ids))
        for offset in range(0, len(ids), _BATCH_SIZE):
            batch = ids[offset:offset + _BATCH_SIZE]
            yield batch, ','.join('?' for _ in batch)

    @staticmethod
    def _has_table(db, table):
        return db.execute('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?', ('table', table)).fetchone() is not None

    @classmethod
    def _ensure_schema(cls, db):
        db.execute('''CREATE TABLE IF NOT EXISTS parents (
            parent_id TEXT PRIMARY KEY, work_id TEXT, source_path TEXT, title TEXT,
            author TEXT, edition TEXT, block_type TEXT, parent_text TEXT)''')
        db.execute('''CREATE TABLE IF NOT EXISTS chunks (
            chunk_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parents(parent_id),
            block_order INTEGER, source_path TEXT)''')
        db.execute('CREATE INDEX IF NOT EXISTS chunks_by_parent ON chunks(parent_id)')
        columns = {column[1] for column in db.execute('PRAGMA table_info(parents)')}
        for name in ('title', 'author', 'edition', 'block_type'):
            if name not in columns:
                db.execute(f'ALTER TABLE parents ADD COLUMN {name} TEXT')
        if cls._has_table(db, 'chunk_parents'):
            db.execute('''INSERT OR IGNORE INTO chunks (chunk_id, parent_id, block_order, source_path)
                SELECT chunk_id, parent_id, block_order, source_path FROM chunk_parents''')
            db.execute('DROP TABLE chunk_parents')

    def upsert_mappings(self, records):
        self.sync(records)

    def delete_chunks(self, chunk_ids):
        self.sync((), chunk_ids)

    def clear(self):
        self.sync((), clear=True)

    def sync(self, rows, deleted_ids=(), *, clear=False):
        parents, mappings = {}, {}
        for row in rows:
            chunk_id, parent_id, parent_text = (row[key] for key in ('chunk_id', 'parent_id', 'parent_text'))
            if any(not isinstance(value, str) or not value.strip() for value in (chunk_id, parent_id, parent_text)):
                raise ValueError('Parent mappings require non-empty chunk_id, parent_id and parent_text')
            work_id, source_path, block_order = (row.get(key) for key in ('work_id', 'source_path', 'block_order'))
            metadata = tuple(row.get(key) for key in ('title', 'author', 'edition', 'block_type'))
            parent = (parent_id, work_id, source_path, *metadata, parent_text)
            if parents.setdefault(parent_id, parent) != parent:
                raise ValueError('Conflicting records for the same parent_id')
            mapping = (chunk_id, parent_id, block_order, source_path)
            if mappings.setdefault(chunk_id, mapping) != mapping:
                raise ValueError('Conflicting records for the same chunk_id')
        with closing(self._connect(write=True)) as db, db:
            db.execute('PRAGMA journal_mode=WAL')
            db.execute('PRAGMA foreign_keys=ON')
            db.execute('BEGIN IMMEDIATE')
            self._ensure_schema(db)
            if clear:
                db.execute('DELETE FROM chunks')
            else:
                for ids, placeholders in self._batches(deleted_ids):
                    db.execute(f'DELETE FROM chunks WHERE chunk_id IN ({placeholders})', ids)
            db.executemany('''
                INSERT INTO parents (parent_id, work_id, source_path, title, author, edition, block_type, parent_text)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(parent_id) DO UPDATE SET work_id=excluded.work_id, source_path=excluded.source_path,
                    title=excluded.title, author=excluded.author, edition=excluded.edition,
                    block_type=excluded.block_type, parent_text=excluded.parent_text
            ''', parents.values())
            db.executemany('''
                INSERT INTO chunks (chunk_id, parent_id, block_order, source_path) VALUES (?, ?, ?, ?)
                ON CONFLICT(chunk_id) DO UPDATE SET parent_id=excluded.parent_id,
                    source_path=excluded.source_path, block_order=excluded.block_order
            ''', mappings.values())
            db.execute('DELETE FROM parents WHERE NOT EXISTS '
                       '(SELECT 1 FROM chunks WHERE parent_id = parents.parent_id)')

    def get(self, parent_id):
        if not self.path.is_file():
            return None
        with closing(self._connect()) as db:
            db.row_factory = sqlite3.Row
            if not self._has_table(db, 'parents'):
                return None
            row = db.execute('SELECT * FROM parents WHERE parent_id = ?', (parent_id,)).fetchone()
            return dict(row) if row else None

    def resolve_parents(self, chunk_ids):
        """Return ``{chunk_id: (parent_id, parent_text, work_id)}`` for known children."""
        if not self.path.is_file():
            return {}
        parents = {}
        with closing(self._connect()) as db, db:
            db.execute('BEGIN')  # Use a single snapshot across all batches.
            legacy = not self._has_table(db, 'chunks')
            table = 'chunk_parents' if legacy else 'chunks'
            work = 'COALESCE(c.work_id, p.work_id)' if legacy else 'p.work_id'
            if legacy and not self._has_table(db, table):
                return parents
            for ids, placeholders in self._batches(chunk_ids):
                rows = db.execute(f'''
                    SELECT c.chunk_id, p.parent_id, p.parent_text, {work}
                    FROM {table} c JOIN parents p ON c.parent_id = p.parent_id
                    WHERE c.chunk_id IN ({placeholders})
                ''', ids)
                parents.update((chunk_id, (parent_id, text, work_id)) for chunk_id, parent_id, text, work_id in rows)
        return parents

    def stats(self):
        """Return aggregate counts of stored parents, child mappings, and distinct works."""
        if not self.path.is_file():
            return {'parents': 0, 'chunks': 0, 'works': 0}
        with closing(self._connect()) as db:
            if not self._has_table(db, 'parents'):
                return {'parents': 0, 'chunks': 0, 'works': 0}
            parents_count = db.execute('SELECT COUNT(*) FROM parents').fetchone()[0]
            works_count = db.execute(
                "SELECT COUNT(DISTINCT COALESCE(NULLIF(work_id, ''), source_path)) FROM parents"
            ).fetchone()[0]
            chunk_table = 'chunks' if self._has_table(db, 'chunks') else (
                'chunk_parents' if self._has_table(db, 'chunk_parents') else None
            )
            chunks_count = db.execute(f'SELECT COUNT(*) FROM {chunk_table}').fetchone()[0] if chunk_table else 0
            return {'parents': int(parents_count), 'chunks': int(chunks_count), 'works': int(works_count)}
