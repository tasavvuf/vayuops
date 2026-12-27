"""VayuOps AI service: ingestion and risk prediction endpoints."""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from datetime import UTC, datetime

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from app import __version__
from app.config import Settings, get_settings
from app.ingestion.http import UpstreamError
from app.ingestion.service import ingest_open_hazards, ingest_weather_for_sites
from app.ml.predictor import RiskPredictor
from app.ml.service import load_site_window, persist_prediction
from app.schemas import (
    HazardOut,
    HealthResponse,
    IngestHazardsRequest,
    IngestHazardsResponse,
    IngestWeatherRequest,
    IngestWeatherResponse,
    PredictRequest,
    PredictResponse,
    RiskPredictionOut,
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


def create_app(settings: Settings | None = None) -> FastAPI:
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
        try:
            yield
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

    return app


app = create_app()
