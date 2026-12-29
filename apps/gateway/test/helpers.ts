import { randomBytes } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Gateway } from "../src/app.js";
import { hashPassword } from "../src/auth/passwords.js";
import type { UserRole } from "../src/auth/roles.js";
import { signAccessToken } from "../src/auth/tokens.js";
import { loadConfig, type GatewayConfig } from "../src/config.js";
import { openDatabase, type Db } from "../src/db.js";
import {
  createUser,
  ensureWorkspace,
  type PublicUser,
  type Workspace,
} from "../src/services/accounts.js";

export function testEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    GATEWAY_DB_PATH: ":memory:",
    JWT_SECRET: "test-jwt-secret-0123456789abcdef",
    WEBHOOK_SIGNING_MASTER_KEY: randomBytes(32).toString("base64"),
    AI_SERVICE_URL: "http://127.0.0.1:1",
    WEBHOOK_BACKOFF_BASE_MS: "1",
    WEBHOOK_BACKOFF_MAX_MS: "4",
    WEBHOOK_TIMEOUT_MS: "500",
    SSE_HEARTBEAT_MS: "25",
    ...overrides,
  };
}

export function testConfig(overrides: Record<string, string> = {}): GatewayConfig {
  return loadConfig(testEnv(overrides));
}

export async function testDb(config: GatewayConfig = testConfig()): Promise<Db> {
  return openDatabase(config);
}

export interface ReceivedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface TestServer {
  url: string;
  requests: ReceivedRequest[];
  close: () => Promise<void>;
}

export async function startHttpServer(
  handler: (req: ReceivedRequest, res: ServerResponse) => void | Promise<void>,
  options: { host?: string } = {},
): Promise<TestServer> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const received: ReceivedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(received);
      Promise.resolve(handler(received, res)).catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        // Drop keep-alive sockets so tests do not wait on idle connections.
        server.closeAllConnections();
      }),
  };
}

export function receiveBody(req: ReceivedRequest): any {
  return JSON.parse(req.body);
}

export interface SeededRun {
  id: string;
  thread_id: string;
  workspace_id: string;
  site_id: string | null;
}

export async function insertAgentRunRow(
  db: Db,
  input: {
    id?: string;
    workspaceId: string;
    threadId?: string;
    siteId?: string | null;
    status?: string;
    triggerReason?: string | null;
    now?: string;
  },
): Promise<SeededRun> {
  const id = input.id ?? randomBytes(8).toString("hex");
  const threadId = input.threadId ?? `thread-${id}`;
  const now = input.now ?? new Date().toISOString();
  await db.run(
    `INSERT INTO agent_runs
       (id, workspace_id, thread_id, site_id, status, trigger_reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.workspaceId,
      threadId,
      input.siteId ?? null,
      input.status ?? "approved",
      input.triggerReason ?? null,
      now,
      now,
    ],
  );
  return {
    id,
    thread_id: threadId,
    workspace_id: input.workspaceId,
    site_id: input.siteId ?? null,
  };
}

export const TEST_PASSWORD = "correct-horse-battery-staple";

export interface TestActor {
  user: PublicUser;
  token: string;
}

export interface TestTenant {
  workspace: Workspace;
  password: string;
  admin: TestActor;
  operator: TestActor;
  viewer: TestActor;
}

export async function seedTenant(
  gateway: Gateway,
  options: { slug?: string; name?: string } = {},
): Promise<TestTenant> {
  const slug = options.slug ?? "default";
  const workspace = await ensureWorkspace(gateway.db, {
    slug,
    name: options.name ?? "VayuOps Demo",
  });
  const passwordHash = await hashPassword(TEST_PASSWORD, gateway.config.bcryptRounds);
  async function actor(role: UserRole, email: string, name: string | null): Promise<TestActor> {
    const user = await createUser(gateway.db, {
      workspaceId: workspace.id,
      email,
      name,
      passwordHash,
      role,
    });
    const token = signAccessToken(
      {
        sub: user.id,
        email: user.email,
        role: user.role,
        workspace_id: user.workspace_id,
        workspace_slug: workspace.slug,
      },
      gateway.config.jwtSecret,
      gateway.config.jwtExpiresInSeconds,
    );
    return { user, token };
  }
  return {
    workspace,
    password: TEST_PASSWORD,
    admin: await actor("admin", `admin@${slug}.test`, "Ops Admin"),
    operator: await actor("operator", `operator@${slug}.test`, "Ops Operator"),
    viewer: await actor("viewer", `viewer@${slug}.test`, null),
  };
}

export function bearer(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}
