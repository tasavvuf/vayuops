import { afterEach, describe, expect, it } from "vitest";
import { demoPassword } from "./demo";

const original = process.env.NEXT_PUBLIC_DEMO_PASSWORD;

afterEach(() => {
  if (original === undefined) delete process.env.NEXT_PUBLIC_DEMO_PASSWORD;
  else process.env.NEXT_PUBLIC_DEMO_PASSWORD = original;
});

describe("demoPassword", () => {
  it("returns null when unset, blank, or too short", () => {
    delete process.env.NEXT_PUBLIC_DEMO_PASSWORD;
    expect(demoPassword()).toBeNull();
    process.env.NEXT_PUBLIC_DEMO_PASSWORD = "   ";
    expect(demoPassword()).toBeNull();
    process.env.NEXT_PUBLIC_DEMO_PASSWORD = "short";
    expect(demoPassword()).toBeNull();
  });

  it("trims and returns a configured public demo password", () => {
    process.env.NEXT_PUBLIC_DEMO_PASSWORD = "  vayuops-demo-2027  ";
    expect(demoPassword()).toBe("vayuops-demo-2027");
  });
});
