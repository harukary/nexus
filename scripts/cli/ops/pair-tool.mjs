#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { buildGatewayEnv, loadNexusDotenv, parseArgs, requestJson } from "../lib/cli-common.mjs";

const PREFERRED_PORTS = [443, 8443, 8444, 8445, 8446, 8447, 8448, 8449, 10443];

export function findTailscaleBin() {
  const candidates = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
  for (const bin of candidates) {
    try {
      if (bin.startsWith("/") && !fs.existsSync(bin)) continue;
      execFileSync(bin, ["version"], { stdio: "ignore", timeout: 3000 });
      return bin;
    } catch {
      continue;
    }
  }
  return null;
}

function servePortFromHostPort(hostPort) {
  const portMatch = /:(\d+)$/.exec(hostPort);
  return portMatch ? Number.parseInt(portMatch[1], 10) : 443;
}

/**
 * Inspects `tailscale status --json` and `tailscale serve status --json` without mutating state.
 * Never overwrites existing Serve mappings or Funnel configs.
 */
export function inspectTailscaleServeState({ statusJson, serveJson, localPort }) {
  const dnsNameRaw = statusJson?.Self?.DNSName ?? "";
  const fqdn = String(dnsNameRaw).replace(/\.$/, "");
  const backendState = String(statusJson?.BackendState ?? "Unknown");
  const expectedProxy = `http://127.0.0.1:${localPort}`;
  const webMap = serveJson?.Web && typeof serveJson.Web === "object" ? serveJson.Web : {};
  const tcpMap = serveJson?.TCP && typeof serveJson.TCP === "object" ? serveJson.TCP : {};
  const allowFunnel = serveJson?.AllowFunnel && typeof serveJson.AllowFunnel === "object" ? serveJson.AllowFunnel : {};

  const usedPorts = new Set();
  for (const key of Object.keys(tcpMap)) {
    const p = Number.parseInt(key, 10);
    if (Number.isFinite(p)) usedPorts.add(p);
  }

  let existingOrigin = null;
  let existingPort = null;
  for (const [hostPort, entry] of Object.entries(webMap)) {
    const port = servePortFromHostPort(hostPort);
    usedPorts.add(port);
    const isFunnel = Boolean(allowFunnel[hostPort]);
    const rootProxy = entry?.Handlers?.["/"]?.Proxy;
    if (!isFunnel && typeof rootProxy === "string" && rootProxy.replace(/\/+$/, "") === expectedProxy) {
      existingPort = port;
      const hostOnly = hostPort.replace(/:\d+$/, "");
      existingOrigin = port === 443 ? `https://${hostOnly}` : `https://${hostOnly}:${port}`;
    }
  }

  const suggestedPort = chooseServePort(usedPorts);
  const suggestedOrigin =
    fqdn && suggestedPort
      ? suggestedPort === 443
        ? `https://${fqdn}`
        : `https://${fqdn}:${suggestedPort}`
      : null;

  return {
    backendState,
    connected: backendState === "Running" && fqdn.length > 0,
    fqdn,
    usedPorts: [...usedPorts].sort((a, b) => a - b),
    existingOrigin,
    existingPort,
    suggestedPort,
    suggestedOrigin
  };
}

export function chooseServePort(usedPorts) {
  const set = usedPorts instanceof Set ? usedPorts : new Set(usedPorts);
  for (const candidate of PREFERRED_PORTS) {
    if (!set.has(candidate)) return candidate;
  }
  for (let p = 8450; p < 8600; p += 1) {
    if (!set.has(p)) return p;
  }
  return null;
}

/* ------------------------------------------------------------------------------------------ */
/* QR Code encoder (ISO/IEC 18004): byte mode, versions 1-10, ECC level M (L when M won't fit). */
/* ------------------------------------------------------------------------------------------ */

const QR_MAX_VERSION = 10;
const QR_ECC = {
  L: { formatBits: 1, eccPerBlock: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18], blocks: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4] },
  M: { formatBits: 0, eccPerBlock: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26], blocks: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5] }
};
const QR_ALIGNMENT_POSITIONS = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50]
];

