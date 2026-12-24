import { describe, expect, it } from "vitest";

import { main } from "../../scripts/verify-all-context-sync.js";

describe("verify-all-context-sync", () => {
  it("runs shared verify first, then project-local verify", () => {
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
      ["pnpm", ["verify:shared-context-sync"]],
      ["pnpm", ["verify:context-sync"]]
    ]);
  });


  it("forwards explicit --cwd args only to project-local verify", () => {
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
      ["pnpm", ["verify:shared-context-sync"]],
      ["pnpm", ["verify:context-sync", "--", "--cwd", "/tmp/example"]]
    ]);
  });


  it("stops on the first failed step", () => {
    const calls: Array<[string, string[]]> = [];

    expect(() =>
      main([], {
        run: (bin, args) => {
          calls.push([bin, args]);
          return { status: 4 };
        },
        exit: (code) => {
          throw new Error(`exit:${code}`);
        }
      })
    ).toThrow("exit:4");

    expect(calls).toEqual([["pnpm", ["verify:shared-context-sync"]]]);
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



});
