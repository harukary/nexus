import fs from "node:fs";
import path from "node:path";

/**
 * The running gateway publishes the port and credential it accepts so local CLI calls do not
 * query the secret provider on every invocation. The file is owner-only, replaced atomically,
 * and removed by the publishing process on shutdown. Readers live in scripts/cli/lib/cli-common.mjs.
 */
export function gatewayRuntimeFilePath(nexusHome: string): string {
  return path.join(nexusHome, "run", "gateway-credential.json");
}

export function publishGatewayRuntime(input: { nexusHome: string; port: number; token: string; pid?: number }): void {
  const file = gatewayRuntimeFilePath(input.nexusHome);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}`;
  fs.rmSync(temp, { force: true });
  fs.writeFileSync(temp, JSON.stringify({ version: 1, pid: input.pid ?? process.pid, port: input.port, token: input.token }), {
    mode: 0o600,
    flag: "wx"
  });
  fs.renameSync(temp, file);
}

export function withdrawGatewayRuntime(nexusHome: string, pid: number = process.pid): void {
  const file = gatewayRuntimeFilePath(nexusHome);
  let owner: unknown;
  try {
    owner = (JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown }).pid;
  } catch {
    return;
  }
  if (owner === pid) fs.rmSync(file, { force: true });
}
