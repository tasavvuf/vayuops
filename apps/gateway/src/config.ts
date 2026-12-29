import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

export interface GatewayConfig {
  nodeEnv: string;
  isProduction: boolean;
  port: number;
  aiServiceUrl: string;
  webOrigin: string;
  databaseUrl: string | null;
  sqlitePath: string;
  jwtSecret: string;
  jwtExpiresInSeconds: number;
  webhookSigningMasterKey: Buffer;
  webhookTimeoutMs: number;
  webhookMaxAttempts: number;
  webhookBackoffBaseMs: number;
  webhookBackoffMaxMs: number;
  sseHeartbeatMs: number;
  maxUploadMb: number;
  bcryptRounds: number;
  devSeedPassword: string | null;
}

const DEFAULT_SQLITE_PATH = fileURLToPath(new URL("../data/gateway.sqlite", import.meta.url));

function warn(message: string): void {
  if (process.env.NODE_ENV !== "test") {
    console.warn(`[gateway] ${message}`);
  }
}

function readString(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function isPlaceholder(value: string): boolean {
  return value.toLowerCase().startsWith("replace-with");
}

function readInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  bounds: { min: number; max: number },
): number {
  const raw = readString(env, name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
    throw new Error(
      `Invalid ${name}: expected an integer between ${bounds.min} and ${bounds.max}, got ${raw}`,
    );
  }
  return parsed;
}

function readJwtSecret(env: NodeJS.ProcessEnv, isProduction: boolean): string {
  const raw = readString(env, "JWT_SECRET");
  if (raw && !isPlaceholder(raw)) {
    if (raw.length < 16) {
      throw new Error("Invalid JWT_SECRET: use at least 16 characters (32 random bytes as hex)");
    }
    return raw;
  }
  if (isProduction) {
    throw new Error("JWT_SECRET must be set to a random value in production");
  }
  warn("JWT_SECRET is not set; using an ephemeral development secret");
  return randomBytes(32).toString("hex");
}

function decodeMasterKey(raw: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, "hex");
  }
  const decoded = Buffer.from(raw, "base64");
  if (decoded.length !== 32) {
    throw new Error(
      "Invalid WEBHOOK_SIGNING_MASTER_KEY: expected 32 bytes encoded as base64 or 64 hex characters",
    );
  }
  return decoded;
}

function readMasterKey(env: NodeJS.ProcessEnv, isProduction: boolean): Buffer {
  const raw = readString(env, "WEBHOOK_SIGNING_MASTER_KEY");
  if (raw && !isPlaceholder(raw)) {
    return decodeMasterKey(raw);
  }
  if (isProduction) {
    throw new Error("WEBHOOK_SIGNING_MASTER_KEY must be set in production");
  }
  warn("WEBHOOK_SIGNING_MASTER_KEY is not set; using an ephemeral development key");
  return randomBytes(32);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const nodeEnv = readString(env, "NODE_ENV") ?? "development";
  const isProduction = nodeEnv === "production";

  const port = readInt(env, "PORT", 8080, { min: 1, max: 65535 });
  const aiServiceUrl = (readString(env, "AI_SERVICE_URL") ?? "http://localhost:8000").replace(
    /\/+$/,
    "",
  );
  const webOrigin = readString(env, "WEB_ORIGIN") ?? "http://localhost:3000";

  return {
    nodeEnv,
    isProduction,
    port,
    aiServiceUrl,
    webOrigin,
    databaseUrl: readString(env, "DATABASE_URL") ?? null,
    sqlitePath: readString(env, "GATEWAY_DB_PATH") ?? DEFAULT_SQLITE_PATH,
    jwtSecret: readJwtSecret(env, isProduction),
    jwtExpiresInSeconds: readInt(env, "JWT_EXPIRES_IN_SECONDS", 43_200, {
      min: 60,
      max: 604_800,
    }),
    webhookSigningMasterKey: readMasterKey(env, isProduction),
    webhookTimeoutMs: readInt(env, "WEBHOOK_TIMEOUT_MS", 5_000, { min: 10, max: 60_000 }),
    webhookMaxAttempts: readInt(env, "WEBHOOK_MAX_ATTEMPTS", 3, { min: 1, max: 10 }),
    webhookBackoffBaseMs: readInt(env, "WEBHOOK_BACKOFF_BASE_MS", 250, { min: 0, max: 30_000 }),
    webhookBackoffMaxMs: readInt(env, "WEBHOOK_BACKOFF_MAX_MS", 4_000, { min: 0, max: 60_000 }),
    sseHeartbeatMs: readInt(env, "SSE_HEARTBEAT_MS", 15_000, { min: 5, max: 120_000 }),
    maxUploadMb: readInt(env, "GATEWAY_MAX_UPLOAD_MB", 12, { min: 1, max: 50 }),
    bcryptRounds: readInt(env, "BCRYPT_ROUNDS", 10, { min: 4, max: 15 }),
    devSeedPassword: readString(env, "DEV_SEED_PASSWORD") ?? null,
  };
}
