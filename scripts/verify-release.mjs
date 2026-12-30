#!/usr/bin/env node
// Read-only verification for a published GitHub Release, its Latest API
// pointer, fixed latest-download assets, and local Homebrew cask metadata.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_REPO = "harukary/nexus";
const DEFAULT_CASK = "packaging/homebrew/Casks/nexus.rb";
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const TAG = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ALLOWED_HOSTS = new Set([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
]);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function expectedReleaseAssets(version) {
  if (!VERSION.test(version)) throw new Error("invalid_release_version");
  return [
    "runtime-package.mjs",
    "nexus-host-darwin-arm64.tar.gz",
    "nexus-host-darwin-arm64.json",
    `Nexus-Desktop-mac-arm64-${version}.dmg`,
    `Nexus-Desktop-mac-arm64-${version}.dmg.sha256`,
    "Nexus-Desktop-mac-arm64.dmg",
    "Nexus-Desktop-mac-arm64.dmg.sha256",
    `Nexus-Desktop-mac-arm64-${version}.zip`,
    `Nexus-Desktop-mac-arm64-${version}.zip.sha256`,
    "Nexus-Desktop-darwin-arm64-releases.json",
  ];
}

export function parseCaskMetadata(source) {
  const versionMatch = source.match(/^\s*version\s+"([^"]+)"/m);
  const shaMatch = source.match(/^\s*sha256\s+"([0-9a-f]{64})"/m);
  if (!versionMatch || !shaMatch) {
    throw new Error("invalid_homebrew_cask");
  }
  return { version: versionMatch[1], sha256: shaMatch[1] };
}

export function parseVerifyArgs(argv) {
  let tag = null;
  let repo = DEFAULT_REPO;
  let cask = path.join(ROOT, DEFAULT_CASK);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo") {
      repo = argv[++i] ?? "";
    } else if (arg === "--cask") {
      cask = path.resolve(argv[++i] ?? "");
    } else if (!arg.startsWith("-") && tag === null) {
      tag = arg;
    } else {
      throw new Error(`unexpected_argument:${arg}`);
    }
  }
  if (!tag || !TAG.test(tag)) {
    throw new Error("Usage: verify-release.mjs vX.Y.Z [--repo owner/name] [--cask path]");
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error("invalid_repository_slug");
  }
  return { tag, version: tag.slice(1), repo, cask };
}

export function verifyReleaseMetadata({ tag, release, latest, cask = null }) {
  if (!TAG.test(tag)) throw new Error("invalid_release_tag");
  const version = tag.slice(1);
  const errors = [];

  if (!release || release.tag_name !== tag) {
    errors.push(`release_tag_mismatch:${release?.tag_name ?? "missing"}`);
  }
  if (release?.draft !== false) errors.push("release_is_draft");
  if (release?.prerelease !== false) errors.push("release_is_prerelease");
  if (release?.immutable !== true) errors.push("release_not_immutable");

  const expected = expectedReleaseAssets(version);
  const rawAssets = Array.isArray(release?.assets) ? release.assets : [];
  const byName = new Map();
  for (const asset of rawAssets) {
    if (!asset?.name) {
      errors.push("asset_missing_name");
      continue;
    }
    if (byName.has(asset.name)) errors.push(`duplicate_asset:${asset.name}`);
    byName.set(asset.name, asset);
  }
  for (const name of expected) {
    if (!byName.has(name)) errors.push(`missing_asset:${name}`);
  }
  for (const name of byName.keys()) {
    if (!expected.includes(name)) errors.push(`unexpected_asset:${name}`);
  }

  const assets = {};
  for (const name of expected) {
    const asset = byName.get(name);
    if (!asset) continue;
    const validSize = Number.isSafeInteger(asset.size) && asset.size > 0;
    const validDigest = typeof asset.digest === "string" && DIGEST.test(asset.digest);
    if (!validSize) errors.push(`invalid_asset_size:${name}`);
    if (!validDigest) errors.push(`invalid_asset_digest:${name}`);
    assets[name] = { size: asset.size, sha256: validDigest ? asset.digest.slice(7) : null };
  }

  const versionedDmg = assets[`Nexus-Desktop-mac-arm64-${version}.dmg`];
  const fixedDmg = assets["Nexus-Desktop-mac-arm64.dmg"];
  if (versionedDmg && fixedDmg) {
    if (versionedDmg.size !== fixedDmg.size || versionedDmg.sha256 !== fixedDmg.sha256) {
      errors.push("fixed_dmg_mismatch");
    }
  }

  if (!latest || latest.tag_name !== tag || latest.id !== release?.id) {
    errors.push(`latest_release_mismatch:${latest?.tag_name ?? "missing"}`);
  }

  if (cask) {
    if (cask.version !== version) errors.push(`cask_version_mismatch:${cask.version}`);
    if (fixedDmg?.sha256 && cask.sha256 !== fixedDmg.sha256) {
      errors.push("cask_sha256_mismatch");
    }
  }

  return {
    ok: errors.length === 0,
    tag,
    version,
    releaseId: release?.id ?? null,
    latestTag: latest?.tag_name ?? null,
    assetCount: rawAssets.length,
    immutable: release?.immutable === true,
    assets,
    cask,
    errors,
  };
}

