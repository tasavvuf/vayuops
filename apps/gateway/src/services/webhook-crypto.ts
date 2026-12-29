import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const SECRET_VERSION = "v1";
const SECRET_AAD = Buffer.from("vayuops-webhook-secret");
const IV_BYTES = 12;
const TAG_BYTES = 16;

function assertMasterKey(masterKey: Buffer): void {
  if (masterKey.length !== 32) {
    throw new Error("webhook master key must be 32 bytes");
  }
}

export function encryptSecret(plaintext: string, masterKey: Buffer): string {
  assertMasterKey(masterKey);
  if (!plaintext) throw new Error("webhook secret cannot be empty");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", masterKey, iv);
  cipher.setAAD(SECRET_AAD);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    SECRET_VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptSecret(payload: string, masterKey: Buffer): string {
  assertMasterKey(masterKey);
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== SECRET_VERSION) {
    throw new Error("unsupported encrypted webhook secret format");
  }
  const iv = Buffer.from(parts[1]!, "base64url");
  const tag = Buffer.from(parts[2]!, "base64url");
  const ciphertext = Buffer.from(parts[3]!, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("invalid encrypted webhook secret format");
  }
  const decipher = createDecipheriv("aes-256-gcm", masterKey, iv);
  decipher.setAAD(SECRET_AAD);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("failed to decrypt webhook secret");
  }
}

export function signWebhook(secret: string, timestamp: string, body: string): string {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(
  secret: string,
  timestamp: string,
  body: string,
  signature: string,
): boolean {
  if (!secret || !/^sha256=[0-9a-fA-F]{64}$/.test(signature)) return false;
  const expected = Buffer.from(signWebhook(secret, timestamp, body), "utf8");
  const provided = Buffer.from(signature.toLowerCase(), "utf8");
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

export function computeIdempotencyKey(
  agentRunId: string,
  actionIndex: number,
  actionType: string,
): string {
  return createHash("sha256")
    .update(`${agentRunId}:${actionIndex}:${actionType}`, "utf8")
    .digest("hex");
}
