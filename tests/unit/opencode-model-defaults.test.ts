import { afterEach, expect, it, vi } from "vitest";
import { OpencodeClient } from "../../src/backends/opencode/client.js";

const clients: OpencodeClient[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map(client => client.close())); });
function fixture() {
  const client = new OpencodeClient({ command: "unused", args: [], cwd: "/wrong-global-directory", env: {},
    resolveSessionBinding: () => null, resolveSessionDirectory: () => null,
    rememberSessionBinding() {}, forgetSessionBinding() {} });
  clients.push(client);
  const internal = client as any;
  let selected: Record<string, string> | undefined = { providerID: "custom", id: "previous", variant: "high" };
  internal.sessionState.set("session", { workspaceId: "default", conversationId: "conversation", activeTurnId: null, directory: "/project" });
  const request = vi.fn(async (url: string, input: any): Promise<unknown> => {
    if (url === "/session/session" && input.method === "GET") return { model: selected };
    if (url === "/model/default") {
      expect(input.directory).toBe("/project");
      return { providerID: "default-provider", id: "default-model" };
    }
    if (url === "/session/session/model") { selected = input.json.model; return undefined; }
    throw new Error("unexpected request " + url);
  });
  internal.request = request;
  return { request, internal, selected: () => selected };
}

it("clears a persisted custom model and reasoning selection using the native directory default", async () => {
  const f = fixture();
  await f.internal.switchSessionModel("session", undefined, true);
  expect(f.selected()).toEqual({ providerID: "default-provider", id: "default-model" });
});

it("applies reasoning-only overrides to the default model rather than a stale selection", async () => {
  const f = fixture();
  await f.internal.switchSessionModel("session", { reasoningEffort: "low" }, true);
  expect(f.selected()).toEqual({ providerID: "default-provider", id: "default-model", variant: "low" });
});

it("an explicit model without effort replaces the old variant", async () => {
  const f = fixture();
  await f.internal.switchSessionModel("session", { model: "custom/next" }, true);
  expect(f.selected()).toEqual({ providerID: "custom", id: "next" });
});

it("does not change a fresh session with no overrides", async () => {
  const f = fixture();
  await f.internal.switchSessionModel("session", undefined, false);
  expect(f.request).not.toHaveBeenCalled();
});

it("does not submit a stale selection when the native default is unavailable", async () => {
  const f = fixture();
  f.request.mockImplementation(async (url: string) => url === "/model/default" ? null : { model: { providerID: "custom", id: "previous" } });
  await expect(f.internal.switchSessionModel("session", undefined, true)).rejects.toThrow("default model is unavailable");
  expect(f.request.mock.calls.some(([url, input]) => url.endsWith("/model") && input.method === "POST")).toBe(false);
});
