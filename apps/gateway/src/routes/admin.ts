import { Router } from "express";
import { z } from "zod";
import { authContext, requireRole } from "../auth/middleware.js";
import { hashPassword } from "../auth/passwords.js";
import { USER_ROLES, type UserRole } from "../auth/roles.js";
import type { GatewayConfig } from "../config.js";
import { toNumber, type Db } from "../db.js";
import { HttpError, isForeignKeyViolation, isUniqueViolation } from "../errors.js";
import {
  createUser,
  findUserByEmail,
  findUserById,
  getWorkspaceById,
  listUsers,
  updateUser,
  updateWorkspace,
  type PublicUser,
} from "../services/accounts.js";
import {
  listFeedbackForExport,
  markFeedbackExported,
} from "../services/feedback.js";
import type { WebhookService } from "../services/webhooks.js";
import { validate, validated } from "../validation.js";

const idParams = z.strictObject({ id: z.uuid() });

const emailSchema = z.string().trim().max(320).pipe(z.email());
const nameSchema = z.string().trim().min(1).max(120).nullable().optional();
const passwordSchema = z.string().min(12).max(200);

const patchWorkspaceBody = z
  .strictObject({
    name: z.string().trim().min(1).max(120).optional(),
    monthly_token_budget: z.number().int().min(0).max(1_000_000_000).optional(),
    daily_token_budget: z.number().int().min(0).max(1_000_000_000).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "provide at least one field to update",
  });
type PatchWorkspaceBody = z.infer<typeof patchWorkspaceBody>;

const createUserBody = z.strictObject({
  email: emailSchema,
  name: nameSchema,
  role: z.enum(USER_ROLES as [UserRole, ...UserRole[]]),
  password: passwordSchema,
});
type CreateUserBody = z.infer<typeof createUserBody>;

const patchUserBody = z
  .strictObject({
    name: nameSchema,
    role: z.enum(USER_ROLES as [UserRole, ...UserRole[]]).optional(),
    password: passwordSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "provide at least one field to update",
  });
type PatchUserBody = z.infer<typeof patchUserBody>;

function webhookUrlSchema() {
  return z
    .string()
    .trim()
    .max(2000)
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:";
      } catch {
        return false;
      }
    }, "must be an http or https URL");
}

const webhookSecretSchema = z
  .string()
  .min(16)
  .max(200)
  .refine((value) => !/[\r\n]/.test(value), "secret cannot contain line breaks");

const createEndpointBody = z.strictObject({
  name: z.string().trim().min(1).max(120),
  url: webhookUrlSchema(),
  secret: webhookSecretSchema,
  site_id: z.string().trim().min(1).max(128).nullable().optional(),
});
type CreateEndpointBody = z.infer<typeof createEndpointBody>;

const patchEndpointBody = z
  .strictObject({
    name: z.string().trim().min(1).max(120).optional(),
    url: webhookUrlSchema().optional(),
    secret: webhookSecretSchema.optional(),
    site_id: z.string().trim().min(1).max(128).nullable().optional(),
    active: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "provide at least one field to update",
  });
type PatchEndpointBody = z.infer<typeof patchEndpointBody>;

const exportQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});

async function countAdmins(db: Db, workspaceId: string): Promise<number> {
  const row = await db.get(
    "SELECT COUNT(*) AS total FROM users WHERE workspace_id = ? AND role = ?",
    [workspaceId, "admin"],
  );
  return toNumber(row?.total);
}

