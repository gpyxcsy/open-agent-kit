"""Private Mem0-compatible inference-free persistence over the dedicated Milvus collection."""
from hmac import compare_digest
import os
from threading import RLock
from typing import Literal
import hashlib
from dataclasses import replace

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from mcp_hub.mem0_adapter import SQLiteMemoryAdapter
from mcp_hub.mcp_server import data_dir
from mcp_hub.milvus_backend import MilvusBackend
from mcp_hub.rag_mem_service import MEMORY_COLLECTION
from mcp_hub.retention import MemoryItem
from mcp_hub.security import safe_identifier, unsafe_reason

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
lock = RLock()
backend = None
records = None


def connections():
    global backend, records
    with lock:
        if backend is None:
            backend = MilvusBackend.from_env()
        if records is None:
            root = data_dir()
            root.mkdir(parents=True, exist_ok=True)
            records = SQLiteMemoryAdapter(root / 'mem0-index.sqlite')
        return backend, records


class Metadata(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    owner: str
    local_id: str
    zone: str


class Add(BaseModel):
    content: str = Field(min_length=1, max_length=32000)
    user_id: str
    infer: Literal[False]
    metadata: Metadata


class Query(BaseModel):
    query: str = Field(min_length=1, max_length=32000)
    user_id: str
    limit: int = Field(ge=1, le=75)


class Update(BaseModel):
    content: str = Field(min_length=1, max_length=32000)


def auth(request):
    token = os.environ.get('MEM0_TOKEN')
    if not token or not compare_digest(request.headers.get('authorization', '').encode(), ('Bearer ' + token).encode()):
        raise HTTPException(403, 'Invalid credentials')


def row(item, score=None):
    local_id, zone = item.zone[:32], item.zone[32:]
    result = {'id': item.memory_id, 'memory': item.content,
              'metadata': {'owner': item.user_id, 'local_id': local_id, 'zone': zone}}
    if score is not None:
        result['score'] = score
    return result


def item_for(user_id, local_id, zone, content):
    for value in (user_id, local_id, zone):
        safe_identifier(value)
    if len(local_id) != 32 or len(zone) > 96 or unsafe_reason(content):
        raise ValueError('invalid_memory')
    item = MemoryItem.create(user_id, local_id + zone, content)
    return replace(item, memory_id=hashlib.sha256(f'{user_id}:{local_id}:{zone}'.encode()).hexdigest())


def write_item(vector, metadata, item):
    vector.upsert_memory(item.user_id, [{'id': item.memory_id, 'source': item.memory_id, 'text': item.content}])
    metadata.upsert(item)
    return row(item)


def lookup(metadata, remote_id):
    safe_identifier(remote_id)
    # Remote IDs have no model-derived ownership. Authenticate the service caller first.
    if len(remote_id) != 64:
        raise HTTPException(404, 'Memory not found')
    with metadata._lock:
        found = metadata._db.execute('SELECT payload FROM memories WHERE id=?', (remote_id,)).fetchone()
    if not found:
        raise HTTPException(404, 'Memory not found')
    return metadata._decode(found[0])


@app.exception_handler(ValueError)
async def invalid(_, __):
    from fastapi.responses import JSONResponse
    return JSONResponse({'detail': 'Invalid memory request'}, status_code=422)


@app.get('/healthz')
def health():
    return {'status': 'ok'}


@app.get('/memories')
def get_all(request: Request, user_id: str, limit: int = 1000):
    auth(request)
    _, metadata = connections()
    return {'results': [row(item) for item in metadata.list_items(user_id)[:max(1, min(limit, 1000))]]}


@app.post('/memories')
def add(body: Add, request: Request):
    auth(request)
    if body.user_id != body.metadata.owner:
        raise HTTPException(403, 'Owner mismatch')
    item = item_for(body.user_id, body.metadata.local_id, body.metadata.zone, body.content)
    with lock:
        vector, metadata = connections()
        existing = metadata.list_items(body.user_id, item.zone)
        if existing:
            return {'results': [row(existing[0])]}
        return {'results': [write_item(vector, metadata, item)]}


@app.post('/search')
def search(body: Query, request: Request):
    auth(request)
    vector, metadata = connections()
    items = {item.memory_id: item for item in metadata.list_items(body.user_id)}
    hits = vector.search(MEMORY_COLLECTION, body.query, user_id=body.user_id, limit=body.limit)
    return {'results': [row(items[hit.source], hit.score) for hit in hits if hit.source in items]}


@app.delete('/memories/{remote_id}')
def delete(remote_id: str, request: Request):
    auth(request)
    with lock:
        vector, metadata = connections()
        item = lookup(metadata, remote_id)
        vector.delete_memory(item.user_id, [item.memory_id])
        return {'deleted': bool(metadata.delete_ids(item.user_id, [item.memory_id]))}


@app.put('/memories/{remote_id}')
def update(remote_id: str, body: Update, request: Request):
    auth(request)
    with lock:
        vector, metadata = connections()
        item = lookup(metadata, remote_id)
        fields = row(item)['metadata']
        fresh = item_for(item.user_id, fields['local_id'], fields['zone'], body.content)
        fresh = replace(item, content=fresh.content, content_hash=fresh.content_hash)
        vector.upsert_memory(item.user_id, [{'id': item.memory_id, 'source': item.memory_id, 'text': fresh.content}])
        with metadata._lock, metadata._db:
            metadata._db.execute('UPDATE memories SET digest=?,payload=? WHERE id=?',
                                 (fresh.content_hash, metadata._encode(fresh), item.memory_id))
        return row(fresh)
