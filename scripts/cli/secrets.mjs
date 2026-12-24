#!/usr/bin/env node
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadNexusDotenv } from "./lib/cli-common.mjs";
import { createSecretResolver, safeChildEnvironment, SecretResolutionError, BITWARDEN_BOOTSTRAP_KEYS } from "../../src/config/secret-resolver.mjs";

const usage = `Usage:
  nexus secrets check KEY [KEY ...]
  nexus secrets run [--line-delimited] --env ENV=KEY [--env ENV=KEY ...] -- command [args...]
  nexus secrets run [--line-delimited] --env KEY -- command [args...]`;
const namePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const reserved = new Set(BITWARDEN_BOOTSTRAP_KEYS);
const validName = name => namePattern.test(name ?? "") && !reserved.has(name);

function parseRun(args) {
  const mappings = new Map();
  let lineDelimited = false;
  while (args[0] === "--env" || args[0] === "--line-delimited") {
    const flag = args.shift();
    if (flag === "--line-delimited") { lineDelimited = true; continue; }
    const raw = args.shift() ?? "";
    const [target, key = target, ...rest] = raw.split("=");
    if (rest.length || !validName(target) || !validName(key) || mappings.has(target)) throw new Error("Invalid or duplicate secret mapping");
    mappings.set(target, key);
  }
  if (args.shift() !== "--" || !args.length || !mappings.size) throw new Error(usage);
  return { mappings, lineDelimited, command: args[0], args: args.slice(1) };
}

// Exact byte-sequence redaction, including a value split across output chunks.
// Holds back only the longest trailing prefix of a secret so interactive and
// line-delimited stdio protocols (such as MCP) are never stalled waiting for
// future bytes. With lineDelimited=true, multiline secrets are matched in their
// JSON-escaped single-line form so a newline terminator never stalls stdout
// waiting for the next line.
// This is accidental-output protection, not protection from malicious commands
// or values transformed/encoded by the command.
export function redactSecrets(values, options = {}) {
  const lineDelimited = Boolean(options?.lineDelimited);
  const expanded = [];
  for (const value of values) {
    if (!value) continue;
    if (lineDelimited && /[\r\n]/.test(value)) {
      expanded.push(JSON.stringify(value).slice(1, -1));
    } else {
      expanded.push(value);
    }
  }
  const needles = [...new Set(expanded)].filter(Boolean).map(value => Buffer.from(value)).sort((a, b) => b.length - a.length);
  const maxRetain = Math.max(0, ...needles.map(value => value.length - 1));
  let pending = Buffer.alloc(0);
  function partialSuffixLength(buffer) {
    const maxLen = Math.min(maxRetain, buffer.length);
    for (let len = maxLen; len > 0; len--) {
      const start = buffer.length - len;
      for (const needle of needles) {
        if (needle.length <= len) continue;
        if (buffer.compare(needle, 0, len, start, buffer.length) === 0) return len;
      }
    }
    return 0;
  }
  function drain(stream, flush = false) {
    while (pending.length) {
      const hold = flush ? 0 : partialSuffixLength(pending);
      const limit = pending.length - hold;
      if (limit <= 0) break;
      let offset = limit;
      let match;
      for (const needle of needles) {
        const at = pending.indexOf(needle);
        if (at >= 0 && at < offset) { offset = at; match = needle; }
      }
      if (offset > 0) stream.push(pending.subarray(0, offset));
      if (match) {
        stream.push(Buffer.from("[REDACTED]"));
        pending = pending.subarray(offset + match.length);
      } else {
        pending = pending.subarray(offset);
      }
    }
  }
  return new Transform({
    transform(chunk, _encoding, callback) {
      pending = Buffer.concat([pending, chunk]);
      drain(this);
      callback();
    },
    flush(callback) { drain(this, true); callback(); }
  });
}

async function runCommand(resolver, source, spec) {
  const env = safeChildEnvironment(source);
  const values = [];
  for (const [target, key] of spec.mappings) {
    const value = resolver.resolve(key);
    if (value === undefined) {
      console.error("Secret missing: " + key);
      return 1;
    }
    env[target] = value;
    values.push(value);
  }
  const child = spawn(spec.command, spec.args, { env, stdio: ["inherit", "pipe", "pipe"] });
  const forward = signal => { if (child.exitCode === null && child.signalCode === null) child.kill(signal); };
  const onInt = () => forward("SIGINT");
  const onTerm = () => forward("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    const exited = new Promise((resolve, reject) => {
      child.once("error", () => reject(new Error("Cannot start target command")));
      child.once("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1)));
    });
    const [code] = await Promise.all([
      exited,
      pipeline(child.stdout, redactSecrets(values, { lineDelimited: spec.lineDelimited }), process.stdout, { end: false }),
      pipeline(child.stderr, redactSecrets(values), process.stderr, { end: false }),
    ]);
    return code;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
}

async function main(args) {
  const subcommand = args.shift();
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") { console.log(usage); return 0; }
  if (subcommand !== "check" && subcommand !== "run") throw new Error(usage);
  const { dotenv } = loadNexusDotenv();
  const resolver = createSecretResolver(dotenv);
  if (subcommand === "check") {
    if (!args.length || !args.every(validName)) throw new Error("Specify one or more valid secret names");
    const results = [...new Set(args)].map(name => ({ name, status: resolver.check(name) }));
    console.log(JSON.stringify({ secrets: results }));
    return results.some(row => !["present", "missing"].includes(row.status)) ? 2 : results.some(row => row.status === "missing") ? 1 : 0;
  }
  return await runCommand(resolver, dotenv, parseRun(args));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof SecretResolutionError ? error.message : error instanceof Error && [usage, "Invalid or duplicate secret mapping", "Specify one or more valid secret names", "Cannot start target command"].includes(error.message) ? error.message : "Secret operation failed");
    process.exitCode = 2;
  }
}