function qrRawDataModules(ver) {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}

function qrDataCodewords(ver, ecl) {
  const spec = QR_ECC[ecl];
  return Math.floor(qrRawDataModules(ver) / 8) - spec.eccPerBlock[ver - 1] * spec.blocks[ver - 1];
}

function gfMultiply(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function rsDivisor(degree) {
  const result = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < result.length; j += 1) {
      result[j] = gfMultiply(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

/** Reed-Solomon error-correction codewords over GF(256) with the QR generator polynomial. */
export function computeReedSolomonEcc(data, degree) {
  const divisor = rsDivisor(degree);
  const result = new Array(degree).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift();
    result.push(0);
    for (let i = 0; i < divisor.length; i += 1) {
      result[i] ^= gfMultiply(divisor[i], factor);
    }
  }
  return result;
}

function chooseQrVersion(byteLength) {
  for (let ver = 1; ver <= QR_MAX_VERSION; ver += 1) {
    const needed = 4 + (ver <= 9 ? 8 : 16) + byteLength * 8;
    if (needed <= qrDataCodewords(ver, "L") * 8) {
      return { version: ver, ecl: needed <= qrDataCodewords(ver, "M") * 8 ? "M" : "L" };
    }
  }
  return null;
}

function encodeDataCodewords(bytes, ver, ecl) {
  const bits = [];
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const capacityBits = qrDataCodewords(ver, ecl) * 8;
  push(0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) push(pad, 8);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let k = 0; k < 8; k += 1) byte = (byte << 1) | bits[i + k];
    codewords.push(byte);
  }
  return codewords;
}

function addEccAndInterleave(data, ver, ecl) {
  const spec = QR_ECC[ecl];
  const numBlocks = spec.blocks[ver - 1];
  const blockEccLen = spec.eccPerBlock[ver - 1];
  const rawCodewords = Math.floor(qrRawDataModules(ver) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i += 1) {
    const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
    k += dat.length;
    const ecc = computeReedSolomonEcc(dat, blockEccLen);
    if (i < numShortBlocks) dat.push(0);
    blocks.push(dat.concat(ecc));
  }
  const result = [];
  for (let i = 0; i < blocks[0].length; i += 1) {
    for (let j = 0; j < blocks.length; j += 1) {
      if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) result.push(blocks[j][i]);
    }
  }
  return result;
}

