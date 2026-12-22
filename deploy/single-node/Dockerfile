FROM python:3.12-slim

ARG PIP_INDEX_URL=https://pypi.org/simple
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app \
    OAK_DATA_DIR=/data

# Core runtime dependencies matching requirements.txt + python-multipart for file uploads.
RUN pip install --no-cache-dir --index-url "${PIP_INDEX_URL}" \
    'fastapi>=0.115,<1' \
    'pydantic>=2,<3' \
    'uvicorn>=0.34,<1' \
    'httpx>=0.28,<1' \
    'PyYAML>=6,<7' \
    'jsonschema>=4.17.3,<5' \
    'zstandard>=0.23,<1' \
    'pypdf>=5,<8' \
    'tokenizers>=0.20,<1' \
    'python-multipart>=0.0.9,<1' \
    'pymilvus>=2.5,<2.6' && \
    mkdir -p /data && chown 65532:65532 /data

COPY oak_gateway ./oak_gateway
COPY mcp_hub ./mcp_hub
COPY admin_panel ./admin_panel
COPY pipelines ./pipelines
COPY deploy/enterprise-feishu ./deploy/enterprise-feishu
COPY deploy/single-node/run_mcp_core.py ./run_mcp_core.py

USER 65532:65532