export function createAdminRouter(deps: {
  config: GatewayConfig;
  db: Db;
  webhooks: WebhookService;
}): Router {
  const { config, db, webhooks } = deps;
  const router = Router();
  const adminOnly = requireRole("admin");

  // -- Workspace ------------------------------------------------------------

  router.get("/admin/workspace", adminOnly, async (req, res) => {
    const auth = authContext(req);
    const workspace = await getWorkspaceById(db, auth.workspaceId);
    if (!workspace) throw new HttpError(404, "workspace_not_found", "workspace not found");
    res.json({ workspace });
  });

  router.patch(
    "/admin/workspace",
    adminOnly,
    validate({ body: patchWorkspaceBody }),
    async (req, res) => {
      const auth = authContext(req);
      const body = validated<PatchWorkspaceBody>(req).body;
      const workspace = await updateWorkspace(db, auth.workspaceId, body);
      if (!workspace) throw new HttpError(404, "workspace_not_found", "workspace not found");
      res.json({ workspace });
    },
  );

  // -- Users ----------------------------------------------------------------

  router.get("/admin/users", adminOnly, async (req, res) => {
    const auth = authContext(req);
    res.json({ users: await listUsers(db, auth.workspaceId) });
  });

  router.post(
    "/admin/users",
    adminOnly,
    validate({ body: createUserBody }),
    async (req, res) => {
      const auth = authContext(req);
      const body = validated<CreateUserBody>(req).body;
      if (await findUserByEmail(db, body.email)) {
        throw new HttpError(409, "email_taken", "a user with this email already exists");
      }
      const passwordHash = await hashPassword(body.password, config.bcryptRounds);
      let user: PublicUser;
      try {
        user = await createUser(db, {
          workspaceId: auth.workspaceId,
          email: body.email,
          name: body.name ?? null,
          passwordHash,
          role: body.role,
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new HttpError(409, "email_taken", "a user with this email already exists");
        }
        throw error;
      }
      res.status(201).json({ user });
    },
  );

  router.patch(
    "/admin/users/:id",
    adminOnly,
    validate({ params: idParams, body: patchUserBody }),
    async (req, res) => {
      const auth = authContext(req);
      const { id } = validated<undefined, undefined, { id: string }>(req).params;
      const body = validated<PatchUserBody>(req).body;
      const target = await findUserById(db, id);
      if (!target || target.workspace_id !== auth.workspaceId) {
        throw new HttpError(404, "user_not_found", "user not found");
      }
      if (body.role !== undefined && target.role === "admin" && body.role !== "admin") {
        if (target.id === auth.userId) {
          throw new HttpError(400, "cannot_demote_self", "admins cannot demote themselves");
        }
        if ((await countAdmins(db, auth.workspaceId)) <= 1) {
          throw new HttpError(409, "last_admin", "workspace needs at least one admin");
        }
      }
      const patch: { name?: string | null; role?: UserRole; passwordHash?: string } = {};
      if (body.name !== undefined) patch.name = body.name;
      if (body.role !== undefined) patch.role = body.role;
      if (body.password !== undefined) {
        patch.passwordHash = await hashPassword(body.password, config.bcryptRounds);
      }
      const updated = await updateUser(db, auth.workspaceId, id, patch);
      if (!updated) throw new HttpError(404, "user_not_found", "user not found");
      res.json({ user: updated });
    },
  );

  router.delete(
    "/admin/users/:id",
    adminOnly,
    validate({ params: idParams }),
    async (req, res) => {
      const auth = authContext(req);
      const { id } = validated<undefined, undefined, { id: string }>(req).params;
      const target = await findUserById(db, id);
      if (!target || target.workspace_id !== auth.workspaceId) {
        throw new HttpError(404, "user_not_found", "user not found");
      }
      if (target.id === auth.userId) {
        throw new HttpError(400, "cannot_delete_self", "admins cannot delete their own account");
      }
      if (target.role === "admin" && (await countAdmins(db, auth.workspaceId)) <= 1) {
        throw new HttpError(409, "last_admin", "workspace needs at least one admin");
      }
      await db.run("DELETE FROM users WHERE id = ? AND workspace_id = ?", [id, auth.workspaceId]);
      res.status(204).end();
    },
  );

  // -- Webhook endpoints ----------------------------------------------------

  router.get("/admin/webhook-endpoints", adminOnly, async (req, res) => {
    const auth = authContext(req);
    res.json({ endpoints: await webhooks.listEndpoints(auth.workspaceId) });
  });

  router.post(
    "/admin/webhook-endpoints",
    adminOnly,
    validate({ body: createEndpointBody }),
    async (req, res) => {
      const auth = authContext(req);
      const body = validated<CreateEndpointBody>(req).body;
      let endpoint;
      try {
        endpoint = await webhooks.createEndpoint(auth.workspaceId, {
          name: body.name,
          url: body.url,
          secret: body.secret,
          site_id: body.site_id ?? null,
        });
      } catch (error) {
        if (isForeignKeyViolation(error)) {
          throw new HttpError(400, "unknown_site", "site_id does not match a monitored site");
        }
        throw error;
      }
      res.status(201).json({ endpoint });
    },
  );

  router.patch(
    "/admin/webhook-endpoints/:id",
    adminOnly,
    validate({ params: idParams, body: patchEndpointBody }),
    async (req, res) => {
      const auth = authContext(req);
      const { id } = validated<undefined, undefined, { id: string }>(req).params;
      const body = validated<PatchEndpointBody>(req).body;
      let endpoint;
      try {
        endpoint = await webhooks.updateEndpoint(auth.workspaceId, id, body);
      } catch (error) {
        if (isForeignKeyViolation(error)) {
          throw new HttpError(400, "unknown_site", "site_id does not match a monitored site");
        }
        throw error;
      }
      if (!endpoint) throw new HttpError(404, "endpoint_not_found", "webhook endpoint not found");
      res.json({ endpoint });
    },
  );

  router.delete(
    "/admin/webhook-endpoints/:id",
    adminOnly,
    validate({ params: idParams }),
    async (req, res) => {
      const auth = authContext(req);
      const { id } = validated<undefined, undefined, { id: string }>(req).params;
      const deleted = await webhooks.deleteEndpoint(auth.workspaceId, id);
      if (!deleted) throw new HttpError(404, "endpoint_not_found", "webhook endpoint not found");
      res.status(204).end();
    },
  );

  router.post(
    "/admin/webhook-endpoints/:id/test",
    adminOnly,
    validate({ params: idParams }),
    async (req, res) => {
      const auth = authContext(req);
      const { id } = validated<undefined, undefined, { id: string }>(req).params;
      let result;
      try {
        result = await webhooks.sendTestPing({
          workspaceId: auth.workspaceId,
          workspaceSlug: auth.workspaceSlug,
          endpointId: id,
        });
      } catch (error) {
        if (error instanceof Error && error.message.includes("could not be decrypted")) {
          throw new HttpError(500, "webhook_secret_unavailable", error.message);
        }
        throw error;
      }
      if (!result) throw new HttpError(404, "endpoint_not_found", "webhook endpoint not found");
      res.json(result);
    },
  );

  // -- Feedback export (JSONL for evals/) ------------------------------------

  router.get(
    "/admin/feedback/export",
    adminOnly,
    validate({ query: exportQuery }),
    async (req, res) => {
      const auth = authContext(req);
      const { limit } = validated<undefined, z.infer<typeof exportQuery>>(req).query;
      const rows = await listFeedbackForExport(db, auth.workspaceId, limit);
      const lines = rows.map((row) =>
        JSON.stringify({
          feedback_id: row.id,
          run_id: row.agent_run_id,
          thread_id: row.thread_id,
          workspace_id: row.workspace_id,
          site_id: row.site_id,
          query: row.query,
          model_used: row.model_used,
          run_status: row.run_status,
          severity: row.severity,
          summary: row.summary,
          decision: row.decision,
          reason_tag: row.reason_tag,
          notes: row.notes,
          edited_payload: row.edited_payload,
          draft: row.pending_interrupt,
          final: row.final_payload,
          created_at: row.created_at,
        }),
      );
      if (rows.length > 0) {
        await markFeedbackExported(
          db,
          rows.map((row) => row.id),
        );
      }
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="vayuops-feedback-${new Date().toISOString().slice(0, 10)}.jsonl"`,
      );
      res.send(lines.length > 0 ? `${lines.join("\n")}\n` : "");
    },
  );

  return router;
}
