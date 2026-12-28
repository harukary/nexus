import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSecretResolver } from "../../../src/config/secret-resolver.mjs";

export class CliInputError extends Error {}
export function fail(message, code=1) {
  console.error(message);
  process.exit(code);
}

export function readDotenvLike(filePath) {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const out = {};
  const text = fs.readFileSync(filePath, "utf8");
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const idx = line.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function firstNonEmpty(...values) {
  for (const value of values) {
    if (value === undefined || value === null) {
      continue;
    }
    const normalized = String(value).trim();
    if (normalized.length > 0) {
      return normalized;
    }
  }
  return null;
}

export function expandTilde(input) {
  const value = String(input ?? "").trim();
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function resolvePathLike(input) {
  return path.resolve(expandTilde(input));
}

export function resolveSharedRecallRoot({ explicit, nexusHome } = {}) {
  const explicitValue = firstNonEmpty(explicit, process.env.NEXUS_RECALL_ROOT);
  if (explicitValue) {
    return resolvePathLike(explicitValue);
  }
  const resolvedHome = resolvePathLike(firstNonEmpty(nexusHome, process.env.NEXUS_HOME, path.join(os.homedir(), ".nexus")));
  return path.join(resolvedHome, "data", "recall");
}

export function loadNexusDotenv() {
  const nexusHome = resolvePathLike(firstNonEmpty(process.env.NEXUS_HOME, path.join(os.homedir(), ".nexus")));
  const homeEnv = readDotenvLike(path.join(nexusHome, ".env"));
  return {
    nexusHome,
    dotenv: {
      ...homeEnv,
      ...process.env,
      NEXUS_HOME: nexusHome
    }
  };
}

function resolveGatewayPort(dotenv) {
  const direct = firstNonEmpty(process.env.GATEWAY_PORT, dotenv.GATEWAY_PORT);
  if (direct) {
    return direct;
  }
  const logPath = path.join(resolvePathLike(firstNonEmpty(process.env.NEXUS_HOME, dotenv.NEXUS_HOME, path.join(os.homedir(), ".nexus"))), "logs", "daemon.log");
  if (!fs.existsSync(logPath)) {
    return "18889";
  }
  const text = fs.readFileSync(logPath, "utf8");
  const matches = [...text.matchAll(/gateway listening on [^:]+:(\d+)/g)];
  const last = matches.at(-1)?.[1];
  return firstNonEmpty(last, "18889");
}

export function parseArgs(argv, options = {}) {
  const booleanFlags = new Set(options.booleans ?? []);
  const multiFlags = new Set(options.multiple ?? []);
  const positional = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const raw = token.slice(2);
    if (!raw) {
      fail("Invalid flag: --",2);
    }

    let key;
    let value;
    const eqIndex = raw.indexOf("=");
    if (eqIndex >= 0) {
      key = raw.slice(0, eqIndex);
      value = raw.slice(eqIndex + 1);
    } else {
      key = raw;
      const next = argv[i + 1];
      if (booleanFlags.has(key)) {
        if (next === "true" || next === "false") {
          value = next;
          i += 1;
        } else {
          value = "true";
        }
      } else if (next !== undefined && !next.startsWith("--")) {
        value = next;
        i += 1;
      } else {
        value = multiFlags.has(key) ? undefined : "true";
      }
    }

    if (!key) {
      fail(`Invalid flag: ${token}`,2);
    }
    if (multiFlags.has(key)) {
      if (Object.hasOwn(flags, key)) {
        flags[key].push(value);
      } else {
        flags[key] = [value];
      }
      continue;
    }
    if (Object.hasOwn(flags, key)) {
      fail(`Duplicate flag: --${key}`,2);
    }
    flags[key] = value;
  }

  return { positional, flags };
}

/** Reads the port and credential published by the running local gateway
 * (src/server/gateway-runtime-file.ts). Returns null unless the file is an owner-only regular
 * file written by a live process. */
export function readGatewayRuntime(nexusHome) {
  let fd;
  let raw;
  try {
    fd = fs.openSync(path.join(nexusHome, "run", "gateway-credential.json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) return null;
    raw = JSON.parse(fs.readFileSync(fd, "utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  if (raw?.version !== 1 || !Number.isSafeInteger(raw.pid) || raw.pid <= 0 ||
    !Number.isSafeInteger(raw.port) || raw.port < 1 || raw.port > 65535 ||
    typeof raw.token !== "string" || !raw.token) return null;
  try {
    process.kill(raw.pid, 0);
  } catch (error) {
    if (error?.code !== "EPERM") return null;
  }
  return { port: raw.port, token: raw.token };
}

export function buildGatewayEnv(dotenv,{localOnly=false}={}) {
  // The published credential is used only for the local gateway that published it.
  const explicitBaseUrl = localOnly?null:firstNonEmpty(process.env.NEXUS_BASE_URL, dotenv.NEXUS_BASE_URL);
  const explicitPort = firstNonEmpty(process.env.GATEWAY_PORT, dotenv.GATEWAY_PORT);
  const runtime = readGatewayRuntime(resolvePathLike(firstNonEmpty(process.env.NEXUS_HOME, dotenv.NEXUS_HOME, path.join(os.homedir(), ".nexus"))));
  const publishedOrigin = runtime ? `http://127.0.0.1:${runtime.port}` : null;
  // Provider processes receive this exact numeric loopback origin. Do not reuse
  // the credential for another listener or a hostname requiring resolution.
  if (runtime && (localOnly||!explicitPort || explicitPort === String(runtime.port)) &&
    (!explicitBaseUrl || explicitBaseUrl === publishedOrigin || explicitBaseUrl === publishedOrigin + "/")) {
    return { token: runtime.token, baseUrl: publishedOrigin };
  }
  const gatewayPort = resolveGatewayPort(dotenv);
  const token = createSecretResolver({ ...dotenv, ...process.env }).resolve("GATEWAY_AUTH_TOKEN");
  return {
    token: token ?? "",
    baseUrl:
      explicitBaseUrl ?? `http://127.0.0.1:${gatewayPort}`
  };
}

export function resolveRuntimeSecretValue(key, dotenv) {
  return createSecretResolver({ ...dotenv, ...process.env }).resolve(key) ?? "";
}

export function resolveBaseUrl(baseUrlRaw) {
  const baseUrl = baseUrlRaw.endsWith("/") ? baseUrlRaw.slice(0, -1) : baseUrlRaw;
  if (!/^https?:\/\//.test(baseUrl)) {
    fail(`Invalid NEXUS_BASE_URL: ${baseUrl}`);
  }
  return baseUrl;
}

export async function requestJson({ method, endpoint, env, body, timeoutMs = 30_000, sensitive = false }) {
  if (!env.token) {
    fail("GATEWAY_AUTH_TOKEN is required in the configured secret provider");
  }

  const headers = {
    authorization: `Bearer ${env.token}`
  };
  const init = {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
    headers
  };

  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  const requestId=typeof body?.clientRequestId==="string"?body.clientRequestId:undefined;
  let response,raw;
  try {
    response = await fetch(`${resolveBaseUrl(env.baseUrl)}${endpoint}`, init);
    raw = await response.text();
  } catch {
    console.error(JSON.stringify({error:method==="GET"?"request_unavailable":"request_delivery_unconfirmed",
      method,endpoint: endpoint.split("?")[0],requestId,
      message:method==="GET"?"Gateway response unavailable.":"Check operation status before retrying; do not create a new request ID."}));
    process.exit(3);
  }
  let parsed;
  if (raw.length > 0) {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      if(!sensitive)console.warn(`Non-JSON response body (status=${response.status}): ${error instanceof Error ? error.message : String(error)}`);
      parsed = raw;
    }
  }

  if (!response.ok) {
    console.error(
      JSON.stringify(
        {
          error: "http_error",
          method,
          endpoint,
          status: response.status,
          requestId,
          body: sensitive ? undefined : parsed
        }
      )
    );
    process.exit(1);
  }

  return parsed;
}
