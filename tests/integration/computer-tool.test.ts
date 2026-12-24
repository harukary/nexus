import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const toolPath = path.join(repoRoot, "scripts/cli/computer/computer-tool.mjs");
const cleanupDirs: string[] = [];

function fixture({ downloadExit = 0, installerExit = 0, driver = "ok" }:
  { downloadExit?: number; installerExit?: number; driver?: "ok" | "missing" | "not-executable" | "broken" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-priority-"));
  cleanupDirs.push(dir);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const driverPath = path.join(dir, "fixture-driver");
  const installerRan = path.join(dir, "installer-ran");
  const probeLog = path.join(dir, "probe.json");
  // The real bash executes only this local fixture; curl never accesses the network.
  const installer = `printf ran > "$FIXTURE_INSTALLER_RAN"\n` +
    (driver === "missing" ? "" : `cat > "$NEXUS_COMPUTER_DRIVER_COMMAND" <<'DRIVER'\n#!${process.execPath}\n` +
      `const fs = require("node:fs");\n` +
      `fs.writeFileSync(process.env.FIXTURE_PROBE_LOG, JSON.stringify(process.argv.slice(2)));\n` +
      `process.exit(${driver === "broken" ? 9 : 0});\nDRIVER\n` +
      (driver === "not-executable" ? "" : `chmod +x "$NEXUS_COMPUTER_DRIVER_COMMAND"\n`)) +
    `exit ${installerExit}\n`;
  fs.writeFileSync(path.join(bin, "curl"), `#!${process.execPath}\n` +
    `process.stdout.write(${JSON.stringify(installer)});\nprocess.exit(${downloadExit});\n`, { mode: 0o755 });
  const result = spawnSync(process.execPath, [toolPath, "install-driver"], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      NEXUS_HOME: path.join(dir, "isolated-nexus"),
      NEXUS_WORKSPACE_DIR: dir,
      NEXUS_COMPUTER_INSTALL_URL: "https://fixture.invalid/installer.sh",
      NEXUS_COMPUTER_DRIVER_COMMAND: driverPath,
      NEXUS_COMPUTER_DRIVER_ARGS: '["--fixture-prefix"]',
      FIXTURE_INSTALLER_RAN: installerRan,
      FIXTURE_PROBE_LOG: probeLog
    }
  });
  return { result, installerRan, probeLog, driverPath };
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("computer priority C03 installer", () => {
  it("does not execute even a complete installer body when curl fails", () => {
    const { result, installerRan } = fixture({ downloadExit: 22 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("installer download failed with exit code 22");
    expect(result.stdout).not.toContain('"installed"');
    expect(fs.existsSync(installerRan)).toBe(false);
  });

  it("rejects a nonzero installer before probing the driver", () => {
    const { result, installerRan, probeLog } = fixture({ installerExit: 7 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("install failed with exit code 7");
    expect(fs.existsSync(installerRan)).toBe(true);
    expect(fs.existsSync(probeLog)).toBe(false);
    expect(result.stdout).not.toContain('"installed"');
  });

  it.each(["missing", "not-executable", "broken"] as const)("rejects installer success with a %s driver", (driver) => {
    const { result, installerRan } = fixture({ driver });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("configured driver is not executable or --version failed");
    expect(fs.existsSync(installerRan)).toBe(true);
    expect(result.stdout).not.toContain('"installed"');
  });

  it("reports installed only after the configured driver and its args pass the version probe", () => {
    const { result, probeLog, driverPath } = fixture();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      status: "installed", command: driverPath, installUrl: "https://fixture.invalid/installer.sh"
    });
    expect(JSON.parse(fs.readFileSync(probeLog, "utf8"))).toEqual(["--fixture-prefix", "--version"]);
  });
});
