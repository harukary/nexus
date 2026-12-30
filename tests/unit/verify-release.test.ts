import { describe, expect, it } from "vitest";
import {
  downloadAndDigest,
  expectedReleaseAssets,
  parseCaskMetadata,
  parseVerifyArgs,
  verifyReleaseMetadata,
// @ts-expect-error JS script module without declaration file
} from "../../scripts/verify-release.mjs";

const shaA = "a".repeat(64);
const shaB = "b".repeat(64);

function makeRelease(version: string) {
  const names = expectedReleaseAssets(version);
  return {
    id: 42,
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    immutable: true,
    assets: names.map((name: string, idx: number) => ({
      name,
      size: name.endsWith(".dmg") ? 1000 : 100 + idx,
      digest: `sha256:${name.endsWith(".dmg") ? shaA : shaB}`,
    })),
  };
}

describe("verify-release", () => {
  it("parses CLI args and validates tag format", () => {
    expect(parseVerifyArgs(["v0.2.0"])).toMatchObject({ tag: "v0.2.0", version: "0.2.0", repo: "harukary/nexus" });
    expect(() => parseVerifyArgs(["0.2.0"])).toThrow(/Usage:/);
    expect(() => parseVerifyArgs(["v0.2.0", "--repo", "bad"])).toThrow("invalid_repository_slug");
  });

  it("validates all 10 assets, latest pointer, fixed DMG match, and cask alignment", () => {
    const release = makeRelease("0.2.0");
    const latest = { id: 42, tag_name: "v0.2.0" };
    const cask = parseCaskMetadata(`cask "nexus" do\n  version "0.2.0"\n  sha256 "${shaA}"\nend\n`);
    const ok = verifyReleaseMetadata({ tag: "v0.2.0", release, latest, cask });
    expect(ok.ok).toBe(true);
    expect(ok.assetCount).toBe(10);
    expect(ok.errors).toEqual([]);

    const mismatch = verifyReleaseMetadata({
      tag: "v0.2.0",
      release: { ...release, immutable: false, assets: release.assets.slice(1) },
      latest: { id: 99, tag_name: "v0.1.9" },
      cask: { version: "0.1.9", sha256: shaB },
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errors).toEqual(
      expect.arrayContaining([
        "release_not_immutable",
        "missing_asset:runtime-package.mjs",
        "latest_release_mismatch:v0.1.9",
        "cask_version_mismatch:0.1.9",
        "cask_sha256_mismatch",
      ])
    );
  });

  it("follows allowed GitHub redirects and rejects disallowed hosts", async () => {
    const body = new Uint8Array([1, 2, 3, 4]);
    let calls = 0;
    const result = await downloadAndDigest("https://github.com/harukary/nexus/releases/latest/download/nexus-host-darwin-arm64.json", {
      fetchImpl: async () => {
        calls++;
        if (calls === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://objects.githubusercontent.com/artifact.json" },
          });
        }
        return new Response(body, { status: 200 });
      },
    });
    expect(result.status).toBe(200);
    expect(result.size).toBe(4);
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);

    await expect(
      downloadAndDigest("https://example.com/artifact.dmg", {
        fetchImpl: async () => new Response(body, { status: 200 }),
      })
    ).rejects.toThrow("disallowed_download_origin:example.com");
  });
});
