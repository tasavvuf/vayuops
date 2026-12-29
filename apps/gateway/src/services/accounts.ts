import { randomUUID } from "node:crypto";
import { toIso, toNumber, type Db } from "../db.js";
import { type UserRole, isUserRole } from "../auth/roles.js";

export const DEFAULT_MONTHLY_TOKEN_BUDGET = 2_000_000;
export const DEFAULT_DAILY_TOKEN_BUDGET = 200_000;

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  monthly_token_budget: number;
  daily_token_budget: number;
  created_at: string;
  updated_at: string;
}

type WorkspaceRow = Record<string, unknown>;

function mapWorkspace(row: WorkspaceRow): Workspace {
  return {
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    monthly_token_budget: toNumber(row.monthly_token_budget, DEFAULT_MONTHLY_TOKEN_BUDGET),
    daily_token_budget: toNumber(row.daily_token_budget, DEFAULT_DAILY_TOKEN_BUDGET),
    created_at: toIso(row.created_at) ?? "",
    updated_at: toIso(row.updated_at) ?? "",
  };
}

export async function getWorkspaceById(db: Db, id: string): Promise<Workspace | null> {
  const row = await db.get("SELECT * FROM workspaces WHERE id = ?", [id]);
  return row ? mapWorkspace(row) : null;
}

export async function getWorkspaceBySlug(db: Db, slug: string): Promise<Workspace | null> {
  const row = await db.get("SELECT * FROM workspaces WHERE slug = ?", [slug]);
  return row ? mapWorkspace(row) : null;
}

export interface EnsureWorkspaceInput {
  slug: string;
  name: string;
  monthlyTokenBudget?: number;
  dailyTokenBudget?: number;
  now?: Date;
}

export async function ensureWorkspace(db: Db, input: EnsureWorkspaceInput): Promise<Workspace> {
  const existing = await getWorkspaceBySlug(db, input.slug);
  if (existing) return existing;
  const now = (input.now ?? new Date()).toISOString();
  const id = randomUUID();
  await db.run(
    `INSERT INTO workspaces (id, name, slug, monthly_token_budget, daily_token_budget, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name,
      input.slug,
      input.monthlyTokenBudget ?? DEFAULT_MONTHLY_TOKEN_BUDGET,
      input.dailyTokenBudget ?? DEFAULT_DAILY_TOKEN_BUDGET,
      now,
      now,
    ],
  );
  const created = await getWorkspaceById(db, id);
  if (!created) throw new Error("workspace insert did not return a row");
  return created;
}

export interface UpdateWorkspaceInput {
  name?: string;
  monthly_token_budget?: number;
  daily_token_budget?: number;
}

export async function updateWorkspace(
  db: Db,
  workspaceId: string,
  patch: UpdateWorkspaceInput,
  now: Date = new Date(),
): Promise<Workspace | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    params.push(patch.name);
  }
  if (patch.monthly_token_budget !== undefined) {
    sets.push("monthly_token_budget = ?");
    params.push(patch.monthly_token_budget);
  }
  if (patch.daily_token_budget !== undefined) {
    sets.push("daily_token_budget = ?");
    params.push(patch.daily_token_budget);
  }
  if (sets.length === 0) return getWorkspaceById(db, workspaceId);
  sets.push("updated_at = ?");
  params.push(now.toISOString(), workspaceId);
  const changed = await db.run(`UPDATE workspaces SET ${sets.join(", ")} WHERE id = ?`, params);
  return changed === 0 ? null : getWorkspaceById(db, workspaceId);
}

export interface UserRecord {
  id: string;
  workspace_id: string;
  workspace_slug: string;
  workspace_name: string;
  email: string;
  name: string | null;
  password_hash: string;
  role: UserRole;
  created_at: string;
  updated_at: string;
}

export interface PublicUser {
  id: string;
  workspace_id: string;
  email: string;
  name: string | null;
  role: UserRole;
  created_at: string;
  updated_at: string;
}

function mapUser(row: Record<string, unknown>): UserRecord {
  const role = String(row.role);
  if (!isUserRole(role)) throw new Error(`unexpected role in database: ${role}`);
  return {
    id: String(row.id),
    workspace_id: String(row.workspace_id),
    workspace_slug: String(row.workspace_slug ?? ""),
    workspace_name: String(row.workspace_name ?? ""),
    email: String(row.email),
    name: row.name === null || row.name === undefined ? null : String(row.name),
    password_hash: String(row.password_hash),
    role,
    created_at: toIso(row.created_at) ?? "",
    updated_at: toIso(row.updated_at) ?? "",
  };
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    workspace_id: user.workspace_id,
    email: user.email,
    name: user.name,
    role: user.role,
    created_at: user.created_at,
    updated_at: user.updated_at,
  };
}

const USER_SELECT = `
  SELECT u.id, u.workspace_id, w.slug AS workspace_slug, w.name AS workspace_name,
         u.email, u.name, u.password_hash, u.role, u.created_at, u.updated_at
  FROM users u
  JOIN workspaces w ON w.id = u.workspace_id
`;

export async function findUserByEmail(db: Db, email: string): Promise<UserRecord | null> {
  const row = await db.get(`${USER_SELECT} WHERE lower(u.email) = lower(?)`, [email]);
  return row ? mapUser(row) : null;
}

export async function findUserById(db: Db, id: string): Promise<UserRecord | null> {
  const row = await db.get(`${USER_SELECT} WHERE u.id = ?`, [id]);
  return row ? mapUser(row) : null;
}

export async function listUsers(db: Db, workspaceId: string): Promise<PublicUser[]> {
  const rows = await db.all(
    `${USER_SELECT} WHERE u.workspace_id = ? ORDER BY u.created_at ASC, u.email ASC`,
    [workspaceId],
  );
  return rows.map((row) => toPublicUser(mapUser(row)));
}

export interface CreateUserInput {
  workspaceId: string;
  email: string;
  name?: string | null;
  passwordHash: string;
  role: UserRole;
  now?: Date;
}

export async function createUser(db: Db, input: CreateUserInput): Promise<PublicUser> {
  const now = (input.now ?? new Date()).toISOString();
  const id = randomUUID();
  await db.run(
    `INSERT INTO users (id, workspace_id, email, name, password_hash, role, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, input.workspaceId, input.email, input.name ?? null, input.passwordHash, input.role, now, now],
  );
  const user = await findUserById(db, id);
  if (!user) throw new Error("user insert did not return a row");
  return toPublicUser(user);
}

export interface UpdateUserInput {
  name?: string | null;
  role?: UserRole;
  passwordHash?: string;
}

export async function updateUser(
  db: Db,
  workspaceId: string,
  userId: string,
  patch: UpdateUserInput,
  now: Date = new Date(),
): Promise<PublicUser | null> {
  const existing = await findUserById(db, userId);
  if (!existing || existing.workspace_id !== workspaceId) return null;
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    params.push(patch.name);
  }
  if (patch.role !== undefined) {
    sets.push("role = ?");
    params.push(patch.role);
  }
  if (patch.passwordHash !== undefined) {
    sets.push("password_hash = ?");
    params.push(patch.passwordHash);
  }
  if (sets.length > 0) {
    sets.push("updated_at = ?");
    params.push(now.toISOString(), userId);
    await db.run(`UPDATE users SET ${sets.join(", ")} WHERE id = ? AND workspace_id = ?`, [
      ...params,
      workspaceId,
    ]);
  }
  const updated = await findUserById(db, userId);
  return updated ? toPublicUser(updated) : null;
}
