import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Load the repo-root `.env` for local runs. Variables already set in the
 * shell win, and a missing file is fine (Docker and CI pass env directly).
 */
export function loadRootEnvFile(path: string = fileURLToPath(new URL("../../../.env", import.meta.url))): void {
  if (!existsSync(path)) return;
  process.loadEnvFile(path);
}
