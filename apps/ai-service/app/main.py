"""VayuOps AI service: ingestion and risk prediction endpoints."""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Annotated

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import JSONResponse

from app import __version__
from app.agent.checkpointer import open_checkpointer
from app.agent.graph import SopSearchService
from app.agent.routes import router as agent_router
from app.agent.service import AgentService
from app.config import Settings, get_settings
from app.ingestion.http import UpstreamError
from app.ingestion.service import ingest_open_hazards, ingest_weather_for_sites
from app.llm.client import LLMClient, build_llm_client
from app.ml.predictor import RiskPredictor
from app.ml.service import load_site_window, persist_prediction
from app.rag.embeddings import EmbeddingModelError, get_embedder
from app.rag.ingestion.pdf_parser import PdfExtractionError
from app.rag.reranker import RerankerUnavailableError, get_reranker
from app.rag.service import (
    RagService,
    UnsupportedMediaTypeError,
    UploadTooLargeError,
    WorkspaceNotFoundError,
)
from app.schemas import (
    HazardOut,
    HealthResponse,
    IngestHazardsRequest,
    IngestHazardsResponse,
    IngestWeatherRequest,
    IngestWeatherResponse,
    PredictRequest,
    PredictResponse,
    RagDocumentOut,
    RagIngestResponse,
    RagSearchRequest,
    RagSearchResponse,
    RiskPredictionOut,
    SiteCreate,
    SiteOut,
    SiteSeedResponse,
    WeatherSnapshotOut,
)
from app.seed import ensure_seed_sites, seed_sites
from app.store import Store, create_store

logger = logging.getLogger(__name__)


def _store(request: Request) -> Store:
    store: Store | None = getattr(request.app.state, "store", None)
    if store is None:
        raise HTTPException(status_code=503, detail="service is still starting")
    return store


def _rag_service(request: Request) -> RagService:
    store = _store(request)
    current: Settings = request.app.state.settings
    embedder = getattr(request.app.state, "embedder", None) or get_embedder(current)
    reranker = getattr(request.app.state, "reranker", None)
    return RagService(store, current, embedder, reranker=reranker)


class _LiveRagSearch:
    """Resolve RagService per call so lazily loaded or test-overridden embedders apply."""

    def __init__(self, app: FastAPI) -> None:
        self._app = app

    def search(
        self,
        *,
        workspace_slug: str,
        query: str,
        mode: str = "hybrid",
        limit: int = 5,
        use_reranker: bool = False,
    ) -> dict[str, object]:
        store: Store | None = getattr(self._app.state, "store", None)
        if store is None:
            raise HTTPException(status_code=503, detail="service is still starting")
        current: Settings = self._app.state.settings
        embedder = getattr(self._app.state, "embedder", None) or get_embedder(current)
        reranker = getattr(self._app.state, "reranker", None)
        return RagService(store, current, embedder, reranker=reranker).search(
            workspace_slug=workspace_slug,
            query=query,
            mode=mode,  # type: ignore[arg-type]
            limit=limit,
            use_reranker=use_reranker,
        )


