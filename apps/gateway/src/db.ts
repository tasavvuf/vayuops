import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import type { GatewayConfig } from "./config.js";

export type DbKind = "postgres" | "sqlite";

export interface Db {
  readonly kind: DbKind;
  all<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;
  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T | null>;
  run(sql: string, params?: unknown[]): Promise<number>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export function toNumber(value: unknown, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== "string") return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const SQLITE_SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  monthly_token_budget INTEGER NOT NULL DEFAULT 2000000 CHECK (monthly_token_budget >= 0),
  daily_token_budget INTEGER NOT NULL DEFAULT 200000 CHECK (daily_token_budget >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  name TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'operator', 'admin')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, email)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gateway_users_email_lower ON users (lower(email));

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  thread_id TEXT NOT NULL UNIQUE,
  site_id TEXT,
  trigger_event_id TEXT,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running','awaiting_approval','approved','edited','rejected','completed','failed')),
  trigger_reason TEXT,
  query TEXT,
  summary TEXT,
  severity TEXT,
  model_used TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  estimated_cost_usd REAL NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  ttft_ms INTEGER CHECK (ttft_ms IS NULL OR ttft_ms >= 0),
  total_latency_ms INTEGER CHECK (total_latency_ms IS NULL OR total_latency_ms >= 0),
  proposed_actions TEXT NOT NULL DEFAULT '[]',
  citations TEXT NOT NULL DEFAULT '[]',
  trace_events TEXT NOT NULL DEFAULT '[]',
  pending_interrupt TEXT,
  final_payload TEXT,
  error TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_gateway_agent_runs_ws_created
  ON agent_runs (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_gateway_agent_runs_ws_status
  ON agent_runs (workspace_id, status);

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  site_id TEXT,
  name TEXT NOT NULL CHECK (name <> ''),
  url TEXT NOT NULL,
  secret_encrypted TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_webhook_endpoints_ws
  ON webhook_endpoints (workspace_id, active);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  agent_run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  endpoint_id TEXT REFERENCES webhook_endpoints(id) ON DELETE SET NULL,
  endpoint_url TEXT NOT NULL,
  payload TEXT NOT NULL,
  hmac_signature TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'delivered', 'failed', 'retrying')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  last_latency_ms INTEGER CHECK (last_latency_ms IS NULL OR last_latency_ms >= 0),
  response_code INTEGER,
  delivered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_webhook_deliveries_run
  ON webhook_deliveries (agent_run_id, created_at);

CREATE TABLE IF NOT EXISTS operator_feedback (
  id TEXT PRIMARY KEY,
  agent_run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  reviewer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'edit', 'reject')),
  reason_tag TEXT NOT NULL
    CHECK (reason_tag IN ('bad_retrieval', 'wrong_severity', 'unsafe_action', 'hallucinated_sop', 'good')),
  edited_payload TEXT,
  notes TEXT,
  exported_to_eval INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_operator_feedback_run
  ON operator_feedback (agent_run_id);
CREATE INDEX IF NOT EXISTS idx_gateway_operator_feedback_reason
  ON operator_feedback (reason_tag);

CREATE TABLE IF NOT EXISTS mock_receiver_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  endpoint_id TEXT REFERENCES webhook_endpoints(id) ON DELETE SET NULL,
  idempotency_key TEXT,
  headers TEXT NOT NULL DEFAULT '{}',
  body TEXT NOT NULL DEFAULT '{}',
  signature_valid INTEGER NOT NULL DEFAULT 0,
  received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_mock_events_received
  ON mock_receiver_events (received_at DESC);
`;

function normalizeSqliteParam(value: unknown): string | number | bigint | Uint8Array | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  return JSON.stringify(value);
}

function plainRow(row: unknown): Record<string, unknown> {
  return { ...(row as Record<string, unknown>) };
}

export async function openSqliteDatabase(filePath: string): Promise<Db> {
  if (filePath !== ":memory:") {
    mkdirSync(path.dirname(filePath), { recursive: true });
  }
  const database = new DatabaseSync(filePath);
  database.exec(SQLITE_SCHEMA);

  return {
    kind: "sqlite",
    async all<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const statement = database.prepare(sql);
      const rows = statement.all(...params.map(normalizeSqliteParam));
      return rows.map((row) => plainRow(row)) as T[];
    },
    async get<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const statement = database.prepare(sql);
      const row = statement.get(...params.map(normalizeSqliteParam));
      return row === undefined ? null : (plainRow(row) as T);
    },
    async run(sql: string, params: unknown[] = []) {
      const statement = database.prepare(sql);
      const result = statement.run(...params.map(normalizeSqliteParam));
      return Number(result.changes);
    },
    async exec(sql: string) {
      database.exec(sql);
    },
    async close() {
      database.close();
    },
  };
}

export function rewritePlaceholders(sql: string, params: unknown[]): string {
  if (params.length === 0) return sql;
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

export async function openPostgresDatabase(connectionString: string): Promise<Db> {
  const pool = new pg.Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 5_000,
  });
  // Fail fast on an unreachable database instead of on the first request.
  await pool.query("SELECT 1");

  return {
    kind: "postgres",
    async all<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const result = await pool.query(rewritePlaceholders(sql, params), params);
      return result.rows as T[];
    },
    async get<T extends Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const result = await pool.query(rewritePlaceholders(sql, params), params);
      return (result.rows[0] as T | undefined) ?? null;
    },
    async run(sql: string, params: unknown[] = []) {
      const result = await pool.query(rewritePlaceholders(sql, params), params);
      return result.rowCount ?? 0;
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async close() {
      await pool.end();
    },
  };
}

export async function openDatabase(config: GatewayConfig): Promise<Db> {
  if (config.databaseUrl) {
    return openPostgresDatabase(config.databaseUrl);
  }
  return openSqliteDatabase(config.sqlitePath);
}
