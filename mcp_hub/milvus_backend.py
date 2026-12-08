"""Dedicated Milvus collections and interchangeable BGE retrieval models."""
from collections import Counter
from contextlib import closing
from dataclasses import replace
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import sys
from threading import Lock
from urllib.parse import urlsplit, urlunsplit
from urllib.request import Request, urlopen

from .context_cache import Evidence
from .parent_store import PARENT_STORE_FILENAME, ParentStore
from .rag_mem_service import DOCS_COLLECTION, MEMORY_COLLECTION, PHILOSOPHY_COLLECTION
from .security import canonical, safe_identifier, unsafe_reason

DOCS_HYBRID_COLLECTION = 'kb_docs_hybrid_v1'
BGE_MODEL = 'BAAI/bge-small-zh-v1.5'
RERANK_MODEL = 'BAAI/bge-reranker-v2-m3'
VECTOR_DIM = 512
_RRF_K = 60
_MAX_RERANK_BATCH = 64
_MAX_PER_WORK = 2
_DUPLICATE_PREFIX = 80
_DUPLICATE_OVERLAP = .80
_CITATION_HEADER = re.compile(
    r'^\[出处\s*[:：][^\n]*\]\s*\n\[[^\n]*\]\s*\n'
    r'|^\[来源：[^\n]*\]\n(?:\[(?:编者按|脚注|评论)\]\n)?'
)
_CODE = re.compile(r'(?<![a-z0-9-])[a-z0-9]+(?:-[a-z0-9]+)+(?![a-z0-9-])', re.I | re.ASCII)
_WORD = re.compile(r'[a-z0-9]+(?:[._-][a-z0-9]+)*|[\u3400-\u9fff]+')
_BM25_ANALYZER = {'tokenizer': 'jieba', 'filter': ['lowercase', {'type': 'regex', 'expr': r'[\p{Han}a-z0-9]'}]}


def _bm25_text(text):
    # Jieba may split unknown IDs on hyphens. Index a reversible alphanumeric
    # alias alongside each original code, and apply the same expansion to queries.
    codes = dict.fromkeys(match.casefold() for match in _CODE.findall(canonical(text)) if len(match) <= 128)
    return ' '.join([text, *('oakid' + code.encode().hex() for code in codes)]) if codes else text


def _scores(values, expected):
    scores = [float(value) for value in values]
    if len(scores) != expected or any(not math.isfinite(score) or not 0 <= score <= 1 for score in scores):
        raise ValueError('invalid_rerank_scores')
    return scores


class BGEEmbedder:
    def __init__(self, model=BGE_MODEL):
        self.model = model
        self._encoder = None
        self._lock = Lock()

    def __call__(self, texts):
        with self._lock:
            if self._encoder is None:
                from sentence_transformers import SentenceTransformer
                self._encoder = SentenceTransformer(self.model, device='cpu', trust_remote_code=False)
            return self._encoder.encode(list(texts), normalize_embeddings=True).tolist()


class BGEReranker:
    def __init__(self):
        self._encoder = None
        self._activation = None
        self._lock = Lock()

    def __call__(self, query, texts):
        pairs = [(query, text) for text in texts]
        if not pairs:
            return []
        with self._lock:
            if self._encoder is None:
                from sentence_transformers import CrossEncoder
                from torch import nn
                self._activation = nn.Sigmoid()
                self._encoder = CrossEncoder(RERANK_MODEL, local_files_only=True, max_length=512, device='cpu')
            scores = self._encoder.predict(pairs, batch_size=4, activation_fn=self._activation, show_progress_bar=False)
        return _scores(scores, len(pairs))


def _post(url, token, timeout, payload):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    with urlopen(Request(url, data=json.dumps(payload).encode(), headers=headers), timeout=timeout) as response:
        return json.load(response)


class HTTPEmbedder:
    def __init__(self, url, token=None, *, timeout=30):
        self.url, self.token, self.timeout = url, token, timeout

    def __call__(self, texts):
        body = _post(self.url, self.token, self.timeout, {'input': list(texts)})
        return [row['embedding'] for row in sorted(body['data'], key=lambda item: item['index'])]


