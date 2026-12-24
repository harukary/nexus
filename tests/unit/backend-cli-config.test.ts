import { expect, it } from "vitest";
import { configToEnvOverrides, nexusConfigSchema } from "../../src/config/product-config.js";

it("resolves backend CLI paths from explicit config without requiring separate installs", () => {
  const config = nexusConfigSchema.parse({
    backends: {
      codex: { command: "/global/codex" },
      opencode: { command: "/global/opencode" },
      claude: { command: "/global/claude" }
    }
  });
  expect(configToEnvOverrides(config)).toMatchObject({
    CODEX_COMMAND: "/global/codex",
    OPENCODE_COMMAND: "/global/opencode",
    CLAUDE_COMMAND: "/global/claude"
  });
});

it("keeps command discovery as the default when no paths are configured", () => {
  const env = configToEnvOverrides(nexusConfigSchema.parse({}));
  expect(env).not.toHaveProperty("CODEX_COMMAND");
  expect(env).not.toHaveProperty("OPENCODE_COMMAND");
  expect(env).not.toHaveProperty("CLAUDE_COMMAND");
});
