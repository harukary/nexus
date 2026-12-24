import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { safeChildEnvironment } from "../config/secret-resolver.mjs";

const secretText = z.string().min(1).max(64 * 1024).regex(/^[^\r\n\u0000]+$/);
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

export const mcpOAuthGrantSchema = z
  .object({
    url: z.string().url(),
    resource: z.string().url(),
    issuer: z.string().url(),
    authorizationEndpoint: z.string().url(),
    tokenEndpoint: z.string().url(),
    clientId: z.string().min(1).max(2048),
    issuedClientSecret: secretText.optional(),
    configuredClient: z.boolean(),
    clientSecretEnv: envName.optional(),
    basicAuthOnly: z.boolean(),
    scopes: z.array(z.string().min(1).max(256)).max(32),
    accessToken: secretText,
    refreshToken: secretText.optional(),
    expiresAt: z.number().finite().int().positive().nullable(),
  })
  .strict();

export type McpOAuthGrant = z.infer<typeof mcpOAuthGrantSchema>;

export interface McpOAuthVault {
  read(id: string): Promise<McpOAuthGrant | undefined>;
  write(id: string, grant: McpOAuthGrant): Promise<void>;
  delete(id: string): Promise<void>;
}

const exec = promisify(execFile);
const notFound = (error: unknown) =>
  String((error as { stderr?: string })?.stderr ?? "").includes("The specified item could not be found");
const validId = (id: string) => /^mcp_[a-f0-9]{32}$/.test(id);

export class KeychainMcpOAuthVault implements McpOAuthVault {
  private readonly service: string;

  constructor(
    home: string,
    private readonly repoRoot: string,
  ) {
    this.service =
      "nexus.mcp.gateway.oauth." + createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 32);
  }

  private check(id: string): void {
    if (process.platform !== "darwin" || !validId(id)) {
      throw new Error("mcp_oauth_vault_unavailable");
    }
  }

  async read(id: string): Promise<McpOAuthGrant | undefined> {
    this.check(id);
    try {
      const result = await exec(
        "/usr/bin/security",
        ["find-generic-password", "-a", id, "-s", this.service, "-w"],
        { timeout: 10_000, maxBuffer: 256 * 1024, env: safeChildEnvironment() },
      );
      return mcpOAuthGrantSchema.parse(JSON.parse(result.stdout));
    } catch (error) {
      if (notFound(error)) return undefined;
      throw new Error("mcp_oauth_vault_unavailable");
    }
  }

  async write(id: string, grant: McpOAuthGrant): Promise<void> {
    this.check(id);
    const data = JSON.stringify(mcpOAuthGrantSchema.parse(grant));
    // Pass secrets only on private stdin of the Swift helper, never in argv.
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        "/usr/bin/xcrun",
        ["swift", path.join(this.repoRoot, "scripts", "macos-keychain-write.swift"), this.service, id],
        { stdio: ["pipe", "ignore", "ignore"], env: safeChildEnvironment() },
      );
      let failed = false;
      const stop = () => {
        failed = true;
        child.kill("SIGKILL");
      };
      const timer = setTimeout(stop, 20_000);
      child.once("error", () => {
        failed = true;
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0 && !failed) resolve();
        else reject(new Error("mcp_oauth_vault_unavailable"));
      });
      child.stdin.once("error", stop);
      child.stdin.end(data);
    });
  }

  async delete(id: string): Promise<void> {
    this.check(id);
    try {
      await exec("/usr/bin/security", ["delete-generic-password", "-a", id, "-s", this.service], {
        timeout: 10_000,
        maxBuffer: 64 * 1024,
        env: safeChildEnvironment(),
      });
    } catch (error) {
      if (!notFound(error)) throw new Error("mcp_oauth_vault_unavailable");
    }
  }
}

export class InMemoryMcpOAuthVault implements McpOAuthVault {
  private readonly items = new Map<string, McpOAuthGrant>();

  async read(id: string): Promise<McpOAuthGrant | undefined> {
    const grant = this.items.get(id);
    return grant ? structuredClone(grant) : undefined;
  }

  async write(id: string, grant: McpOAuthGrant): Promise<void> {
    this.items.set(id, structuredClone(mcpOAuthGrantSchema.parse(grant)));
  }

  async delete(id: string): Promise<void> {
    this.items.delete(id);
  }
}
