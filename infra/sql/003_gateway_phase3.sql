-- VayuOps Phase 3 gateway additions
-- Target: PostgreSQL 16+ after 001_init.sql (002 is only for older databases)
-- Fresh Docker volumes apply 001 and 003 in order on first boot.
-- Apply with: psql "$DATABASE_URL" -f infra/sql/003_gateway_phase3.sql

BEGIN;

-- ---------------------------------------------------------------------------
-- Workspace token budgets (daily and monthly, counted in prompt+completion)
-- ---------------------------------------------------------------------------

ALTER TABLE workspaces
    ADD COLUMN IF NOT EXISTS monthly_token_budget bigint NOT NULL DEFAULT 2000000
        CHECK (monthly_token_budget >= 0);

ALTER TABLE workspaces
    ADD COLUMN IF NOT EXISTS daily_token_budget bigint NOT NULL DEFAULT 200000
        CHECK (daily_token_budget >= 0);

-- ---------------------------------------------------------------------------
-- User profile timestamps used by the gateway account routes
-- ---------------------------------------------------------------------------

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

DROP TRIGGER IF EXISTS users_set_updated_at ON users;
CREATE TRIGGER users_set_updated_at
    BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- Agent run fields the gateway fills in from the AI service stream
-- ---------------------------------------------------------------------------

ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS query text;

ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS summary text;

ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS severity text;

ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS pending_interrupt jsonb;

ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS final_payload jsonb;

ALTER TABLE agent_runs
    ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_agent_runs_workspace_status
    ON agent_runs (workspace_id, status);

-- ---------------------------------------------------------------------------
-- Webhook endpoints (encrypted per-endpoint signing secrets)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS webhook_endpoints (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    site_id uuid REFERENCES monitored_sites(id) ON DELETE SET NULL,
    name text NOT NULL,
    url text NOT NULL,
    secret_encrypted text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (name <> ''),
    CHECK (url ~ '^https?://')
);

CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_workspace_active
    ON webhook_endpoints (workspace_id, active);

CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_site
    ON webhook_endpoints (site_id);

-- ---------------------------------------------------------------------------
-- Delivery bookkeeping
-- ---------------------------------------------------------------------------

ALTER TABLE webhook_deliveries
    ADD COLUMN IF NOT EXISTS endpoint_id uuid REFERENCES webhook_endpoints(id) ON DELETE SET NULL;

ALTER TABLE webhook_deliveries
    ADD COLUMN IF NOT EXISTS last_latency_ms integer CHECK (last_latency_ms >= 0);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_run_created
    ON webhook_deliveries (agent_run_id, created_at);

-- ---------------------------------------------------------------------------
-- Built-in mock receiver used by the dev ERP flow and gateway tests
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS mock_receiver_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
    endpoint_id uuid REFERENCES webhook_endpoints(id) ON DELETE SET NULL,
    idempotency_key text,
    headers jsonb NOT NULL DEFAULT '{}'::jsonb,
    body jsonb NOT NULL DEFAULT '{}'::jsonb,
    signature_valid boolean NOT NULL DEFAULT false,
    received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mock_receiver_events_received
    ON mock_receiver_events (received_at DESC);

CREATE INDEX IF NOT EXISTS idx_mock_receiver_events_workspace
    ON mock_receiver_events (workspace_id, received_at DESC);

DROP TRIGGER IF EXISTS webhook_endpoints_set_updated_at ON webhook_endpoints;
CREATE TRIGGER webhook_endpoints_set_updated_at
    BEFORE UPDATE ON webhook_endpoints
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMIT;
