FROM python:3.12-slim AS base
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1

FROM base AS bge
ARG PIP_INDEX_URL=https://pypi.org/simple
ARG TORCH_CPU_INDEX_URL=https://download.pytorch.org/whl/cpu
RUN pip install --no-cache-dir --index-url "$TORCH_CPU_INDEX_URL" 'torch>=2.6,<3' && \
    pip install --no-cache-dir --index-url "$PIP_INDEX_URL" 'fastapi>=0.115,<1' 'uvicorn>=0.34,<1' 'sentence-transformers>=4,<6'
COPY mcp_hub ./mcp_hub
COPY admin_panel ./admin_panel
COPY deploy/vm1-data/bge_service.py deploy/vm1-data/mem0_service.py ./
ENV HF_HOME=/model HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2 MKL_NUM_THREADS=2 BGE_ENABLE_RERANK=0
CMD ["uvicorn", "bge_service:app", "--host", "0.0.0.0", "--port", "8080", "--no-access-log"]

FROM base AS mem0
ARG PIP_INDEX_URL=https://pypi.org/simple
RUN pip install --no-cache-dir --index-url "$PIP_INDEX_URL" 'fastapi>=0.115,<1' 'uvicorn>=0.34,<1' 'pymilvus>=2.5,<2.6'
COPY mcp_hub ./mcp_hub
COPY admin_panel ./admin_panel
COPY deploy/vm1-data/bge_service.py deploy/vm1-data/mem0_service.py ./
CMD ["uvicorn", "mem0_service:app", "--host", "0.0.0.0", "--port", "8080", "--no-access-log"]