class HTTPReranker:
    def __init__(self, url, token=None, *, timeout=60):
        self.url, self.token, self.timeout = url, token, timeout

    def __call__(self, query, texts):
        texts = list(texts)
        scores = []
        for offset in range(0, len(texts), _MAX_RERANK_BATCH):
            batch = texts[offset:offset + _MAX_RERANK_BATCH]
            body = _post(self.url, self.token, self.timeout,
                         {'query': query[:8000], 'documents': [text[:32000] for text in batch]})
            by_index = {}
            for row in body['results']:
                index, score = row['index'], row['score']
                if type(index) is not int or not 0 <= index < len(batch) or index in by_index:
                    raise ValueError('invalid_rerank_indices')
                if type(score) not in (int, float):
                    raise ValueError('invalid_rerank_scores')
                by_index[index] = score
            if len(by_index) != len(batch):
                raise ValueError('invalid_rerank_indices')
            scores.extend(_scores((by_index[index] for index in range(len(batch))), len(batch)))
        return scores


def normalize_evidence_text(text):
    """Compare bodies independently of edition and citation headers."""
    body = _CITATION_HEADER.sub('', text, count=1)
    return ''.join(char for char in canonical(body or text).casefold() if char.isalnum())


def evidence_shingles(normalized):
    return Counter(normalized[i:i+3] for i in range(len(normalized) - 2))


def is_duplicate_evidence(left, left_shingles, right, right_shingles):
    if not left or not right:
        return False
    if left == right or (len(left) >= _DUPLICATE_PREFIX and left[:_DUPLICATE_PREFIX] == right[:_DUPLICATE_PREFIX]):
        return True
    longer = max(len(left), len(right)) - 2
    shorter = min(len(left), len(right)) - 2
    return shorter > _DUPLICATE_OVERLAP * longer and longer > 0 and (
        (left_shingles & right_shingles).total() > _DUPLICATE_OVERLAP * longer)


def evidence_work_key(item):
    if item.work_id:
        return ('work', item.work_id)
    return ('source', canonical(item.source).casefold().replace('\\', '/'))


def _text_signature(text):
    normalized = normalize_evidence_text(text)
    return normalized, evidence_shingles(normalized)


def _select_evidence(candidates, mappings, limit):
    selected, deferred = [], []
    accepted = []
    parent_ids, work_counts = set(), Counter()
    # Accept only the best-ranked representative before applying the work quota.
    for child in candidates:
        if len(selected) == limit:
            break
        item = child
        if parent := mappings.get(child.chunk_id):
            parent_id, parent_text, work_id = parent
            if isinstance(parent_text, str) and parent_text.strip() and not unsafe_reason(parent_text):
                item = replace(child, text=parent_text, parent_id=parent_id, work_id=work_id or child.work_id)
        if item.parent_id and item.parent_id in parent_ids:
            continue
        child_signature = _text_signature(child.text)
        context_signature = child_signature if item.text == child.text else _text_signature(item.text)
        if any(is_duplicate_evidence(*child_signature, *prior_child) or
               is_duplicate_evidence(*context_signature, *prior_context) for prior_child, prior_context in accepted):
            continue
        accepted.append((child_signature, context_signature))
        if item.parent_id:
            parent_ids.add(item.parent_id)
        source = ('source', canonical(item.source).casefold().replace('\\', '/'))
        works = {source, evidence_work_key(item)}
        if all(work_counts[work] < _MAX_PER_WORK for work in works):
            selected.append(item)
            work_counts.update(works)
        else:
            deferred.append(item)
    return selected + deferred[:limit - len(selected)]


