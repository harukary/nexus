#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { buildGatewayEnv, loadNexusDotenv, parseArgs, requestJson } from "../lib/cli-common.mjs";

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const subcommand = positional[0] ?? "list";
  const dotenv = loadNexusDotenv();
  const env = buildGatewayEnv(dotenv);

  if (subcommand === "list") {
    const res = await requestJson({ method: "GET", endpoint: "/api/devices", env });
    if (flags.json === "true") {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const devices = Array.isArray(res?.devices) ? res.devices : [];
    if (devices.length === 0) {
      console.log("No paired mobile devices.");
      return;
    }
    for (const d of devices) {
      const status = d.revokedAt ? `revoked (${d.revokedAt})` : "active";
      console.log(`${d.id}\t${d.name}\t${d.platform ?? "unknown"}\t${status}\tlastUsed=${d.lastUsedAt ?? "-"}`);
    }
    return;
  }

  if (subcommand === "revoke") {
    const deviceId = positional[1];
    if (!deviceId) {
      console.error("Usage: nexusctl devices revoke <deviceId>");
      process.exit(2);
    }
    const res = await requestJson({
      method: "DELETE",
      endpoint: `/api/devices/${encodeURIComponent(deviceId)}`,
      env
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.error("Usage: nexusctl devices [list | revoke <deviceId>]");
  process.exit(2);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
