import { afterEach, describe, expect, it } from "vitest";
import type { GatewayConfig } from "../src/config.js";
import type { Db } from "../src/db.js";
import { verifyPassword } from "../src/auth/passwords.js";
import { findUserByEmail } from "../src/services/accounts.js";
import { seedDatabase } from "../src/services/seed.js";
import { WebhookService } from "../src/services/webhooks.js";
import { testConfig, testDb } from "./helpers.js";

const openDbs: Db[] = [];

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db) await db.close();
  }
});

async function setup(overrides: Record<string, string> = {}): Promise<{
  config: GatewayConfig;
  db: Db;
  webhooks: WebhookService;
}> {
  const config = testConfig({ BCRYPT_ROUNDS: "4", ...overrides });
  const db = await testDb(config);
  openDbs.push(db);
  const webhooks = new WebhookService({ config, db });
  return { config, db, webhooks };
}

describe("seedDatabase", () => {
  it("creates a demo workspace with one user per role and a generated password", async () => {
    const { config, db, webhooks } = await setup();
    const now = new Date("2026-12-29T10:00:00.000Z");

    const result = await seedDatabase({ config, db, webhooks, options: { now } });
    expect(result.workspace).toMatchObject({ slug: "default", name: "VayuOps Demo" });
    expect(result.users.created).toEqual([
      { email: "admin@vayuops.local", role: "admin" },
      { email: "operator@vayuops.local", role: "operator" },
      { email: "viewer@vayuops.local", role: "viewer" },
    ]);
    expect(result.users.skipped).toEqual([]);
    expect(result.password?.source).toBe("generated");
    expect(result.password!.value.length).toBeGreaterThanOrEqual(24);
    expect(result.webhook).toBeNull();

    for (const email of ["admin@vayuops.local", "operator@vayuops.local", "viewer@vayuops.local"]) {
      const user = await findUserByEmail(db, email);
      expect(user).not.toBeNull();
      expect(user!.workspace_id).toBe(result.workspace.id);
      expect(await verifyPassword(result.password!.value, user!.password_hash)).toBe(true);
      expect(await verifyPassword("wrong-password-123", user!.password_hash)).toBe(false);
    }
    const admin = await findUserByEmail(db, "admin@vayuops.local");
    expect(admin).toMatchObject({ role: "admin", name: "Ops Admin" });
    const viewer = await findUserByEmail(db, "viewer@vayuops.local");
    expect(viewer).toMatchObject({ role: "viewer", name: null });

    // Second run is a no-op for workspace and users.
    const second = await seedDatabase({ config, db, webhooks });
    expect(second.workspace.id).toBe(result.workspace.id);
    expect(second.users.created).toEqual([]);
    expect(second.users.reset).toEqual([]);
    expect(second.users.skipped).toHaveLength(3);
    expect(second.password).toBeNull();
    const rows = await db.all("SELECT id FROM users");
    expect(rows).toHaveLength(3);
  });

  it("resets existing seed passwords only when asked", async () => {
    const { config, db, webhooks } = await setup({ DEV_SEED_PASSWORD: "seed-password-from-env" });
    const first = await seedDatabase({ config, db, webhooks });
    expect(first.users.created).toHaveLength(3);

    const rotatedConfig = testConfig({
      BCRYPT_ROUNDS: "4",
      DEV_SEED_PASSWORD: "public-demo-password",
    });
    const reset = await seedDatabase({
      config: rotatedConfig,
      db,
      webhooks,
      options: { resetPasswords: true },
    });
    expect(reset.users.created).toEqual([]);
    expect(reset.users.reset).toEqual([
      { email: "admin@vayuops.local", role: "admin" },
      { email: "operator@vayuops.local", role: "operator" },
      { email: "viewer@vayuops.local", role: "viewer" },
    ]);
    expect(reset.password).toEqual({ source: "env", value: "public-demo-password" });
    for (const email of ["admin@vayuops.local", "operator@vayuops.local", "viewer@vayuops.local"]) {
      const user = await findUserByEmail(db, email);
      expect(await verifyPassword("public-demo-password", user!.password_hash)).toBe(true);
      expect(await verifyPassword("seed-password-from-env", user!.password_hash)).toBe(false);
    }
    expect(await db.all("SELECT id FROM users")).toHaveLength(3);
  });

  it("uses DEV_SEED_PASSWORD when set and never resets existing passwords", async () => {
    const { config, db, webhooks } = await setup({ DEV_SEED_PASSWORD: "seed-password-from-env" });
    const first = await seedDatabase({ config, db, webhooks });
    expect(first.password).toEqual({ source: "env", value: "seed-password-from-env" });
    expect(first.users.created).toHaveLength(3);
    const admin = await findUserByEmail(db, "admin@vayuops.local");
    expect(await verifyPassword("seed-password-from-env", admin!.password_hash)).toBe(true);

    const rotatedConfig = testConfig({
      BCRYPT_ROUNDS: "4",
      DEV_SEED_PASSWORD: "a-different-seed-password",
    });
    const second = await seedDatabase({ config: rotatedConfig, db, webhooks });
    expect(second.users.created).toEqual([]);
    expect(second.users.reset).toEqual([]);
    expect(second.users.skipped).toHaveLength(3);
    expect(second.password).toBeNull();
    const unchanged = await findUserByEmail(db, "admin@vayuops.local");
    expect(await verifyPassword("seed-password-from-env", unchanged!.password_hash)).toBe(true);
    expect(await verifyPassword("a-different-seed-password", unchanged!.password_hash)).toBe(false);
  });

  it("rejects weak env passwords, production seeding without a password, and cross-workspace emails", async () => {
    const weak = await setup({ DEV_SEED_PASSWORD: "short" });
    await expect(seedDatabase({ config: weak.config, db: weak.db, webhooks: weak.webhooks })).rejects.toThrow(
      /at least 12 characters/,
    );

    const prodConfig = testConfig({
      NODE_ENV: "production",
      BCRYPT_ROUNDS: "4",
    });
    const prodDb = await testDb(prodConfig);
    openDbs.push(prodDb);
    const prodWebhooks = new WebhookService({ config: prodConfig, db: prodDb });
    await expect(
      seedDatabase({ config: prodConfig, db: prodDb, webhooks: prodWebhooks }),
    ).rejects.toThrow(/DEV_SEED_PASSWORD/);
    expect(await prodDb.all("SELECT id FROM users")).toHaveLength(0);

    // With a password set, production seeding works.
    const prodWithPassword = testConfig({
      NODE_ENV: "production",
      BCRYPT_ROUNDS: "4",
      DEV_SEED_PASSWORD: "production-seed-password",
    });
    const seeded = await seedDatabase({
      config: prodWithPassword,
      db: prodDb,
      webhooks: prodWebhooks,
    });
    expect(seeded.users.created).toHaveLength(3);
    expect(seeded.password?.source).toBe("env");

    // A second workspace cannot reuse an email from the first one.
    const { config, db, webhooks } = await setup();
    await seedDatabase({ config, db, webhooks });
    await expect(
      seedDatabase({
        config,
        db,
        webhooks,
        options: { workspaceSlug: "other", adminEmail: "ADMIN@vayuops.local" },
      }),
    ).rejects.toThrow(/another workspace/);

    const invalidEmail = await seedDatabase({
      config,
      db,
      webhooks,
      options: { workspaceSlug: "another", adminEmail: "not-an-email" },
    }).catch((error: unknown) => error);
    expect(invalidEmail).toBeInstanceOf(Error);
    expect((invalidEmail as Error).message).toMatch(/Invalid SEED_ADMIN_EMAIL/);
  });

  it("creates, updates, and skips the optional seed webhook endpoint", async () => {
    const { config, db, webhooks } = await setup();

    await expect(
      seedDatabase({
        config,
        db,
        webhooks,
        options: { webhookUrl: "https://erp.example.test/hook" },
      }),
    ).rejects.toThrow(/SEED_WEBHOOK_SECRET/);

    await expect(
      seedDatabase({
        config,
        db,
        webhooks,
        options: {
          webhookUrl: "ftp://erp.example.test/hook",
          webhookSecret: "whsec_seed_webhook_secret",
        },
      }),
    ).rejects.toThrow(/http and https/);

    const created = await seedDatabase({
      config,
      db,
      webhooks,
      options: {
        webhookUrl: "https://erp.example.test/hook",
        webhookSecret: "whsec_seed_webhook_secret",
        webhookSiteId: "mundra",
      },
    });
    expect(created.webhook).toMatchObject({
      status: "created",
      endpoint: {
        name: "Seed webhook",
        url: "https://erp.example.test/hook",
        site_id: "mundra",
        has_secret: true,
      },
    });

    const skipped = await seedDatabase({
      config,
      db,
      webhooks,
      options: {
        webhookUrl: "https://erp.example.test/hook",
        webhookSecret: "whsec_seed_webhook_secret",
        webhookSiteId: "mundra",
      },
    });
    expect(skipped.webhook?.status).toBe("skipped");
    expect(skipped.webhook?.endpoint.id).toBe(created.webhook?.endpoint.id);

    const updated = await seedDatabase({
      config,
      db,
      webhooks,
      options: {
        webhookUrl: `${created.webhook!.endpoint.url}/v2`,
        webhookSecret: "whsec_seed_webhook_secret_rotated",
        webhookSiteId: "mundra",
      },
    });
    expect(updated.webhook?.status).toBe("updated");
    expect(updated.webhook?.endpoint.id).toBe(created.webhook?.endpoint.id);
    expect(updated.webhook?.endpoint.url).toBe("https://erp.example.test/hook/v2");
    const endpoints = await webhooks.listEndpoints(created.workspace.id);
    expect(endpoints).toHaveLength(1);
    expect(JSON.stringify(endpoints)).not.toContain("whsec_seed_webhook_secret");
  });
});
