import { describe, expect, it } from "vitest";

import { main } from "../../scripts/verify-shared-context-sync.js";

describe("verify-shared-context-sync", () => {
  it("runs shared refresh, check, and shared test steps in order", () => {
    const calls: Array<[string, string[]]> = [];

    main([], {
      run: (bin, args) => {
        calls.push([bin, args]);
        return { status: 0 };
      },
      exit: (code) => {
        throw new Error(`unexpected exit: ${code}`);
      }
    });

    expect(calls).toEqual([
      ["pnpm", ["context:publish"]],
      ["pnpm", ["context:check"]],
      ["pnpm", ["test:shared-context-sync"]],
      ["pnpm", ["test:sync-shared-context"]],
      ["pnpm", ["test:check-shared-context-sync"]]
    ]);
  });

  it("rejects positional arguments", () => {
    const errors: string[] = [];

    expect(() =>
      main(["/tmp/example"], {
        error: (message) => {
          errors.push(message);
        },
        exit: (code) => {
          throw new Error(`exit:${code}`);
        }
      })
    ).toThrow("exit:1");

    expect(errors).toEqual(["NG  shared verify does not accept arguments: /tmp/example"]);
  });
});
