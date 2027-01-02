import { loadConfig } from "../config.js";
import { openDatabase } from "../db.js";
import { loadRootEnvFile } from "../env.js";
import { seedDatabase } from "../services/seed.js";
import { WebhookService } from "../services/webhooks.js";

function envValue(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw ? raw : undefined;
}

async function main(): Promise<void> {
  loadRootEnvFile();
  const resetPasswords = process.argv.includes("--reset-passwords");
  const config = loadConfig(process.env);
  const db = await openDatabase(config);
  try {
    const webhooks = new WebhookService({ config, db });
    const result = await seedDatabase({
      config,
      db,
      webhooks,
      options: {
        workspaceSlug: envValue("SEED_WORKSPACE_SLUG"),
        workspaceName: envValue("SEED_WORKSPACE_NAME"),
        adminEmail: envValue("SEED_ADMIN_EMAIL"),
        operatorEmail: envValue("SEED_OPERATOR_EMAIL"),
        viewerEmail: envValue("SEED_VIEWER_EMAIL"),
        webhookUrl: envValue("SEED_WEBHOOK_URL"),
        webhookSecret: envValue("SEED_WEBHOOK_SECRET"),
        webhookSiteId: envValue("SEED_WEBHOOK_SITE_ID"),
        resetPasswords,
      },
    });

    console.log(`workspace: ${result.workspace.slug} (${result.workspace.name})`);
    for (const user of result.users.created) {
      console.log(`created ${user.role.padEnd(8)} ${user.email}`);
    }
    for (const user of result.users.reset) {
      console.log(`reset   ${user.role.padEnd(8)} ${user.email}`);
    }
    for (const user of result.users.skipped) {
      console.log(`exists  ${user.role.padEnd(8)} ${user.email}`);
    }
    if (result.password) {
      if (result.password.source === "generated") {
        console.log(`password (generated once): ${result.password.value}`);
      } else {
        console.log("password: from DEV_SEED_PASSWORD");
      }
    } else if (result.users.skipped.length > 0) {
      console.log("password: unchanged (pass --reset-passwords to replace existing hashes)");
    }
    if (result.webhook) {
      const label =
        result.webhook.status === "created" ? "created" : result.webhook.status === "updated" ? "updated" : "exists ";
      console.log(`${label} webhook ${result.webhook.endpoint.name} -> ${result.webhook.endpoint.url}`);
    }
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
