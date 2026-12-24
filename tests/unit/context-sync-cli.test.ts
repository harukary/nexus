import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseContextSyncCliArgs, resolveTargetCwdFromArgs } from "../../scripts/context-sync-cli.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("context-sync-cli", () => {
  it("parses --cwd in pnpm double-dash form", () => {
    expect(parseContextSyncCliArgs(["--", "--cwd", "/tmp/example"])).toEqual({
      cwdArgs: ["--cwd", "/tmp/example"],
      explicitCwd: "/tmp/example"
    });
  });

  it("parses the equals form without altering the forwarded argument", () => {
    expect(parseContextSyncCliArgs(["--cwd=/tmp/example"])).toEqual({
      cwdArgs: ["--cwd=/tmp/example"],
      explicitCwd: "/tmp/example"
    });
  });

  it("rejects an unknown option and missing cwd value", () => {
    expect(() => parseContextSyncCliArgs(["--bogus"])).toThrow("unknown option: --bogus");
    expect(() => parseContextSyncCliArgs(["--cwd"])).toThrow("missing value for --cwd");
  });

  it("accepts a positional repo path when enabled", () => {
    expect(parseContextSyncCliArgs(["/tmp/example"], { allowPositionalPath: true })).toEqual({
      cwdArgs: [],
      explicitCwd: "/tmp/example"
    });
  });

  it("rejects positional repo paths when disabled", () => {
    expect(() => parseContextSyncCliArgs(["/tmp/example"])).toThrow("unknown option: /tmp/example");
  });

  it("rejects extra arguments after an explicit cwd", () => {
    expect(() => parseContextSyncCliArgs(["--cwd", "/tmp/example", "/tmp/extra"], { allowPositionalPath: true })).toThrow(
      "unexpected extra argument: /tmp/extra"
    );
  });

  it("rejects extra arguments after an explicit --cwd=value target", () => {
    expect(() =>
      parseContextSyncCliArgs(["--cwd=/tmp/example", "/tmp/extra"], { allowPositionalPath: true })
    ).toThrow("unexpected extra argument: /tmp/extra");
  });

  it("realpath-normalizes existing target paths", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "context-sync-cli-"));
    tempDirs.push(tempDir);

    expect(resolveTargetCwdFromArgs([tempDir])).toBe(fs.realpathSync.native(tempDir));
  });
});
