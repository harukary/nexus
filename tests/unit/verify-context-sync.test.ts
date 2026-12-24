import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { buildStepArgs, main, parseTargetCwd } from "../../scripts/verify-context-sync.js";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const scriptPath = path.join(repoRoot, "scripts", "verify-context-sync.ts");
const tsxPath = path.join(repoRoot, "node_modules", ".bin", "tsx");

describe("verify-context-sync", () => {
  it("forwards --cwd in pnpm double-dash form", () => {
    const cwdArgs = parseTargetCwd(["--", "--cwd", "/tmp/example"]);
    const [bin, args] = buildStepArgs(["pnpm", "context:sync:refresh"], cwdArgs);

    expect(bin).toBe("pnpm");
    expect(args).toEqual(["context:sync:refresh", "--", "--cwd", "/tmp/example"]);
  });

  it("accepts --cwd=value form", () => {
    expect(parseTargetCwd(["--cwd=/tmp/example"])).toEqual(["--cwd=/tmp/example"]);
  });

  it("accepts a positional repo path and normalizes it into forwarded --cwd args", () => {
    expect(parseTargetCwd(["/tmp/example"])).toEqual(["--cwd", "/tmp/example"]);
  });

  it("leaves step args untouched when no cwd is provided", () => {
    const [bin, args] = buildStepArgs(["pnpm", "test:context-sync"], []);

    expect(bin).toBe("pnpm");
    expect(args).toEqual(["test:context-sync"]);
  });


  it("runs refresh, check, then test-context in order", () => {
    const calls: Array<[string, string[]]> = [];

    main(["--", "--cwd", "/tmp/example"], {
      validateTarget: () => {},
      run: (bin, args) => {
        calls.push([bin, args]);
        return { status: 0 };
      },
      exit: (code) => {
        throw new Error(`unexpected exit: ${code}`);
      }
    });

    expect(calls).toEqual([
      ["pnpm", ["context:sync:refresh", "--", "--cwd", "/tmp/example"]],
      ["pnpm", ["context:sync:check", "--", "--cwd", "/tmp/example"]],
      ["pnpm", ["test:context-sync"]]
    ]);
  });


  it("stops on the first failed step", () => {
    const calls: Array<[string, string[]]> = [];

    expect(() =>
      main(["--cwd=/tmp/example"], {
      validateTarget: () => {},
        run: (bin, args) => {
          calls.push([bin, args]);
          return { status: calls.length === 2 ? 3 : 0 };
        },
        exit: (code) => {
          throw new Error(`exit:${code}`);
        }
      })
    ).toThrow("exit:3");

    expect(calls).toEqual([
      ["pnpm", ["context:sync:refresh", "--", "--cwd=/tmp/example"]],
      ["pnpm", ["context:sync:check", "--", "--cwd=/tmp/example"]]
    ]);
  });

  it("reports parse failures as NG and exits 1", () => {
    const errors: string[] = [];

    expect(() =>
      main(["--bogus"], {
        error: (message) => {
          errors.push(message);
        },
        exit: (code) => {
          throw new Error(`exit:${code}`);
        }
      })
    ).toThrow("exit:1");

    expect(errors).toEqual(["NG  unknown option: --bogus"]);
  });



  it("fails on a positional target outside any git repo", { timeout: 15000 }, () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-context-sync-norepo-"));
    const realTempDir = fs.realpathSync.native(tempDir);

    let failure = "";
    try {
      execFileSync(tsxPath, [scriptPath, tempDir], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: "pipe"
      });
    } catch (error) {
      failure = (error as { stderr?: string }).stderr ?? "";
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    expect(failure).toContain(`NG  no git repo root found for ${realTempDir}`);
  });




});