class MilvusBackend:
    def __init__(self, client, embed, *, dimension=VECTOR_DIM, docs_collection=None, rerank=None,
                 candidate_multiplier=3, parent_store=None, data_root=None, min_rerank_candidates=12):
        self.client, self.embed, self.dimension = client, embed, dimension
        self.docs_collection = safe_identifier(docs_collection or os.getenv('OAK_DOCS_COLLECTION') or DOCS_COLLECTION)
        if self.docs_collection == MEMORY_COLLECTION or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', self.docs_collection):
            raise ValueError('invalid_docs_collection')
        if type(candidate_multiplier) is not int or candidate_multiplier < 1:
            raise ValueError('invalid_candidate_multiplier')
        self.rerank, self.candidate_multiplier = rerank, candidate_multiplier
        self.min_rerank_candidates = min_rerank_candidates
        self.parent_store = parent_store
        root = Path(data_root) if data_root is not None else Path(os.getenv('OAK_DATA_DIR', 'data'))
        self.parent_store_path = root.resolve() / PARENT_STORE_FILENAME
        self._known = {}
        self._lock = Lock()

    @classmethod
    def from_env(cls, *, docs_collection=None, token=None, parent_store=None, data_root=None):
        from pymilvus import MilvusClient
        try:
            multiplier = int(os.getenv('OAK_CANDIDATE_MULTIPLIER', '2'))
        except ValueError as exc:
            raise ValueError('invalid_candidate_multiplier') from exc
        if multiplier < 1:
            raise ValueError('invalid_candidate_multiplier')
        token = token or os.getenv('MILVUS_TOKEN')
        client = MilvusClient(uri=os.environ['MILVUS_URI'], **({'token': token} if token else {}))
        bge_url = os.getenv('BGE_EMBEDDINGS_URL')
        bge_token = os.getenv('BGE_TOKEN')
        embed = HTTPEmbedder(bge_url, bge_token) if bge_url else BGEEmbedder()
        rerank_url = os.getenv('BGE_RERANK_URL')
        if rerank_url is None and bge_url:
            parts = urlsplit(bge_url)
            rerank_url = urlunsplit(parts._replace(path='/v1/rerank', query='', fragment=''))
        return cls(client, embed, docs_collection=docs_collection, parent_store=parent_store, data_root=data_root,
                   candidate_multiplier=multiplier, min_rerank_candidates=10,
                   rerank=HTTPReranker(rerank_url, bge_token) if rerank_url else None)

    def _validate(self, collection, owner):
        if collection == self.docs_collection and owner is None:
            return
        if self.docs_collection == PHILOSOPHY_COLLECTION:
            raise ValueError('invalid_collection_or_owner')
        if collection == DOCS_COLLECTION and owner is None:
            return
        if collection == MEMORY_COLLECTION and owner is not None:
            safe_identifier(owner)
            return
        raise ValueError('invalid_collection_or_owner')

    def _create_docs(self, collection):
        from pymilvus import DataType, Function, FunctionType, MilvusClient
        schema = MilvusClient.create_schema(auto_id=False, enable_dynamic_field=False)
        schema.add_field('id', DataType.VARCHAR, is_primary=True, max_length=128)
        schema.add_field('text', DataType.VARCHAR, max_length=65535, enable_analyzer=True, analyzer_params=_BM25_ANALYZER)
        schema.add_field('raw_text', DataType.VARCHAR, max_length=65535)
        schema.add_field('source', DataType.VARCHAR, max_length=4096)
        if collection == PHILOSOPHY_COLLECTION:
            schema.add_field('parent_id', DataType.VARCHAR, max_length=32, nullable=True)
            schema.add_field('work_id', DataType.VARCHAR, max_length=64, nullable=True)
        schema.add_field('dense_vector', DataType.FLOAT_VECTOR, dim=self.dimension)
        schema.add_field('sparse_vector', DataType.SPARSE_FLOAT_VECTOR)
        schema.add_function(Function(name='text_bm25', function_type=FunctionType.BM25,
                                     input_field_names=['text'], output_field_names=['sparse_vector']))
        indexes = MilvusClient.prepare_index_params()
        indexes.add_index(field_name='dense_vector', index_type='HNSW', metric_type='IP', params={'M': 16, 'efConstruction': 128})
        indexes.add_index(field_name='sparse_vector', index_type='SPARSE_INVERTED_INDEX', metric_type='BM25',
                          params={'inverted_index_algo': 'DAAT_MAXSCORE'})
        self.client.create_collection(collection_name=collection, schema=schema, index_params=indexes, consistency_level='Strong')

    def _ensure(self, collection):
        with self._lock:
            if collection in self._known:
                return self._known[collection]
            fields = set()
            if hasattr(self.client, 'has_collection'):
                if not self.client.has_collection(collection_name=collection):
                    try:
                        if collection == MEMORY_COLLECTION:
                            self.client.create_collection(collection_name=collection, dimension=self.dimension,
                                                          id_type='string', max_length=128, metric_type='COSINE',
                                                          auto_id=False, enable_dynamic_field=True,
                                                          consistency_level='Strong')
                        else:
                            self._create_docs(collection)
                            fields = {'dense_vector', 'sparse_vector', 'raw_text'}
                            if collection == PHILOSOPHY_COLLECTION:
                                fields.update(('parent_id', 'work_id'))
                    except Exception:
                        if not self.client.has_collection(collection_name=collection):
                            raise
                if collection != MEMORY_COLLECTION and not fields and hasattr(self.client, 'describe_collection'):
                    desc = self.client.describe_collection(collection_name=collection)
                    fields = {field['name'] for field in desc['fields']}
            self._known[collection] = fields
            return fields

    def search(self, collection, query, *, user_id=None, limit=5):
        self._validate(collection, user_id)
        if limit <= 0:
            return []
        schema = self._ensure(collection)
        hybrid = 'sparse_vector' in schema
        raw_text = 'raw_text' in schema
        fields = ['text', 'source'] + (['raw_text'] if raw_text else []) + (['user_id'] if user_id is not None else [])
        if user_id is None and collection == PHILOSOPHY_COLLECTION:
            fields.extend(key for key in ('parent_id', 'work_id') if key in schema)
        filters = {} if user_id is None else {'filter': f'user_id == {json.dumps(user_id)}'}
        vector, = self.embed([query])
        dense_field = 'dense_vector' if 'dense_vector' in schema or hybrid else 'vector'
        if hybrid:
            from pymilvus import AnnSearchRequest, RRFRanker
            reqs = [AnnSearchRequest([vector], dense_field, {'metric_type': 'IP', 'params': {'ef': max(64, limit)}}, limit),
                    AnnSearchRequest([_bm25_text(query) if raw_text else query], 'sparse_vector', {'metric_type': 'BM25'}, limit)]
            rows, = self.client.hybrid_search(collection_name=collection, reqs=reqs, ranker=RRFRanker(k=_RRF_K),
                                             limit=limit, output_fields=fields)
        else:
            search_options = {'anns_field': dense_field} if dense_field != 'vector' else {}
            # Omit metric for a non-legacy field and let its existing index determine it.
            if dense_field == 'vector':
                search_options['search_params'] = {'metric_type': 'COSINE'}
            rows, = self.client.search(collection_name=collection, data=[vector], limit=limit,
                                       output_fields=fields, **search_options, **filters)
        evidence = []
        for row in rows:
            entity = row.get('entity', {})
            if user_id is not None and entity.get('user_id') != user_id:
                continue
            text = entity.get('raw_text', entity.get('text'))
            score = float(row['distance'])
            if math.isfinite(score) and isinstance(text, str) and text:
                if hybrid:
                    score *= (_RRF_K + 1) / 2  # Two rank-1 matches are the theoretical maximum.
                # Preserve the existing namespace for ordinary document deployments.
                namespace = collection if user_id is not None or collection == PHILOSOPHY_COLLECTION else DOCS_COLLECTION
                chunk_id = str(row['id'])
                evidence.append(Evidence(entity.get('source') or chunk_id, text, max(0., min(1., score)), namespace,
                                         chunk_id=chunk_id if user_id is None else None,
                                         parent_id=entity.get('parent_id') if user_id is None else None,
                                         work_id=entity.get('work_id') if user_id is None else None))
        return evidence

    def retrieve_docs(self, query, limit):
        if limit <= 0:
            return []
        minimum = self.min_rerank_candidates if self.rerank else 25
        candidate_cap = max(minimum, limit * self.candidate_multiplier)
        candidates = self.search(self.docs_collection, query, limit=candidate_cap)
        if self.rerank and candidates:
            try:
                scores = _scores(self.rerank(query, [item.text for item in candidates]), len(candidates))
            except Exception as exc:
                print(f'Warning: rerank unavailable ({type(exc).__name__}); using Milvus order', file=sys.stderr)
            else:
                candidates = sorted((replace(item, score=score) for item, score in zip(candidates, scores, strict=True)),
                                    key=lambda item: -item.score)
        else:
            candidates = sorted(candidates, key=lambda item: -item.score)
        return _select_evidence(candidates, self._resolve_parents(candidates), limit)

    def _resolve_parents(self, candidates):
        chunk_ids = [item.chunk_id for item in candidates if item.chunk_id is not None]
        if not chunk_ids:
            return {}
        # The automatically discovered sidecar belongs to the dedicated philosophy index.
        store = self.parent_store
        if store is None and self.docs_collection == PHILOSOPHY_COLLECTION and self.parent_store_path.is_file():
            store = ParentStore(self.parent_store_path, read_only=True)
        if store is None:
            return {}
        try:
            return store.resolve_parents(chunk_ids)
        except sqlite3.Error as exc:
            print(f'Warning: parent context unavailable ({type(exc).__name__}); using indexed chunks', file=sys.stderr)
            return {}

    def upsert_docs(self, chunks):
        self._upsert(self.docs_collection, chunks, None)

    def upsert_memory(self, user_id, chunks):
        self._upsert(MEMORY_COLLECTION, chunks, user_id)

    def _upsert(self, collection, chunks, owner):
        self._validate(collection, owner)
        chunks = list(chunks)
        if not chunks:
            return
        schema = self._ensure(collection)
        dense_field = 'dense_vector' if {'dense_vector', 'sparse_vector'} & schema else 'vector'
        for offset in range(0, len(chunks), 32):
            batch = chunks[offset:offset + 32]
            vectors = self.embed([chunk['text'] for chunk in batch])
            data = []
            for chunk, vector in zip(batch, vectors, strict=True):
                text = chunk['text']
                row = {'id': safe_identifier(chunk['id']), 'text': text, 'source': chunk['source'], dense_field: vector}
                if 'raw_text' in schema:
                    row.update(text=_bm25_text(text), raw_text=text)
                if owner is not None:
                    row.update(id=self._memory_id(owner, row['id']), user_id=owner)
                elif collection == PHILOSOPHY_COLLECTION:
                    for key in ('parent_id', 'work_id'):
                        if key in schema and key in chunk:
                            row[key] = safe_identifier(chunk[key])
                data.append(row)
            self.client.upsert(collection_name=collection, data=data)

    @staticmethod
    def _memory_id(owner, raw_id):
        import hashlib
        return hashlib.sha256(f'{safe_identifier(owner)}:{safe_identifier(raw_id)}'.encode()).hexdigest()

    def delete_memory(self, owner, ids):
        if ids:
            self._validate(MEMORY_COLLECTION, owner)
            self._ensure(MEMORY_COLLECTION)
            self.client.delete(collection_name=MEMORY_COLLECTION, ids=[self._memory_id(owner, item) for item in ids])

    def delete_docs(self, ids):
        if ids:
            self._ensure(self.docs_collection)
            self.client.delete(collection_name=self.docs_collection, ids=[safe_identifier(item) for item in ids])


