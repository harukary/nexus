#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BACKEND_DETECTION_ORDER = [
  { id: "claude", bin: "claude" },
  { id: "codex", bin: "codex" },
  { id: "opencode", bin: "opencode" },
  { id: "antigravity", bin: "agy" }
];

function detectAvailableBackends() {
  const found = [];
  for (const item of BACKEND_DETECTION_ORDER) {
    try {
      execFileSync("which", [item.bin], { stdio: "ignore", timeout: 2000 });
      found.push(item.id);
    } catch {
      continue;
    }
  }
  return found;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const selectedHome = process.env.NEXUS_HOME?.trim() || path.join(os.homedir(), ".nexus");
const runtimeHome = path.resolve(selectedHome === "~" ? os.homedir()
  : selectedHome.startsWith("~/") ? path.join(os.homedir(), selectedHome.slice(2)) : selectedHome);
const envPath = path.join(runtimeHome, ".env");
const samplePath = path.join(repoRoot, "env.sample");
const configPath = path.join(runtimeHome, "config.jsonc");
const configTemplatePath = path.join(repoRoot, "templates", "config.jsonc");

function availableSkills() {
  const root = path.join(repoRoot, "global", "skills");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const skillFile = path.join(root, entry.name, "SKILL.md");
      if (!fs.existsSync(skillFile)) return null;
      const frontmatter = fs.readFileSync(skillFile, "utf8");
      return frontmatter.match(/^name:\s*["']?([^"'\r\n]+)["']?\s*$/m)?.[1]?.trim() ?? null;
    })
    .filter((name) => name !== null)
    .sort();
}

function selectedSkills(argv) {
  if (argv.length === 0) return null;
  if (argv.length === 1 && argv[0] === "--list-skills") {
    for (const skill of availableSkills()) console.log(skill);
    process.exit(0);
  }
  const value = argv.length === 2 && argv[0] === "--skills"
    ? argv[1]
    : argv.length === 1 && argv[0]?.startsWith("--skills=")
      ? argv[0].slice("--skills=".length)
      : undefined;
  if (!value) throw new Error("Usage: pnpm run setup [--skills all|none|name,name] [--list-skills]");
  if (value === "all" || value === "none") return value;
  const names = value.split(",").map((name) => name.trim());
  const available = new Set(availableSkills());
  const unknown = names.filter((name) => !available.has(name));
  if (unknown.length > 0) throw new Error("Unknown Skills: " + unknown.join(", "));
  return [...new Set(names)];
}

function setTemplateValue(text, key, value) {
  const pattern = new RegExp(`^${key}=.*$`, "m");
  if (!pattern.test(text)) throw new Error(`Missing ${key} in env.sample`);
  if (value.includes("\n") || value.includes("\r")) throw new Error("Invalid setup path");
  return text.replace(pattern, `${key}=${value}`);
}

const OPTIONAL_FEATURES = new Set(["browser", "computer", "mobile"]);
const VALID_BACKENDS = new Set(["codex", "claude", "antigravity", "opencode"]);
function parseSetupArgs(argv) {
  const skillArgs = [];
  const toggled = { enable: [], disable: [] };
  let backend = null;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const toggle = /^--(enable|disable)(?:=(.*))?$/s.exec(arg);
    if (toggle) {
      const [, action, inline] = toggle;
      const value = inline ?? argv[++index];
      if (!value) throw new Error(`--${action} requires browser,computer,mobile`);
      const names = value.split(",").map(name => name.trim());
      if (names.some(name => !OPTIONAL_FEATURES.has(name))) {
        throw new Error(`Unknown optional feature. Use --${action} browser,computer,mobile.`);
      }
      toggled[action] = [...new Set([...toggled[action], ...names])];
    } else if (arg === "--backend" || arg.startsWith("--backend=")) {
      const value = (arg === "--backend" ? argv[++index] : arg.slice("--backend=".length))?.trim();
      if (!value || !VALID_BACKENDS.has(value)) {
        throw new Error("Unknown backend. Use --backend codex|claude|antigravity|opencode.");
      }
      backend = value;
    } else {
      skillArgs.push(arg);
    }
  }
  const conflicting = toggled.enable.filter(name => toggled.disable.includes(name));
  if (conflicting.length > 0) throw new Error("Both --enable and --disable name: " + conflicting.join(", "));
  return { skills: selectedSkills(skillArgs), toggled, backend };
}

if (process.argv.slice(2).some(arg => arg === "--help" || arg === "-h")) {
  console.log("Usage: nexusctl setup [--backend codex|claude|antigravity|opencode] [--enable computer,mobile] [--disable browser] [--skills all|none|name,name] [--list-skills]");
  console.log("Creates missing local configuration only. Existing configuration is retained; backend authentication and server startup are separate.");
  process.exit(0);
}
const creatingConfig = !fs.existsSync(configPath);
const { skills, toggled, backend: requestedBackend } = parseSetupArgs(process.argv.slice(2));
if ((skills !== null || toggled.enable.length > 0 || toggled.disable.length > 0 || requestedBackend !== null) && fs.existsSync(configPath)) {
  throw new Error("Configuration already exists; change features with 'nexusctl features enable|disable <name>' or Skills via Desktop/CLI.");
}
const detectedBackends = detectAvailableBackends();
const chosenBackend = requestedBackend ?? detectedBackends[0] ?? "claude";
fs.mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });

if (!fs.existsSync(envPath)) {
  let content = fs.readFileSync(samplePath, "utf8");
  content = setTemplateValue(content, "NEXUS_HOME", JSON.stringify(runtimeHome));
  content = setTemplateValue(content, "NEXUS_CONTEXT_HOME", JSON.stringify(runtimeHome));
  if (/^AGENT_BACKEND=.*$/m.test(content)) {
    content = setTemplateValue(content, "AGENT_BACKEND", chosenBackend);
  }
  fs.writeFileSync(envPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
  console.log(`Created local environment configuration (backend=${chosenBackend}, secret values omitted).`);
} else {
  console.log("Existing local environment configuration retained.");
}

if (!fs.existsSync(configPath)) {
  const secretPath = path.join(runtimeHome, ".env.secret");
  const legacyTokenPresent = /^\s*(?:export\s+)?GATEWAY_AUTH_TOKEN\s*=\s*\S/m.test(fs.readFileSync(envPath, "utf8"));
  if (!fs.existsSync(secretPath) && !legacyTokenPresent && !process.env.GATEWAY_AUTH_TOKEN) {
    fs.writeFileSync(secretPath, "GATEWAY_AUTH_TOKEN=" + randomBytes(32).toString("hex") + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
  }
  const config = JSON.parse(fs.readFileSync(configTemplatePath, "utf8"));
  // A fresh config enables only the chosen backend so a host without the Codex CLI does not
  // start with Codex enabled. Existing config.jsonc files are never rewritten.
  for (const id of VALID_BACKENDS) {
    if (!config.backends?.[id]) throw new Error(`Missing backends.${id} in templates/config.jsonc`);
    config.backends[id].enabled = id === chosenBackend;
  }
  config.backends.default = chosenBackend;
  // Antigravity has no implicit permissions: start with the most restrictive ones.
  if (chosenBackend === "antigravity") {
    config.backends.antigravity.permissions = { approvalPolicy: "on-request", terminalSandbox: true };
    console.log("Antigravity permissions: approval on request, terminal sandbox on. Change them in config.jsonc.");
  }
  if (skills !== null) {
    config.skills.defaultMode = skills === "all" ? "auto" : "disabled";
    if (skills !== "all") {
      config.skills.overrides = Array.isArray(skills)
        ? Object.fromEntries(skills.map((name) => [name, config.skills.overrides[name] ?? "auto"]))
        : {};
    }
  }
  for (const name of toggled.enable) config.features[name] = true;
  for (const name of toggled.disable) config.features[name] = false;
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf8", flag: "wx", mode: 0o600,
  });
  console.log("Created local product configuration.");
} else {
  console.log("Existing local product configuration retained.");
}

// The installer also checks after its frozen dependency install. Keep initial
// config generation usable before dependencies have been installed.
if (fs.existsSync(path.join(repoRoot, "runtime-package.json"))) {
  execFileSync(process.execPath, [path.join(repoRoot, "dist/scripts/check-browser-dependency.js"), repoRoot], {
    cwd: repoRoot, env: { ...process.env, NEXUS_HOME: runtimeHome }, stdio: "inherit"
  });
} else if (fs.existsSync(path.join(repoRoot, "node_modules", ".bin", "tsx"))) {
  execFileSync("pnpm", ["exec", "tsx", "scripts/check-browser-dependency.ts"], {
    cwd: repoRoot, env: { ...process.env, NEXUS_HOME: runtimeHome }, stdio: "inherit"
  });
}

const shellQuote = value => "'" + value.replace(/'/g, "'\\''") + "'";
console.log("Nexus configuration ready: " + runtimeHome);
if (creatingConfig) {
  const login = {
    codex: "CODEX_HOME=" + shellQuote(path.join(runtimeHome, ".codex")) + " codex login",
    claude: "CLAUDE_CONFIG_DIR=" + shellQuote(path.join(runtimeHome, ".claude")) + " claude auth login",
    antigravity: "agy acp --gemini-dir " + shellQuote(path.join(runtimeHome, ".gemini")) + " --login",
    opencode: "OPENCODE_CONFIG=" + shellQuote(path.join(runtimeHome, ".config/opencode/opencode.jsonc")) + " opencode auth login"
  };
  console.log("Selected backend: " + chosenBackend);
  console.log("Authenticate in the selected environment if needed: " + login[chosenBackend]);
} else {
  console.log("Existing backend selection retained. Inspect with nexusctl config get backends.default.");
}
console.log("Configuration does not indicate backend authentication or server readiness.");
