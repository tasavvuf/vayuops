import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadRootEnvFile } from "../src/env.js";

const tempDirs: string[] = [];
const keys = ["VAYUOPS_ENV_TEST_FILE", "VAYUOPS_ENV_TEST_SHELL", "VAYUOPS_ENV_TEST_MISSING"];

afterEach(() => {
  for (const key of keys) delete process.env[key];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadRootEnvFile", () => {
  it("loads values from a file without overriding the shell", () => {
    const dir = mkdtempSync(join(tmpdir(), "vayuops-env-"));
    tempDirs.push(dir);
    const file = join(dir, ".env");
    writeFileSync(
      file,
      "VAYUOPS_ENV_TEST_FILE=from-file\nVAYUOPS_ENV_TEST_SHELL=from-file\n",
      "utf8",
    );
    process.env.VAYUOPS_ENV_TEST_SHELL = "from-shell";

    loadRootEnvFile(file);
    expect(process.env.VAYUOPS_ENV_TEST_FILE).toBe("from-file");
    expect(process.env.VAYUOPS_ENV_TEST_SHELL).toBe("from-shell");
  });

  it("ignores a missing file", () => {
    expect(() => loadRootEnvFile("/tmp/vayuops-env-does-not-exist/.env")).not.toThrow();
    expect(process.env.VAYUOPS_ENV_TEST_MISSING).toBeUndefined();
  });
});
