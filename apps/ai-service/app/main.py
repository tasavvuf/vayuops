from fastapi import FastAPI

from app import __version__

app = FastAPI(
    title="VayuOps AI Service",
    version=__version__,
    description="Ingestion, risk scoring, SOP retrieval, and agent runtime for VayuOps.",
)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "vayuops-ai-service", "version": __version__}
