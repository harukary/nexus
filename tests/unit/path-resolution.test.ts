import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  defaultCodexHome,
  defaultClaudeHome,
  defaultOpencodeHome,
  resolvePathLikeFromBase
} from "../../src/config/paths.js";
import {
  resolveNexusContextHome,
  resolveOptionalPath,
  resolveSharedContextRoots
} from "../../src/context/shared-context-policy.js";

describe("path resolution contracts", () => {
  it("resolves explicit home-like paths from config helpers", () => {
    const base = path.join(os.tmpdir(), "nexus-path-base");

    expect(resolvePathLikeFromBase("relative/codex", base)).toBe(path.join(base, "relative", "codex"));
    expect(resolvePathLikeFromBase("/tmp/absolute-codex", base)).toBe("/tmp/absolute-codex");
    expect(resolvePathLikeFromBase("~/codex-home", base)).toBe(path.join(os.homedir(), "codex-home"));
  });

  it("keeps default generated homes under NEXUS_HOME in config helpers", () => {
    const nexusHome = path.join(os.tmpdir(), "nexus-home");

    expect(defaultCodexHome(nexusHome)).toBe(path.join(nexusHome, ".codex"));
    expect(defaultOpencodeHome(nexusHome)).toBe(path.join(nexusHome, ".config", "opencode"));
    expect(defaultClaudeHome(nexusHome)).toBe(path.join(nexusHome, ".claude"));
  });

  it("resolves shared context roots with current NEXUS_CONTEXT_HOME and NEXUS_HOME defaults", () => {
    const nexusContextHome = path.join(os.tmpdir(), "nexus-context");
    const nexusHome = path.join(os.tmpdir(), "nexus-home");

    expect(
      resolveSharedContextRoots({
        NEXUS_CONTEXT_HOME: nexusContextHome,
        NEXUS_HOME: nexusHome
      })
    ).toEqual({
      nexusHome,
      nexusContextHome,
      codexHome: path.join(nexusHome, ".codex"),
      opencodeHome: path.join(nexusContextHome, ".config", "opencode"),
      claudeHome: path.join(nexusHome, ".claude")
    });
  });

  it("lets explicit CODEX_HOME and OPENCODE_HOME override shared context defaults", () => {
    const nexusContextHome = path.join(os.tmpdir(), "nexus-context");
    const nexusHome = path.join(os.tmpdir(), "nexus-home");
    const codexHome = path.join(os.tmpdir(), "explicit-codex");
    const opencodeHome = path.join(os.tmpdir(), "explicit-opencode");

    expect(
      resolveSharedContextRoots({
        NEXUS_CONTEXT_HOME: nexusContextHome,
        NEXUS_HOME: nexusHome,
        CODEX_HOME: codexHome,
        OPENCODE_HOME: opencodeHome
      })
    ).toEqual({
      nexusHome,
      nexusContextHome,
      codexHome,
      opencodeHome,
      claudeHome: path.join(nexusHome, ".claude")
    });
  });

  it("uses explicit NEXUS_CONTEXT_HOME, then NEXUS_HOME, then ~/.nexus", () => {
    const explicit = path.join(os.tmpdir(), "explicit-context");
    const nexusHome = path.join(os.tmpdir(), "custom-nexus-home");

    expect(resolveNexusContextHome(explicit, nexusHome)).toBe(explicit);
    expect(resolveNexusContextHome("", nexusHome)).toBe(nexusHome);
    expect(resolveSharedContextRoots({ NEXUS_HOME: nexusHome })).toEqual({
      nexusHome,
      nexusContextHome: nexusHome,
      codexHome: path.join(nexusHome, ".codex"),
      opencodeHome: path.join(nexusHome, ".config", "opencode"),
      claudeHome: path.join(nexusHome, ".claude"),
    });
    expect(resolveOptionalPath("", explicit)).toBe(explicit);
  });
});