def create_app(
    settings: Settings | None = None,
    *,
    llm_client: LLMClient | None = None,
    agent_rag: SopSearchService | None = None,
) -> FastAPI:
    cfg = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        logging.basicConfig(
            level=getattr(logging, cfg.log_level.upper(), logging.INFO),
            format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        )
        store = create_store(cfg)
        seeded = ensure_seed_sites(store, cfg) if cfg.auto_seed_sites else 0
        if seeded:
            logger.info("seeded %d operational sites", seeded)
        app.state.store = store
        predictor: RiskPredictor | None = None
        model_dir = cfg.resolved_model_dir()
        if RiskPredictor.artifacts_exist(model_dir):
            try:
                predictor = RiskPredictor.from_artifacts(model_dir)
                logger.info("loaded risk model %s from %s", predictor.model_version, model_dir)
            except Exception:
                logger.exception("failed to load risk model artifacts from %s", model_dir)
        else:
            logger.warning(
                "risk model artifacts not found in %s; /ml/predict will return 503",
                model_dir,
            )
        app.state.predictor = predictor
        # Both wrappers are lazy: no torch import or model load until a dense
        # search, ingest, or explicitly reranked request arrives.
        app.state.embedder = get_embedder(cfg)
        app.state.reranker = get_reranker(cfg)
        resolved_llm = llm_client or build_llm_client(cfg)
        app.state.llm_client = resolved_llm
        app.state.agent_service = None
        try:
            async with open_checkpointer(cfg) as checkpointer:
                app.state.agent_service = AgentService(
                    store=store,
                    settings=cfg,
                    rag=agent_rag or _LiveRagSearch(app),
                    llm=resolved_llm,
                    predictor=predictor,
                    checkpointer=checkpointer,
                )
                try:
                    yield
                finally:
                    app.state.agent_service = None
        finally:
            store.close()

    app = FastAPI(
        title="VayuOps AI Service",
        version=__version__,
        description="Ingestion, risk scoring, SOP retrieval, and agent runtime for VayuOps.",
        lifespan=lifespan,
    )
    app.state.settings = cfg

    @app.exception_handler(UpstreamError)
    async def _handle_upstream_error(_request: Request, exc: UpstreamError) -> JSONResponse:
        return JSONResponse(
            status_code=502,
            content={
                "detail": {
                    "error": "upstream_error",
                    "source": exc.source,
                    "message": exc.message,
                    "status_code": exc.status_code,
                }
            },
        )

    @app.get("/health", response_model=HealthResponse)
    def health(request: Request) -> HealthResponse:
        store = _store(request)
        predictor = getattr(request.app.state, "predictor", None)
        return HealthResponse(
            version=__version__,
            store=store.kind,  # type: ignore[arg-type]
            model_loaded=predictor is not None,
        )

    @app.get("/sites", response_model=list[SiteOut])
    def list_sites(request: Request) -> list[SiteOut]:
        return [SiteOut.model_validate(row) for row in _store(request).list_sites()]

    @app.post("/sites/seed", response_model=SiteSeedResponse)
    def seed_operational_sites(request: Request) -> SiteSeedResponse:
        store = _store(request)
        current: Settings = request.app.state.settings
        upserted = seed_sites(store, current.resolved_seed_sites_path())
        return SiteSeedResponse(upserted=upserted, total_sites=store.count_sites())

    @app.post("/sites", response_model=SiteOut, status_code=201)
    def create_site(request: Request, payload: SiteCreate) -> SiteOut:
        store = _store(request)
        existing = {row["name"].casefold() for row in store.list_sites()}
        if payload.name.casefold() in existing:
            raise HTTPException(status_code=409, detail=f"site '{payload.name}' already exists")
        row = store.upsert_site(payload.model_dump())
        return SiteOut.model_validate(row)

    @app.post("/ingest/weather", response_model=IngestWeatherResponse)
    async def ingest_weather(
        request: Request,
        payload: IngestWeatherRequest | None = None,
    ) -> IngestWeatherResponse:
        store = _store(request)
        current: Settings = request.app.state.settings
        body = payload or IngestWeatherRequest()
        try:
            result = await ingest_weather_for_sites(
                store,
                current,
                site_ids=body.site_ids,
                hours=body.hours,
                past_days=body.past_days,
            )
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        if result.sites_attempted == 0:
            raise HTTPException(
                status_code=400,
                detail="no sites configured; call POST /sites/seed first",
            )
        if result.sites_succeeded == 0:
            raise HTTPException(status_code=502, detail=result.model_dump(mode="json"))
        return result

    @app.get("/snapshots", response_model=list[WeatherSnapshotOut])
    def list_snapshots(
        request: Request,
        site_id: str = Query(..., description="Monitored site id"),
        limit: int = Query(24, ge=1, le=500),
    ) -> list[WeatherSnapshotOut]:
        store = _store(request)
        if store.get_site(site_id) is None:
            raise HTTPException(status_code=404, detail=f"unknown site: {site_id}")
        rows = store.list_weather_snapshots(site_id, limit=limit)
        return [WeatherSnapshotOut.model_validate(row) for row in rows]

    @app.post("/ingest/hazards", response_model=IngestHazardsResponse)
    async def ingest_hazards(
        request: Request,
        payload: IngestHazardsRequest | None = None,
    ) -> IngestHazardsResponse:
        store = _store(request)
        current: Settings = request.app.state.settings
        body = payload or IngestHazardsRequest()
        return await ingest_open_hazards(store, current, limit=body.limit)

    @app.get("/hazards", response_model=list[HazardOut])
    def list_hazards(
        request: Request,
        limit: int = Query(50, ge=1, le=500),
        max_distance_km: float | None = Query(
            None,
            ge=0,
            description="Only return hazards within this distance of their nearest site.",
        ),
    ) -> list[HazardOut]:
        rows = _store(request).list_hazards(limit=limit, max_distance_km=max_distance_km)
        return [HazardOut.model_validate(row) for row in rows]

    @app.get("/predictions", response_model=list[RiskPredictionOut])
    def list_predictions(
        request: Request,
        site_id: str | None = Query(None, description="Optional site filter"),
        limit: int = Query(20, ge=1, le=200),
    ) -> list[RiskPredictionOut]:
        rows = _store(request).list_risk_predictions(site_id=site_id, limit=limit)
        return [RiskPredictionOut.model_validate(row) for row in rows]

    @app.post("/ml/predict", response_model=PredictResponse)
    async def predict_risk(request: Request, payload: PredictRequest) -> PredictResponse:
        store = _store(request)
        current: Settings = request.app.state.settings
        predictor: RiskPredictor | None = getattr(request.app.state, "predictor", None)
        if predictor is None:
            raise HTTPException(
                status_code=503,
                detail=(
                    "risk model artifacts are not loaded; run "
                    "experiments/train_risk_model.py and restart the service"
                ),
            )

        site = None
        if payload.site_id is not None:
            site = store.get_site(payload.site_id)
            if site is None:
                raise HTTPException(status_code=404, detail=f"unknown site: {payload.site_id}")

        if payload.window is not None:
            rows = [observation.model_dump() for observation in payload.window]
        else:
            if site is None:
                raise HTTPException(
                    status_code=400,
                    detail="provide site_id to use stored/live data, or pass an explicit window",
                )
            rows, _origin = await load_site_window(store, current, site)

        thresholds = site["risk_thresholds"] if site is not None else None
        try:
            result = predictor.predict(rows, thresholds=thresholds)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

        created_at = datetime.now(UTC)
        prediction_id = persist_prediction(store, site["id"], result) if site is not None else None
        return PredictResponse(
            id=prediction_id,
            site_id=None if site is None else site["id"],
            model_version=result["model_version"],
            pytorch_score=result["pytorch_score"],
            rule_baseline_score=result["rule_baseline_score"],
            risk_class=result["risk_class"],
            confidence=result["confidence"],
            probabilities=result["probabilities"],
            features=result["features"],
            top_contributing_features=result["top_contributing_features"],
            window_end=result["window_end"],
            created_at=created_at,
        )

    @app.post("/rag/ingest", response_model=RagIngestResponse)
    async def rag_ingest(
        request: Request,
        file: Annotated[UploadFile, File(description="SOP PDF, max rag_max_upload_mb")],
        workspace: Annotated[str, Form(description="Workspace slug")] = "default",
        title: Annotated[str | None, Form(description="Optional title override")] = None,
        chunk_size: Annotated[
            int | None, Form(description="Optional token budget per chunk")
        ] = None,
        chunk_overlap: Annotated[
            int | None, Form(description="Optional overlap tokens between chunks")
        ] = None,
    ) -> RagIngestResponse:
        current: Settings = request.app.state.settings
        service = _rag_service(request)
        max_bytes = current.rag_max_upload_mb * 1024 * 1024
        try:
            data = await file.read(max_bytes + 1)
        finally:
            await file.close()
        try:
            result = service.ingest_pdf(
                workspace_slug=workspace,
                filename=file.filename,
                content_type=file.content_type,
                data=data,
                title=title,
                chunk_size=chunk_size,
                chunk_overlap=chunk_overlap,
            )
        except UnsupportedMediaTypeError as exc:
            raise HTTPException(status_code=415, detail=str(exc)) from exc
        except UploadTooLargeError as exc:
            raise HTTPException(status_code=413, detail=str(exc)) from exc
        except PdfExtractionError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except EmbeddingModelError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return RagIngestResponse.model_validate(result)

    @app.get("/rag/documents", response_model=list[RagDocumentOut])
    def rag_documents(
        request: Request,
        workspace: str = Query("default", min_length=1, max_length=64),
        limit: int = Query(100, ge=1, le=200),
    ) -> list[RagDocumentOut]:
        service = _rag_service(request)
        try:
            rows = service.list_documents(workspace_slug=workspace, limit=limit)
        except WorkspaceNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return [RagDocumentOut.model_validate(row) for row in rows]

    @app.post("/rag/search", response_model=RagSearchResponse)
    def rag_search(request: Request, payload: RagSearchRequest) -> RagSearchResponse:
        service = _rag_service(request)
        try:
            result = service.search(
                workspace_slug=payload.workspace,
                query=payload.query,
                mode=payload.mode,
                limit=payload.limit,
                use_reranker=payload.use_reranker,
            )
        except WorkspaceNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RerankerUnavailableError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except EmbeddingModelError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return RagSearchResponse.model_validate(result)

    app.include_router(agent_router)
    return app


app = create_app()
