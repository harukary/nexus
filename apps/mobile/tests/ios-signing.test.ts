import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
type BuildConfiguration = { name: string; buildSettings: Record<string, string> };
const { applyIosSigning } = require("../plugins/with-release-signing.js") as {
  applyIosSigning: (configurations: Record<string, BuildConfiguration>, env: Record<string, string>) => void;
};

function signingSettings(env: Record<string, string>) {
  const app = { PRODUCT_BUNDLE_IDENTIFIER: "com.example.app" };
  const debug = { PRODUCT_BUNDLE_IDENTIFIER: "com.example.app" };
  const other = {};
  applyIosSigning({
    app: { name: "Release", buildSettings: app },
    debug: { name: "Debug", buildSettings: debug },
    other: { name: "Release", buildSettings: other },
  }, env);
  return { app, debug, other };
}

describe("iOS signing", () => {
  const settings = {
    NEXUS_IOS_PROFILE_NAME: "Example profile",
    NEXUS_IOS_TEAM_ID: "EXAMPLETEAM",
  };
  it("keeps unsigned configuration when no release profile is configured", () => {
    expect(signingSettings({}).app).toEqual({ PRODUCT_BUNDLE_IDENTIFIER: "com.example.app" });
  });
  it("keeps the normal distribution signing default", () => {
    const { app, debug, other } = signingSettings(settings);
    expect(app).toMatchObject({
      CODE_SIGN_IDENTITY: '"Apple Distribution"',
      PROVISIONING_PROFILE_SPECIFIER: '"Example profile"',
    });
    expect(debug).toEqual({ PRODUCT_BUNDLE_IDENTIFIER: "com.example.app" });
    expect(other).toEqual({});
  });
  it("pins the exact certificate rather than choosing an ambiguous identity", () => {
    const fingerprint = "a".repeat(40);
    const { app } = signingSettings({ ...settings, NEXUS_IOS_SIGNING_CERTIFICATE_SHA1: fingerprint });
    expect(app).toMatchObject({
      CODE_SIGN_IDENTITY: `"${fingerprint}"`,
      '"CODE_SIGN_IDENTITY[sdk=iphoneos*]"': `"${fingerprint}"`,
    });
  });
  it("rejects an invalid certificate selector", () => {
    expect(() => signingSettings({ ...settings, NEXUS_IOS_SIGNING_CERTIFICATE_SHA1: "invalid" })).toThrow("certificate fingerprint");
  });
});