/** 15-bit format information (ECC level + mask) with BCH(15,5) and the 0x5412 mask. */
export function qrFormatBits(ecl, mask) {
  const data = (QR_ECC[ecl].formatBits << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function qrVersionBits(ver) {
  let rem = ver;
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (ver << 12) | rem;
}

function qrMaskInverts(mask, x, y) {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function qrPenalty(modules) {
  const size = modules.length;
  let penalty = 0;
  const finderA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const finderB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const scoreLine = (get) => {
    let score = 0;
    let runColor = null;
    let run = 0;
    const seq = [];
    for (let i = 0; i < size; i += 1) {
      const c = get(i);
      seq.push(c ? 1 : 0);
      if (c === runColor) {
        run += 1;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else {
        runColor = c;
        run = 1;
      }
    }
    for (let i = 0; i + 11 <= size; i += 1) {
      let a = true;
      let b = true;
      for (let k = 0; k < 11; k += 1) {
        if (seq[i + k] !== finderA[k]) a = false;
        if (seq[i + k] !== finderB[k]) b = false;
      }
      if (a) score += 40;
      if (b) score += 40;
    }
    return score;
  };
  for (let y = 0; y < size; y += 1) penalty += scoreLine((x) => modules[y][x]);
  for (let x = 0; x < size; x += 1) penalty += scoreLine((y) => modules[y][x]);
  let dark = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const c = modules[y][x];
      if (c) dark += 1;
      if (x < size - 1 && y < size - 1 && c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
        penalty += 3;
      }
    }
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  penalty += Math.max(0, k) * 10;
  return penalty;
}

/**
 * Encodes UTF-8 text into a QR module matrix (`true` = dark). Uses the smallest version (1-10)
 * that fits, ECC level M when it fits in that version, otherwise L.
 */
export function encodeQrMatrix(text) {
  const bytes = [...Buffer.from(String(text), "utf8")];
  const chosen = chooseQrVersion(bytes.length);
  if (!chosen) {
    throw new Error(`QR payload too long (${bytes.length} bytes; max ${qrDataCodewords(QR_MAX_VERSION, "L") - 3} bytes)`);
  }
  const { version, ecl } = chosen;
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));
  const setFunction = (x, y, dark) => {
    modules[y][x] = dark;
    isFunction[y][x] = true;
  };

  for (let i = 0; i < size; i += 1) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }
  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) setFunction(x, y, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);
  const align = QR_ALIGNMENT_POSITIONS[version - 1];
  for (let i = 0; i < align.length; i += 1) {
    for (let j = 0; j < align.length; j += 1) {
      const corner = (i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0);
      if (corner) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          setFunction(align[i] + dx, align[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  const drawFormat = (mask) => {
    const bits = qrFormatBits(ecl, mask);
    const bit = (i) => ((bits >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i += 1) setFunction(8, i, bit(i));
    setFunction(8, 7, bit(6));
    setFunction(8, 8, bit(7));
    setFunction(7, 8, bit(8));
    for (let i = 9; i < 15; i += 1) setFunction(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i += 1) setFunction(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i += 1) setFunction(8, size - 15 + i, bit(i));
    setFunction(8, size - 8, true);
  };
  drawFormat(0);
  if (version >= 7) {
    const bits = qrVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(a, b, dark);
      setFunction(b, a, dark);
    }
  }

  const codewords = addEccAndInterleave(encodeDataCodewords(bytes, version, ecl), version, ecl);
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y][x] && bitIndex < codewords.length * 8) {
          modules[y][x] = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex += 1;
        }
      }
    }
  }

  const applyMask = (mask) => {
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (!isFunction[y][x] && qrMaskInverts(mask, x, y)) modules[y][x] = !modules[y][x];
      }
    }
  };
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    applyMask(mask);
    drawFormat(mask);
    const penalty = qrPenalty(modules);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
    }
    applyMask(mask);
  }
  applyMask(bestMask);
  drawFormat(bestMask);

  return { version, ecl, mask: bestMask, size, modules };
}

/**
 * Renders a scannable QR code with UTF-8 half blocks (two module rows per text line) and a
 * 4-module quiet zone. By default filled glyphs paint LIGHT modules, so the code reads as
 * dark-on-light on a dark-background terminal; pass `{ darkTerminal: false }` for light themes.
 */
export function renderTerminalQr(text, { darkTerminal = true } = {}) {
  const { modules, size } = encodeQrMatrix(text);
  const quiet = 4;
  const full = size + quiet * 2;
  const isDarkAt = (x, y) => {
    const mx = x - quiet;
    const my = y - quiet;
    if (mx < 0 || my < 0 || mx >= size || my >= size) return false;
    return modules[my][mx];
  };
  const filled = (x, y) => {
    if (y >= full) return false;
    const dark = isDarkAt(x, y);
    return darkTerminal ? !dark : dark;
  };
  const lines = [];
  for (let y = 0; y < full; y += 2) {
    let line = "";
    for (let x = 0; x < full; x += 1) {
      const top = filled(x, y);
      const bottom = filled(x, y + 1);
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}

/* ------------------------------------------------------------------------------------------ */

async function fetchServerIdentity(baseUrl) {
  const res = await fetch(`${baseUrl}/api/devices/server-identity`, {
    signal: AbortSignal.timeout(8000),
    redirect: "error"
  });
  if (!res.ok) {
    throw new Error(`server identity request failed (HTTP ${res.status}) at ${baseUrl}`);
  }
  const body = await res.json();
  if (!body || typeof body.serverId !== "string" || !body.serverId) {
    throw new Error(`server identity response missing serverId at ${baseUrl}`);
  }
  return body.serverId;
}

function describeFetchError(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

/**
 * Verifies that the pairing origin is reachable over HTTPS (TLS validated by fetch) and serves
 * this same Nexus instance (server identity matches the local server).
 */
export async function verifyPairingOrigin({ origin, localBaseUrl }) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return { ok: false, reason: `invalid origin URL: ${origin}` };
  }
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    return { ok: false, reason: "origin must use https:// (http:// only for 127.0.0.1/localhost)" };
  }
  try {
    const health = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(8000), redirect: "error" });
    if (!health.ok) {
      return { ok: false, reason: `${origin}/health returned HTTP ${health.status}` };
    }
  } catch (error) {
    return { ok: false, reason: `${origin}/health unreachable or TLS failed (${describeFetchError(error)})` };
  }
  let remoteId;
  let localId;
  try {
    [remoteId, localId] = await Promise.all([fetchServerIdentity(origin), fetchServerIdentity(localBaseUrl)]);
  } catch (error) {
    return { ok: false, reason: describeFetchError(error) };
  }
  if (remoteId !== localId) {
    return { ok: false, reason: `origin serves a different Nexus server (origin=${remoteId}, local=${localId})` };
  }
  return { ok: true, serverId: localId };
}

