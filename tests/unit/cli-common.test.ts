import { describe, expect, it } from "vitest";
// @ts-expect-error Untyped CLI module.
import { parseArgs } from "../../scripts/cli/lib/cli-common.mjs";

describe("cli-common parseArgs", () => {
  it("preserves legacy parsing without options", () => {
    expect(parseArgs(["cmd", "--confirm", "true", "--name=alice", "--flag"]))
      .toEqual({ positional: ["cmd"], flags: { confirm: "true", name: "alice", flag: "true" } });
    expect(parseArgs(["--empty", ""])).toEqual({ positional: [], flags: { empty: "" } });
  });

  it("prevents boolean flags from consuming the following positional argument", () => {
    const opts = { booleans: ["stdin", "confirm", "pretty", "full", "delete-after-run"] };
    expect(parseArgs(["--stdin", "thread-1"], opts))
      .toEqual({ positional: ["thread-1"], flags: { stdin: "true" } });
    expect(parseArgs(["--confirm", "id-1"], opts))
      .toEqual({ positional: ["id-1"], flags: { confirm: "true" } });
    expect(parseArgs(["--pretty", "list", "--full", "item"], opts))
      .toEqual({ positional: ["list", "item"], flags: { pretty: "true", full: "true" } });
    expect(parseArgs(["--delete-after-run", "create"], opts))
      .toEqual({ positional: ["create"], flags: { "delete-after-run": "true" } });
  });

  it("still accepts explicit true/false values for boolean flags", () => {
    const opts = { booleans: ["confirm", "stdin", "pretty"] };
    expect(parseArgs(["--confirm", "true", "id-1"], opts))
      .toEqual({ positional: ["id-1"], flags: { confirm: "true" } });
    expect(parseArgs(["--confirm", "false", "--stdin=false", "--pretty=true"], opts))
      .toEqual({ positional: [], flags: { confirm: "false", stdin: "false", pretty: "true" } });
  });

  it("supports repeatable flags via multiple option", () => {
    const opts = { multiple: ["option"], booleans: ["pretty"] };
    expect(parseArgs(["ask", "--option", "Approve", "--option", "Decline", "--option=Defer", "--pretty"], opts))
      .toEqual({
        positional: ["ask"],
        flags: { option: ["Approve", "Decline", "Defer"], pretty: "true" }
      });
    expect(parseArgs(["ask", "--option"], opts))
      .toEqual({ positional: ["ask"], flags: { option: [undefined] } });
    expect(parseArgs(["ask", "--option", ""], opts))
      .toEqual({ positional: ["ask"], flags: { option: [""] } });
  });
});
