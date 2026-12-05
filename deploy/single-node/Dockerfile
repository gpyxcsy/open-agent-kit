FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 OAK_DATA_DIR=/data
RUN pip install --no-cache-dir 'fastapi>=0.115,<1' 'uvicorn>=0.34,<1' && mkdir -p /data && chown 65532:65532 /data
COPY mcp_hub ./mcp_hub
COPY admin_panel ./admin_panel
COPY pipelines ./pipelines
USER 65532:65532
