import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NEXUS_PRIMARY_PATH, NEXUS_SECONDARY_PATH, nexusIconSvg } from "../../src/branding/nexus-brand.js";

describe("Nexus branding", () => {
  it("keeps the public vector and mobile mark aligned with the master geometry", () => {
    expect(readFileSync("branding/nexus-icon.svg", "utf8").trim()).toBe(nexusIconSvg(1024));
    const mobile = readFileSync("apps/mobile/src/components/nexusMarkPaths.ts", "utf8");
    expect(mobile).toContain(JSON.stringify(NEXUS_PRIMARY_PATH));
    expect(mobile).toContain(JSON.stringify(NEXUS_SECONDARY_PATH));
  });
});