export async function downloadAndDigest(url, { fetchImpl = fetch, timeoutMs = 120_000 } = {}) {
  let current = url;
  for (let i = 0; i < 5; i++) {
    const parsed = new URL(current);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || !ALLOWED_HOSTS.has(parsed.hostname)) {
      throw new Error(`disallowed_download_origin:${parsed.hostname}`);
    }
    const response = await fetchImpl(parsed, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/octet-stream" },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error("missing_redirect_location");
      current = new URL(location, parsed).href;
      continue;
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`unexpected_http_status:${response.status}`);
    }
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      hash.update(chunk);
    }
    return { status: response.status, url: current, size, sha256: hash.digest("hex") };
  }
  throw new Error("too_many_redirects");
}

function ghApiJson(endpoint) {
  const out = execFileSync("gh", ["api", endpoint], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  return JSON.parse(out);
}

export async function verifyRelease(opts, deps = {}) {
  const api = deps.ghApi ?? ghApiJson;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const readFile = deps.readFile ?? ((file) => fs.readFileSync(file, "utf8"));

  const release = api(`repos/${opts.repo}/releases/tags/${opts.tag}`);
  const latest = api(`repos/${opts.repo}/releases/latest`);
  const cask = fs.existsSync(opts.cask) ? parseCaskMetadata(readFile(opts.cask)) : null;

  const summary = verifyReleaseMetadata({ tag: opts.tag, release, latest, cask });
  const errors = [...summary.errors];
  const downloads = {};
  const fixedNames = ["Nexus-Desktop-mac-arm64.dmg", "nexus-host-darwin-arm64.json"];

  for (const name of fixedNames) {
    const url = `https://github.com/${opts.repo}/releases/latest/download/${name}`;
    try {
      const actual = await downloadAndDigest(url, { fetchImpl });
      const expected = summary.assets[name];
      const matches = Boolean(expected && actual.size === expected.size && actual.sha256 === expected.sha256);
      downloads[name] = { url, status: actual.status, size: actual.size, sha256: actual.sha256, matches };
      if (!matches) errors.push(`download_digest_mismatch:${name}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      downloads[name] = { url, error: message, matches: false };
      errors.push(`download_failed:${name}:${message}`);
    }
  }

  return {
    ...summary,
    ok: errors.length === 0,
    repo: opts.repo,
    caskPath: cask ? opts.cask : null,
    downloads,
    errors,
  };
}

async function main() {
  const opts = parseVerifyArgs(process.argv.slice(2));
  const result = await verifyRelease(opts);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
