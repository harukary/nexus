import { afterEach, expect, it, vi } from "vitest";
import { OpencodeClient } from "../../src/backends/opencode/client.js";

const turnId = "4273e93c-d78e-46e1-b5bf-716d251f0cb3";
const inputId = `msg_${turnId.replace(/-/g, "")}`;
const user = (id: string) => ({ id, type: "user", text: "input" });
const assistant = (id: string, completed = true) => ({
  id, type: "assistant", time: completed ? { completed: 1 } : {},
  content: [{ type: "text", text: id }]
});
const page = (data: unknown[], next: string | null = null) => ({
  data, cursor: { previous: null, next }
});
const response = (body: unknown) => new Response(JSON.stringify(body), {
  headers: { "content-type": "application/json" }
});
const clients: OpencodeClient[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map(client => client.close())); });

function fixture() {
  const streams: Array<{ method: string; payloadJson: string }> = [];
  const client = new OpencodeClient({
    command: "unused", args: [], cwd: "/tmp", env: {},
    resolveSessionBinding: () => null, resolveSessionDirectory: () => null,
    rememberSessionBinding: () => {}, forgetSessionBinding: () => {},
    onStreamEvent: event => streams.push(event)
  });
  clients.push(client);
  const internal = client as any;
  internal.ensureStarted = vi.fn(async () => {});
  internal.sessionState.set("session", {
    workspaceId: "default", conversationId: "conversation", directory: "/tmp", activeTurnId: turnId
  });
  const fetch = vi.fn(async (_url: string, _options: unknown): Promise<Response> => response(page([])));
  internal.fetchOpencode = fetch;
  const recover = () => internal.dispatchMissedCompletedMessages("session");
  const outputs = () => streams.map(event => JSON.parse(event.payloadJson));
  return { client, internal, fetch, recover, outputs };
}

it("recovers only the active input range with empty process-local receipts", async () => {
  const f = fixture();
  expect(f.internal.dispatchedMessageIds.size).toBe(0);
  f.fetch.mockImplementation(async () => response(page([
    assistant("future-output"), user("msg_future"), assistant("current-final"),
    assistant("unfinished", false), assistant("current-intermediate"), user(inputId),
    assistant("old-output"), user("msg_old")
  ])));
  await f.recover();
  expect(f.outputs()).toEqual([
    expect.objectContaining({ turnId, item: expect.objectContaining({ id: "current-intermediate" }) }),
    expect.objectContaining({ turnId, item: expect.objectContaining({ id: "current-final" }) })
  ]);
  expect([...f.internal.dispatchedMessageIds]).toEqual(["current-intermediate", "current-final"]);
  await f.recover();
  expect(f.outputs()).toHaveLength(2);
  expect(f.fetch.mock.calls.every(([url]) => url === "/session/session/message?limit=20&order=desc")).toBe(true);
});

it("finds the owned input on an older page and keeps the later user boundary across pages", async () => {
  const f = fixture();
  f.fetch.mockResolvedValueOnce(response(page([
    assistant("future-output"), user("msg_future"), assistant("current-final")
  ], "older/+ cursor"))).mockResolvedValueOnce(response(page([
    assistant("current-intermediate"), user(inputId), assistant("old-output"), user("msg_old")
  ], "unneeded")));
  await f.recover();
  expect(f.outputs().map(output => output.item.id)).toEqual(["current-intermediate", "current-final"]);
  expect(f.fetch.mock.calls.map(([url]) => url)).toEqual([
    "/session/session/message?limit=20&order=desc",
    "/session/session/message?limit=20&cursor=older%2F%2B%20cursor"
  ]);
});

it("does not attribute any history when the exact input is absent", async () => {
  const f = fixture();
  f.fetch.mockResolvedValueOnce(response(page([assistant("unrelated"), user("msg_other")], "older")))
    .mockResolvedValueOnce(response(page([assistant("old-output"), user("msg_old")])));
  await f.recover();
  expect(f.outputs()).toEqual([]);
  expect(f.internal.dispatchedMessageIds.size).toBe(0);
});

it("does not request history without an active input", async () => {
  const f = fixture();
  f.internal.sessionState.get("session").activeTurnId = null;
  await f.recover();
  expect(f.fetch).not.toHaveBeenCalled();
});

it.each(["turn", "reset", "close"])("discards recovery if %s changes while HTTP is awaited", async change => {
  const f = fixture();
  let release!: (value: Response) => void;
  f.fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const recovering = f.recover();
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  if (change === "turn") f.internal.sessionState.get("session").activeTurnId = "next-turn";
  if (change === "reset") {
    const original = f.internal.sessionState.get("session");
    f.client.clearConversationBinding({ workspaceId: "default", conversationId: "conversation" });
    // Even reuse of the same turn ID cannot bypass the reset generation.
    f.internal.sessionState.set("session", original);
  }
  if (change === "close") await f.client.close();
  release(response(page([assistant("current-final"), user(inputId)])));
  await recovering;
  expect(f.outputs()).toEqual([]);
  expect(f.internal.dispatchedMessageIds.size).toBe(0);
});

it("discards accumulated pages if ownership changes during the next page", async () => {
  const f = fixture();
  f.fetch.mockResolvedValueOnce(response(page([assistant("current-final")], "older")))
    .mockImplementationOnce(async () => {
      f.internal.sessionState.get("session").activeTurnId = "next-turn";
      return response(page([user(inputId)]));
    });
  await f.recover();
  expect(f.outputs()).toEqual([]);
  expect(f.internal.dispatchedMessageIds.size).toBe(0);
});

it("keeps streamed final output and recovers only the remaining owned final", async () => {
  const f = fixture();
  const event = (type: string, data: unknown) => f.internal.handleSseFrame(`data: ${JSON.stringify({ type, data })}\n\n`);
  event("session.text.ended", { sessionID: "session", assistantMessageID: "streamed", text: "streamed final" });
  f.internal.finalizeMessageBuffer("session", "streamed");
  f.fetch.mockResolvedValueOnce(response(page([
    assistant("recovered-final"), assistant("streamed"), user(inputId), assistant("old-output")
  ])));
  await f.recover();
  expect(f.outputs()).toEqual([
    expect.objectContaining({ turnId, item: expect.objectContaining({ id: "streamed", text: "streamed final" }) }),
    expect.objectContaining({ turnId, item: expect.objectContaining({ id: "recovered-final" }) })
  ]);
});
