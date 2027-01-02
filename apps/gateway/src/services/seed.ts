import { randomBytes } from "node:crypto";
import type { GatewayConfig } from "../config.js";
import type { Db } from "../db.js";
import { hashPassword } from "../auth/passwords.js";
import type { UserRole } from "../auth/roles.js";
import {
  createUser,
  ensureWorkspace,
  findUserByEmail,
  updateUser,
  type Workspace,
} from "./accounts.js";
import type { PublicWebhookEndpoint, WebhookService } from "./webhooks.js";

export interface SeedOptions {
  workspaceSlug?: string;
  workspaceName?: string;
  adminEmail?: string;
  operatorEmail?: string;
  viewerEmail?: string;
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  webhookSiteId?: string | null;
  resetPasswords?: boolean;
  now?: Date;
}

export interface SeedUserSummary {
  email: string;
  role: UserRole;
}

export interface SeedPassword {
  value: string;
  source: "generated" | "env";
}

export interface SeedWebhookResult {
  status: "created" | "skipped" | "updated";
  endpoint: PublicWebhookEndpoint;
}

export interface SeedResult {
  workspace: Workspace;
  users: {
    created: SeedUserSummary[];
    reset: SeedUserSummary[];
    skipped: SeedUserSummary[];
  };
  password: SeedPassword | null;
  webhook: SeedWebhookResult | null;
}

const DEFAULT_WORKSPACE_SLUG = "default";
const DEFAULT_WORKSPACE_NAME = "VayuOps Demo";
const DEFAULT_USERS: Array<{ role: UserRole; email: string }> = [
  { role: "admin", email: "admin@vayuops.local" },
  { role: "operator", email: "operator@vayuops.local" },
  { role: "viewer", email: "viewer@vayuops.local" },
];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SEED_WEBHOOK_NAME = "Seed webhook";

function cleanEmail(value: string | undefined, fallback: string, label: string): string {
  const email = (value ?? fallback).trim();
  if (!EMAIL_PATTERN.test(email)) {
    throw new Error(`Invalid ${label}: "${email}" is not an email address`);
  }
  return email;
}

function resolvePassword(config: GatewayConfig, needed: boolean): SeedPassword | null {
  if (!needed) return null;
  const configured = config.devSeedPassword?.trim();
  if (configured) {
    if (configured.length < 12) {
      throw new Error("DEV_SEED_PASSWORD must be at least 12 characters");
    }
    return { value: configured, source: "env" };
  }
  if (config.isProduction) {
    throw new Error("DEV_SEED_PASSWORD must be set to seed users in production");
  }
  return { value: randomBytes(24).toString("base64url"), source: "generated" };
}

function validateWebhookUrl(value: string): string {
  const url = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid SEED_WEBHOOK_URL: "${url}" is not a URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Invalid SEED_WEBHOOK_URL: only http and https URLs are supported");
  }
  return url;
}

/**
 * Creates the local demo workspace, one user per role, and an optional mock
 * webhook endpoint. Safe to run more than once: existing users and endpoints
 * are left alone, and a password is only generated when a user is created.
 */
export async function seedDatabase(input: {
  config: GatewayConfig;
  db: Db;
  webhooks: WebhookService;
  options?: SeedOptions;
}): Promise<SeedResult> {
  const { config, db, webhooks } = input;
  const options = input.options ?? {};
  const now = options.now ?? new Date();

  const workspace = await ensureWorkspace(db, {
    slug: options.workspaceSlug?.trim() || DEFAULT_WORKSPACE_SLUG,
    name: options.workspaceName?.trim() || DEFAULT_WORKSPACE_NAME,
    now,
  });

  const wanted: Array<{ role: UserRole; email: string }> = [
    { role: "admin", email: cleanEmail(options.adminEmail, DEFAULT_USERS[0]!.email, "SEED_ADMIN_EMAIL") },
    {
      role: "operator",
      email: cleanEmail(options.operatorEmail, DEFAULT_USERS[1]!.email, "SEED_OPERATOR_EMAIL"),
    },
    { role: "viewer", email: cleanEmail(options.viewerEmail, DEFAULT_USERS[2]!.email, "SEED_VIEWER_EMAIL") },
  ];
  const seen = new Set<string>();
  for (const entry of wanted) {
    const key = entry.email.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate seed email: ${entry.email}`);
    seen.add(key);
  }

  const missing: Array<{ role: UserRole; email: string }> = [];
  const skipped: SeedUserSummary[] = [];
  for (const entry of wanted) {
    const existing = await findUserByEmail(db, entry.email);
    if (!existing) {
      missing.push(entry);
      continue;
    }
    if (existing.workspace_id !== workspace.id) {
      throw new Error(`Seed email ${entry.email} already belongs to another workspace`);
    }
    skipped.push({ email: existing.email, role: existing.role });
  }

  const resetPasswords = options.resetPasswords === true && skipped.length > 0;
  const password = resolvePassword(config, missing.length > 0 || resetPasswords);
  const created: SeedUserSummary[] = [];
  const reset: SeedUserSummary[] = [];
  if (password && (missing.length > 0 || resetPasswords)) {
    const passwordHash = await hashPassword(password.value, config.bcryptRounds);
    for (const entry of missing) {
      const user = await createUser(db, {
        workspaceId: workspace.id,
        email: entry.email,
        name: entry.role === "admin" ? "Ops Admin" : entry.role === "operator" ? "Ops Operator" : null,
        passwordHash,
        role: entry.role,
        now,
      });
      created.push({ email: user.email, role: user.role });
    }
    if (resetPasswords) {
      for (const entry of skipped) {
        const existing = await findUserByEmail(db, entry.email);
        if (!existing) continue;
        const user = await updateUser(db, workspace.id, existing.id, { passwordHash }, now);
        if (user) reset.push({ email: user.email, role: user.role });
      }
    }
  }

  let webhook: SeedWebhookResult | null = null;
  if (options.webhookUrl && options.webhookUrl.trim()) {
    const url = validateWebhookUrl(options.webhookUrl);
    const secret = options.webhookSecret?.trim() ?? "";
    if (secret.length < 16) {
      throw new Error("SEED_WEBHOOK_SECRET must be at least 16 characters when SEED_WEBHOOK_URL is set");
    }
    const siteId = options.webhookSiteId?.trim() || null;
    const endpoints = await webhooks.listEndpoints(workspace.id);
    const existing = endpoints.find((endpoint) => endpoint.name === SEED_WEBHOOK_NAME);
    if (!existing) {
      const endpoint = await webhooks.createEndpoint(workspace.id, {
        name: SEED_WEBHOOK_NAME,
        url,
        secret,
        site_id: siteId,
      });
      webhook = { status: "created", endpoint };
    } else if (existing.url !== url || existing.site_id !== siteId) {
      const endpoint = await webhooks.updateEndpoint(workspace.id, existing.id, {
        url,
        secret,
        site_id: siteId,
        active: true,
      });
      webhook = { status: "updated", endpoint: endpoint ?? existing };
    } else {
      // Re-running with the same URL and site keeps the existing secret hash.
      webhook = { status: "skipped", endpoint: existing };
    }
  }

  return {
    workspace,
    users: { created, reset, skipped },
    password,
    webhook,
  };
}
