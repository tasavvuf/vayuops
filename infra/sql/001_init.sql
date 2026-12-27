-- VayuOps initial schema
-- Target: PostgreSQL 16+ with pgvector and pgcrypto
-- Apply with: psql "$DATABASE_URL" -f infra/sql/001_init.sql

BEGIN;

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Tenancy and identity
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS workspaces (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    slug text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email text NOT NULL,
    name text,
    password_hash text,
    role text NOT NULL DEFAULT 'viewer'
        CHECK (role IN ('viewer', 'operator', 'admin')),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, email)
);

CREATE INDEX IF NOT EXISTS idx_users_workspace ON users (workspace_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email));

-- ---------------------------------------------------------------------------
-- Monitored sites
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS monitored_sites (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
    name text NOT NULL UNIQUE,
    site_type text NOT NULL,
    lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
    lon double precision NOT NULL CHECK (lon BETWEEN -180 AND 180),
    risk_thresholds jsonb NOT NULL DEFAULT '{}'::jsonb,
    webhook_url text,
    webhook_secret_encrypted text,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_monitored_sites_workspace ON monitored_sites (workspace_id);
CREATE INDEX IF NOT EXISTS idx_monitored_sites_active ON monitored_sites (active) WHERE active;

-- ---------------------------------------------------------------------------
-- Hazards
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS hazard_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source text NOT NULL CHECK (source IN ('nasa_eonet', 'open_meteo')),
    external_id text NOT NULL UNIQUE,
    category text NOT NULL,
    title text,
    severity smallint CHECK (severity BETWEEN 1 AND 3),
    geometry jsonb NOT NULL DEFAULT '{}'::jsonb,
    occurred_at timestamptz NOT NULL,
    closed_at timestamptz,
    source_url text,
    raw_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    ingested_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hazard_events_source ON hazard_events (source);
CREATE INDEX IF NOT EXISTS idx_hazard_events_category ON hazard_events (category);
CREATE INDEX IF NOT EXISTS idx_hazard_events_occurred_at ON hazard_events (occurred_at DESC);

-- Distances from each stored hazard to each monitored site. Recomputed on
-- hazard upsert and site changes, so proximity queries stay cheap.
CREATE TABLE IF NOT EXISTS hazard_site_impacts (
    hazard_event_id uuid NOT NULL REFERENCES hazard_events(id) ON DELETE CASCADE,
    site_id uuid NOT NULL REFERENCES monitored_sites(id) ON DELETE CASCADE,
    distance_km double precision NOT NULL CHECK (distance_km >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hazard_event_id, site_id)
);

CREATE INDEX IF NOT EXISTS idx_hazard_site_impacts_site
    ON hazard_site_impacts (site_id, distance_km);

-- ---------------------------------------------------------------------------
-- Weather and risk
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS weather_snapshots (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    site_id uuid NOT NULL REFERENCES monitored_sites(id) ON DELETE CASCADE,
    observed_at timestamptz NOT NULL,
    temp_c double precision,
    wind_kmh double precision,
    wind_gust_kmh double precision,
    precip_mm double precision,
    pressure_hpa double precision,
    visibility_m double precision,
    weather_code smallint,
    source text NOT NULL DEFAULT 'open_meteo',
    raw_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (site_id, observed_at, source)
);

CREATE INDEX IF NOT EXISTS idx_weather_snapshots_site_time
    ON weather_snapshots (site_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS risk_predictions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    site_id uuid NOT NULL REFERENCES monitored_sites(id) ON DELETE CASCADE,
    model_version text NOT NULL,
    pytorch_score double precision NOT NULL CHECK (pytorch_score BETWEEN 0 AND 1),
    rule_baseline_score double precision NOT NULL CHECK (rule_baseline_score BETWEEN 0 AND 1),
    risk_class smallint NOT NULL CHECK (risk_class BETWEEN 0 AND 2),
    confidence double precision CHECK (confidence BETWEEN 0 AND 1),
    features jsonb NOT NULL DEFAULT '{}'::jsonb,
    top_contributing_features jsonb NOT NULL DEFAULT '[]'::jsonb,
    window_end timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_risk_predictions_site_created
    ON risk_predictions (site_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_risk_predictions_model
    ON risk_predictions (model_version);

-- ---------------------------------------------------------------------------
-- SOP knowledge base (hybrid search: pgvector HNSW + tsvector GIN)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS sop_documents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title text NOT NULL,
    source_filename text,
    mime_type text,
    checksum_sha256 text NOT NULL,
    page_count integer,
    status text NOT NULL DEFAULT 'ready'
        CHECK (status IN ('pending', 'processing', 'ready', 'failed')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, checksum_sha256)
);

CREATE INDEX IF NOT EXISTS idx_sop_documents_workspace ON sop_documents (workspace_id);

CREATE TABLE IF NOT EXISTS sop_chunks (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id uuid NOT NULL REFERENCES sop_documents(id) ON DELETE CASCADE,
    chunk_index integer NOT NULL,
    page_num integer,
    heading_path text,
    content text NOT NULL,
    token_count integer,
    embedding vector(384),
    content_tsv tsvector GENERATED ALWAYS AS (
        to_tsvector('english'::regconfig, coalesce(heading_path, '') || ' ' || content)
    ) STORED,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_sop_chunks_embedding_hnsw
    ON sop_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_sop_chunks_content_tsv_gin
    ON sop_chunks USING gin (content_tsv);
CREATE INDEX IF NOT EXISTS idx_sop_chunks_document
    ON sop_chunks (document_id, chunk_index);

-- ---------------------------------------------------------------------------
-- Agent runs, approvals, webhooks, feedback
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
    thread_id text NOT NULL UNIQUE,
    site_id uuid REFERENCES monitored_sites(id) ON DELETE SET NULL,
    trigger_event_id uuid REFERENCES hazard_events(id) ON DELETE SET NULL,
    status text NOT NULL DEFAULT 'running'
        CHECK (status IN (
            'running', 'awaiting_approval', 'approved', 'edited',
            'rejected', 'completed', 'failed'
        )),
    trigger_reason text,
    model_used text,
    prompt_tokens integer NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
    completion_tokens integer NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
    estimated_cost_usd numeric(12, 6) NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
    ttft_ms integer CHECK (ttft_ms >= 0),
    total_latency_ms integer CHECK (total_latency_ms >= 0),
    proposed_actions jsonb NOT NULL DEFAULT '[]'::jsonb,
    citations jsonb NOT NULL DEFAULT '[]'::jsonb,
    trace_events jsonb NOT NULL DEFAULT '[]'::jsonb,
    error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs (status);
CREATE INDEX IF NOT EXISTS idx_agent_runs_site_created ON agent_runs (site_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_workspace_created ON agent_runs (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key text NOT NULL UNIQUE,
    agent_run_id uuid REFERENCES agent_runs(id) ON DELETE SET NULL,
    endpoint_url text NOT NULL,
    payload jsonb NOT NULL,
    hmac_signature text,
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'delivered', 'failed', 'retrying')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error text,
    response_code integer,
    delivered_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_run ON webhook_deliveries (agent_run_id);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status ON webhook_deliveries (status);

CREATE TABLE IF NOT EXISTS operator_feedback (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    reviewer_id uuid REFERENCES users(id) ON DELETE SET NULL,
    decision text NOT NULL CHECK (decision IN ('approve', 'edit', 'reject')),
    reason_tag text NOT NULL CHECK (reason_tag IN (
        'bad_retrieval', 'wrong_severity', 'unsafe_action', 'hallucinated_sop', 'good'
    )),
    edited_payload jsonb,
    notes text,
    exported_to_eval boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_operator_feedback_run ON operator_feedback (agent_run_id);
CREATE INDEX IF NOT EXISTS idx_operator_feedback_reason ON operator_feedback (reason_tag);
CREATE INDEX IF NOT EXISTS idx_operator_feedback_export ON operator_feedback (exported_to_eval)
    WHERE NOT exported_to_eval;

-- ---------------------------------------------------------------------------
-- updated_at triggers
-- ---------------------------------------------------------------------------

DROP TRIGGER IF EXISTS workspaces_set_updated_at ON workspaces;
CREATE TRIGGER workspaces_set_updated_at
    BEFORE UPDATE ON workspaces
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS monitored_sites_set_updated_at ON monitored_sites;
CREATE TRIGGER monitored_sites_set_updated_at
    BEFORE UPDATE ON monitored_sites
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS hazard_events_set_updated_at ON hazard_events;
CREATE TRIGGER hazard_events_set_updated_at
    BEFORE UPDATE ON hazard_events
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS hazard_site_impacts_set_updated_at ON hazard_site_impacts;
CREATE TRIGGER hazard_site_impacts_set_updated_at
    BEFORE UPDATE ON hazard_site_impacts
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS weather_snapshots_set_updated_at ON weather_snapshots;
CREATE TRIGGER weather_snapshots_set_updated_at
    BEFORE UPDATE ON weather_snapshots
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS sop_documents_set_updated_at ON sop_documents;
CREATE TRIGGER sop_documents_set_updated_at
    BEFORE UPDATE ON sop_documents
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS agent_runs_set_updated_at ON agent_runs;
CREATE TRIGGER agent_runs_set_updated_at
    BEFORE UPDATE ON agent_runs
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS webhook_deliveries_set_updated_at ON webhook_deliveries;
CREATE TRIGGER webhook_deliveries_set_updated_at
    BEFORE UPDATE ON webhook_deliveries
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMIT;
