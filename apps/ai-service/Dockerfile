# Build from the repo root: docker build -f apps/ai-service/Dockerfile .
FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY apps/ai-service/pyproject.toml apps/ai-service/uv.lock apps/ai-service/.python-version /app/apps/ai-service/
RUN cd /app/apps/ai-service && uv sync --frozen --no-dev

COPY apps/ai-service/app /app/apps/ai-service/app
COPY apps/ai-service/artifacts /app/apps/ai-service/artifacts
COPY sample_data /app/sample_data

WORKDIR /app/apps/ai-service
EXPOSE 8000

# Respect PORT when a host injects it (Render sets PORT for Docker services).
CMD ["sh", "-c", ".venv/bin/uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