async function checkLocalHealth(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    return false;
  }
}

function readTailscaleJson(tsBin) {
  const statusJson = JSON.parse(execFileSync(tsBin, ["status", "--json"], { encoding: "utf8", timeout: 5000 }));
  const serveJson = JSON.parse(execFileSync(tsBin, ["serve", "status", "--json"], { encoding: "utf8", timeout: 5000 }));
  return { statusJson, serveJson };
}

/** A local pairing may only target the configured loopback origin. */
export function resolveLocalPairingOrigin(baseUrl) {
  const parsed = new URL(baseUrl);
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    !["127.0.0.1", "localhost"].includes(parsed.hostname) ||
    parsed.username || parsed.password || parsed.search || parsed.hash ||
    parsed.pathname !== "/"
  ) {
    throw new Error("Local pairing requires a configured loopback HTTP(S) origin without credentials or a path.");
  }
  return parsed.origin;
}

async function main() {
  const { flags } = parseArgs(process.argv.slice(2));
  const wantsJson = flags.json === "true";
  if (!wantsJson && !process.stdout.isTTY) {
    console.error("Refusing to print a one-time pairing code to non-interactive output.");
    console.error("Run `nexusctl pair` in an interactive terminal, or pass --json explicitly.");
    process.exit(1);
  }

  const { dotenv } = loadNexusDotenv();
  const gatewayEnv = buildGatewayEnv(dotenv);
  if (flags.local === "true") {
    if (!wantsJson || flags.origin !== undefined || flags["apply-serve"] !== undefined || flags["skip-origin-check"] !== undefined) {
      console.error("Local pairing requires --json true and cannot override the origin or skip verification.");
      process.exit(1);
    }
    const origin = resolveLocalPairingOrigin(gatewayEnv.baseUrl);
    const verified = await verifyPairingOrigin({ origin, localBaseUrl: origin });
    if (!verified.ok) {
      console.error("Local Nexus identity or health verification failed.");
      process.exit(1);
    }
    const pairing = await requestJson({
      method: "POST",
      endpoint: "/api/devices/pairing",
      env: { ...gatewayEnv, baseUrl: origin },
      body: { origin },
      sensitive: true
    });
    if (pairing.serverId !== verified.serverId || pairing.origin !== origin) {
      console.error("Local pairing response does not match the verified server.");
      process.exit(1);
    }
    console.log(JSON.stringify(pairing));
    return;
  }
  const urlParsed = new URL(gatewayEnv.baseUrl);
  const localPort = Number.parseInt(urlParsed.port || "18889", 10);

  const healthy = await checkLocalHealth(gatewayEnv.baseUrl);
  if (!healthy) {
    console.error(`Nexus server is not responding at ${gatewayEnv.baseUrl}/health.`);
    console.error("Start the server first (e.g. `nexusctl ensure` or `pnpm start`), then re-run `nexusctl pair`.");
    process.exit(1);
  }

  const tsBin = findTailscaleBin();
  let origin = typeof flags.origin === "string" ? flags.origin.trim().replace(/\/+$/, "") : "";
  if (!origin) {
    if (!tsBin) {
      console.error("Tailscale CLI not found. Install and sign in to Tailscale, or pass --origin https://<host>.<tailnet>.ts.net[:port].");
      process.exit(1);
    }

    let statusJson, serveJson;
    try {
      ({ statusJson, serveJson } = readTailscaleJson(tsBin));
    } catch (error) {
      console.error(`Failed to inspect Tailscale state: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }

    const inspection = inspectTailscaleServeState({ statusJson, serveJson, localPort });
    if (!inspection.connected) {
      console.error(`Tailscale is not connected (state=${inspection.backendState}). Run \`tailscale up\` and enable MagicDNS/HTTPS first.`);
      process.exit(1);
    }

    if (inspection.existingOrigin) {
      origin = inspection.existingOrigin;
      console.error(`Reusing existing private Tailscale Serve mapping: ${origin} -> http://127.0.0.1:${localPort}`);
    } else if (inspection.suggestedPort && inspection.suggestedOrigin) {
      const cmdArgs = ["serve", "--bg", `--https=${inspection.suggestedPort}`, `http://127.0.0.1:${localPort}`];
      console.error(`No private Tailscale Serve mapping found for http://127.0.0.1:${localPort}.`);
      console.error(`Proposed command (will not touch existing ports ${inspection.usedPorts.join(", ") || "none"}):`);
      console.error(`  tailscale ${cmdArgs.join(" ")}`);
      let approved = flags["apply-serve"] === "true";
      if (!approved && process.stdin.isTTY) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
        const answer = (await rl.question("Apply this Tailscale Serve mapping now? [y/N]: ")).trim().toLowerCase();
        rl.close();
        approved = answer === "y" || answer === "yes";
      }
      if (!approved) {
        console.error("Skipped Serve configuration. Apply the command above (or re-run with --apply-serve) to continue.");
        process.exit(0);
      }
      execFileSync(tsBin, cmdArgs, { stdio: ["ignore", "ignore", "inherit"], timeout: 15_000 });
      origin = inspection.suggestedOrigin;
    } else {
      console.error("Could not find a free HTTPS port for Tailscale Serve.");
      process.exit(1);
    }
  }

  if (flags["skip-origin-check"] === "true") {
    console.error("WARNING: --skip-origin-check set; HTTPS reachability and server identity of the origin were NOT verified.");
  } else {
    const verified = await verifyPairingOrigin({ origin, localBaseUrl: gatewayEnv.baseUrl });
    if (!verified.ok) {
      console.error(`Origin check failed: ${verified.reason}`);
      console.error("Fix the Tailscale Serve/HTTPS setup (or pass --skip-origin-check for offline testing only).");
      process.exit(1);
    }
  }

  const pairing = await requestJson({
    method: "POST",
    endpoint: "/api/devices/pairing",
    env: gatewayEnv,
    body: { origin }
  });

  if (wantsJson) {
    console.log(JSON.stringify(pairing, null, 2));
    return;
  }

  const darkTerminal = flags["qr-light-terminal"] !== "true";
  console.log("");
  console.log("Nexus Mobile Pairing Ready (expires in 5 minutes, single-use)");
  console.log("---------------------------------------------------------------");
  console.log(`Origin:    ${pairing.origin}`);
  console.log(`Server ID: ${pairing.serverId}`);
  console.log(`Expires:   ${pairing.expiresAt}`);
  console.log("");
  console.log("Scan with Nexus Mobile:");
  console.log(renderTerminalQr(pairing.qrPayload, { darkTerminal }));
  console.log("");
  console.log("Manual Connect payload:");
  console.log(pairing.qrPayload);
  console.log("");
  console.log("Security note: Do not copy this one-time code into logs or chat messages.");
  console.log("If the QR does not scan on a light-background terminal, re-run with --qr-light-terminal.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
