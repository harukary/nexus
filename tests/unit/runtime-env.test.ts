import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveRuntimeEnv } from "../../src/config/runtime-env.js";
import { defaultNexusHome } from "../../src/config/paths.js";
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((p) => fs.rmSync(p, { recursive: true, force: true })));
it("defaults to the user home, independent of the repository", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-env-local-")); dirs.push(root);
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = root;
    expect(defaultNexusHome()).toBe(path.join(root, ".nexus"));
    expect(resolveRuntimeEnv({}).envRaw.NEXUS_HOME).toBe(path.join(root, ".nexus"));
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});
it("preserves legacy ACP launch settings independently and rejects conflicting migration overrides",()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"runtime-env-permissions-"));dirs.push(root);
  fs.writeFileSync(path.join(root,"config.jsonc"),JSON.stringify({security:{sandboxMode:"danger-full-access",approvalPolicy:"on-request"},backends:{antigravity:{enabled:true}}}));
  const resolved=resolveRuntimeEnv({NEXUS_HOME:root});
  expect(resolved.envRaw).toMatchObject({CODEX_APPROVAL_POLICY:"on-request",ANTIGRAVITY_APPROVAL_POLICY:"on-request",ANTIGRAVITY_TERMINAL_SANDBOX:"false"});
  expect(()=>resolveRuntimeEnv({NEXUS_HOME:root,CODEX_APPROVAL_POLICY:"never"})).toThrow("conflicting legacy");
  fs.writeFileSync(path.join(root,"config.jsonc"),JSON.stringify({backends:{codex:{sandboxMode:"workspace-write",approvalPolicy:"on-failure"},antigravity:{enabled:true,permissions:{approvalPolicy:"on-request",terminalSandbox:true}}}}));
  expect(resolveRuntimeEnv({NEXUS_HOME:root}).envRaw).toMatchObject({CODEX_SANDBOX_MODE:"workspace-write",CODEX_APPROVAL_POLICY:"on-failure",ANTIGRAVITY_APPROVAL_POLICY:"on-request",ANTIGRAVITY_TERMINAL_SANDBOX:"true"});
});

it("uses the same explicit env > config > home dotenv priority without executing dotenv", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-env-")); dirs.push(root);
  fs.writeFileSync(path.join(root, ".env"), 'GATEWAY_PORT=19000\nLITERAL="$(touch should-not-exist)"\n');
  fs.writeFileSync(path.join(root, "config.jsonc"), JSON.stringify({ version: 1, server: { port: 19001 } }));
  const first = resolveRuntimeEnv({ NEXUS_HOME: root });
  expect(first.envRaw.GATEWAY_PORT).toBe("19001");
  expect(first.envRaw.LITERAL).toBe("$(touch should-not-exist)");
  expect(resolveRuntimeEnv({ NEXUS_HOME: root, GATEWAY_PORT: "19002" }).envRaw.GATEWAY_PORT).toBe("19002");
  expect(resolveRuntimeEnv(first.envRaw).envRaw).toEqual(first.envRaw);
});
