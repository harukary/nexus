#!/usr/bin/env tsx

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEXT_SUFFIXES = new Set([
  ".md",
  ".txt",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".py",
  ".sh",
  ".zsh",
  ".css",
  ".html",
  ".svg",
  ".xml",
  ".sql",
  ".swift",
]);

const PROHIBITED_RELATIVE_PATHS = [
  "memory",
  "wiki",
  "user",
  "skills/nexus-bitwarden/manifest",
] as const;

const PROHIBITED_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  {
    label: "absolute user home path",
    pattern: /(?:^|[^A-Za-z0-9_])(?:\/Users\/[^/\s`"']+|\/home\/[^/\s`"']+)/m,
  },
  { label: "fixed workspace home path", pattern: /~\/(?:workspace|work|Projects|Developer)\//m },
  {
    label: "private multi-host topology",
    pattern: /\b(?:Mini\s*(?:\/|→|->|-)\s*Air|AIR_HOST|AIR_REPO_DIR|AIR_RUNTIME_HOME|ssh air|haru-dev)\b/im,
  },
  {
    label: "obsolete bidirectional context command",
    pattern: /\b(?:sync-global|sync-haru-global\.sh)\b/m,
  },
];

function listFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`public Context source must not contain symlinks: ${absolute}`);
      }
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        files.push(absolute);
      }
    }
  };
  walk(root);
  return files.sort();
}

export function auditPublicContext(repoRoot: string): string[] {
  const commonRoot = path.join(path.resolve(repoRoot), "global");
  const failures: string[] = [];
  if (!fs.existsSync(commonRoot)) {
    return [`common Context root is missing: ${commonRoot}`];
  }

  for (const relativePath of PROHIBITED_RELATIVE_PATHS) {
    const prohibited = path.join(commonRoot, relativePath);
    if (fs.existsSync(prohibited) || fs.lstatSync(prohibited, { throwIfNoEntry: false })) {
      failures.push(`private Context path exists in common source: ${prohibited}`);
    }
  }

  for (const absolutePath of listFiles(commonRoot)) {
    const relativeToCommon = path.relative(commonRoot, absolutePath).split(path.sep).join("/");
    if (/(^|\/)\.env(\.|$)|\.env$/i.test(relativeToCommon)) {
      failures.push(`local env file exists in common source: ${absolutePath}`);
      continue;
    }
    if (!TEXT_SUFFIXES.has(path.extname(absolutePath).toLowerCase())) {
      continue;
    }
    const content = fs.readFileSync(absolutePath, "utf8");
    for (const rule of PROHIBITED_PATTERNS) {
      if (rule.pattern.test(content)) {
        failures.push(`${rule.label}: ${absolutePath}`);
      }
    }
  }

  return failures.sort();
}

const PUBLIC_TRACKED_FILE_RULES = [
  { label: "local configuration or credential tracked", pattern: /(^|\/)\.env(\.|$)|\.env$|\.(?:pem|p8|p12|key)$|\/environments\//i },
  { label: "external binary asset tracked", pattern: /^global\/skills\/.*\.(?:woff2|otf|ttf|mp3|wav|png|jpg|jpeg|webp|avif|gif)$/i },
  { label: "private state tracked", pattern: /^(?:memory|wiki|user|data|logs|tasks)\// },
] as const;

const PUBLIC_SECRET_RULES = [
  { label: "credential-like token", pattern: /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-proj-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})\b/ },
  { label: "private key material", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { label: "host-specific Tailscale DNS name", pattern: /\b[a-z0-9-]+\.tail[a-z0-9]+\.ts\.net\b/i },
  { label: "developer-specific absolute home path", pattern: /\/Users\/(?!example(?:\/|\b)|username(?:\/|\b)|user(?:\/|\b)|test(?:\/|\b)|demo(?:\/|\b))[A-Za-z0-9_.-]+\// },
  { label: "embedded font binary in source", pattern: /data:font\/[\w.+-]+;base64,[A-Za-z0-9+/]{256,}/i },
  { label: "embedded raster binary in SVG", pattern: /data:image\/(?!svg\+xml)[\w.+-]+;base64,[A-Za-z0-9+/]{256,}/i },
] as const;

export function auditPublicTrackedSource(repoRoot: string): string[] {
  const root = path.resolve(repoRoot);
  const failures: string[] = [];
  if (!fs.existsSync(path.join(root, "LICENSE"))) {
    failures.push("LICENSE is missing");
  }
  let trackedPaths: string[];
  try {
    trackedPaths = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
      .split("\0").filter(Boolean);
  } catch {
    return [...failures, "cannot enumerate tracked repository files"];
  }
  for (const relativePath of trackedPaths) {
    for (const rule of PUBLIC_TRACKED_FILE_RULES) {
      if (rule.pattern.test(relativePath)) failures.push(`${rule.label}: ${relativePath}`);
    }
    const absolutePath = path.join(root, relativePath);
    const stat = fs.lstatSync(absolutePath, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      failures.push(`symlink tracked in public repository: ${relativePath}`);
      continue;
    }
    if (!TEXT_SUFFIXES.has(path.extname(relativePath).toLowerCase()) || !stat?.isFile()) continue;
    const content = fs.readFileSync(absolutePath, "utf8");
    for (const rule of PUBLIC_SECRET_RULES) {
      if (rule.pattern.test(content)) failures.push(`${rule.label}: ${relativePath}`);
    }
  }
  return failures.sort();
}

export function main(argv: string[] = process.argv.slice(2)): number {
  if (argv.length > 0) {
    console.error(`NG  public Context audit does not accept arguments: ${argv.join(" ")}`);
    return 2;
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const failures = [...auditPublicContext(repoRoot), ...auditPublicTrackedSource(repoRoot)];
  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`NG  ${failure}`);
    }
    return 1;
  }
  console.log(`OK  public source and Context boundaries are clean: ${repoRoot}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
