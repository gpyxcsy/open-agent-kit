"""CPU BGE embeddings and optional Cross-Encoder reranking."""
from hmac import compare_digest
import os
from typing import Annotated

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from mcp_hub.milvus_backend import BGE_MODEL, RERANK_MODEL, BGEEmbedder, BGEReranker

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
embed = BGEEmbedder()
rerank = BGEReranker()


class EmbeddingsRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    input: list[str] = Field(min_length=1, max_length=32)
    model: str = BGE_MODEL


class RerankRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    query: str = Field(min_length=1, max_length=8000)
    documents: list[Annotated[str, Field(min_length=1, max_length=32000)]] = Field(min_length=1, max_length=64)
    model: str = RERANK_MODEL


def _rerank_enabled():
    return os.getenv('BGE_ENABLE_RERANK', '0').strip().lower() in {'1', 'true', 'yes', 'on'}


def _auth(request):
    token = os.environ.get('BGE_TOKEN')
    if not token or not compare_digest(request.headers.get('authorization', '').encode(), ('Bearer ' + token).encode()):
        raise HTTPException(403, 'Invalid credentials')


@app.get('/healthz')
def health():
    models = [BGE_MODEL, RERANK_MODEL] if _rerank_enabled() else [BGE_MODEL]
    return {'status': 'ok', 'models': models}


@app.post('/v1/embeddings')
def embeddings(body: EmbeddingsRequest, request: Request):
    _auth(request)
    if body.model != BGE_MODEL or any(not text or len(text) > 32000 for text in body.input):
        raise HTTPException(422, 'Invalid embedding input')
    values = embed(body.input)
    return {'object': 'list', 'model': BGE_MODEL, 'data': [
        {'index': index, 'object': 'embedding', 'embedding': value} for index, value in enumerate(values)]}


@app.post('/v1/rerank')
def rerank_documents(body: RerankRequest, request: Request):
    _auth(request)
    if body.model != RERANK_MODEL:
        raise HTTPException(422, 'Invalid rerank model')
    if not _rerank_enabled():
        raise HTTPException(503, 'Reranker disabled')
    try:
        scores = rerank(body.query, body.documents)
    except (OSError, RuntimeError, ValueError) as exc:
        raise HTTPException(503, 'Reranker unavailable') from exc
    return {'model': RERANK_MODEL, 'results': [
        {'index': index, 'score': score} for index, score in enumerate(scores)]}