def _lexical_tokens(text):
    for word in _WORD.findall(canonical(text).casefold()):
        if '\u3400' <= word[0] <= '\u9fff':
            yield from (word[i:i+2] for i in range(max(1, len(word)-1)))
        else:
            yield word


class SQLiteDocumentBackend:
    """Model-free BM25 and term-coverage fusion over the existing SQLite store."""
    def __init__(self, path):
        self.path = path
        with closing(sqlite3.connect(path, timeout=15)) as db, db:
            db.execute('PRAGMA journal_mode=WAL')
            db.execute('CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, source TEXT NOT NULL, text TEXT NOT NULL)')

    def upsert_docs(self, chunks):
        with closing(sqlite3.connect(self.path, timeout=15)) as db, db:
            db.executemany('INSERT INTO documents VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET source=excluded.source,text=excluded.text',
                           ((chunk['id'], chunk['source'], chunk['text']) for chunk in chunks))

    def delete_docs(self, ids):
        with closing(sqlite3.connect(self.path, timeout=15)) as db, db:
            db.executemany('DELETE FROM documents WHERE id=?', ((item,) for item in ids))

    def retrieve_docs(self, query, limit):
        query_terms = set(_lexical_tokens(query))
        if not query_terms or limit <= 0:
            return []
        df, total, count, hits = Counter(), 0, 0, []
        with closing(sqlite3.connect(self.path, timeout=15)) as db:
            for doc_id, source, text in db.execute('SELECT id,source,text FROM documents'):
                tokens = Counter(_lexical_tokens(text))
                length = tokens.total()
                total += length
                count += 1
                matching = {word: tokens[word] for word in query_terms if tokens[word]}
                if matching:
                    df.update(matching.keys())
                    hits.append((doc_id, source, text, matching, length))
        if not hits:
            return []
        average = total / count
        idf = {word: math.log1p((count - freq + .5) / (freq + .5)) for word, freq in df.items()}
        coverage = {hit[0]: len(hit[3]) / len(query_terms) for hit in hits}
        bm25 = {doc_id: sum(idf[word] * freq * 2.2 / (freq + 1.2 * (.25 + .75 * length / average))
                           for word, freq in matching.items())
                for doc_id, _, _, matching, length in hits}
        bm25_rank = {key: rank for rank, key in enumerate(sorted(bm25, key=lambda key: (-bm25[key], key)), 1)}
        unique_coverage = sorted(set(coverage.values()), reverse=True)
        lexical_rank = {value: rank for rank, value in enumerate(unique_coverage, 1)}
        fused = {key: 1 / (_RRF_K + bm25_rank[key]) + 1 / (_RRF_K + lexical_rank[coverage[key]]) for key in coverage}
        ranked = sorted(hits, key=lambda hit: (-fused[hit[0]], hit[1], hit[0]))[:limit]
        # Term coverage bounds confidence, so one generic term cannot satisfy a long query.
        return [Evidence(source, text, min(coverage[key], fused[key] * (_RRF_K + 1) / 2), DOCS_COLLECTION)
                for key, source, text, _, _ in ranked]
