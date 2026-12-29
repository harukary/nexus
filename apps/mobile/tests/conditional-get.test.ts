import { describe, expect, it, vi } from "vitest";
import { NexusApiClient, type NexusApiClientOptions } from "@nexus/client/client";

const scope = { serverId: "server-a", deviceId: "device-a", authGeneration: 1 };

/** Answers 304 whenever the request carries the current validator, like the Host. */
function host(etag = 'W/"v1"') {
  const seen: Array<{ url: string; method: string; validator: string | undefined }> = [];
  const state = { etag, status: 200, body: { value: 1 } as object };
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const validator = (init?.headers as Record<string, string> | undefined)?.["If-None-Match"];
    seen.push({ url, method: init?.method ?? "GET", validator });
    if (state.status !== 200) return Response.json({ error: "unauthorized" }, { status: state.status });
    if (validator === state.etag) return new Response(null, { status: 304, headers: { etag: state.etag } });
    return Response.json(state.body, { headers: { etag: state.etag } });
  });
  const client = (options: Partial<NexusApiClientOptions> = {}) => new NexusApiClient({
    origin: "https://host.test", token: "fixture", conditionalGet: scope,
    fetchImpl: fetchImpl as unknown as typeof fetch, ...options
  });
  return { seen, state, fetchImpl, client };
}

const validators = (seen: Array<{ validator: string | undefined }>) => seen.map((request) => request.validator);

describe("conditional GET", () => {
  it("restores the stored body on 304 and replaces it on a new validator", async () => {
    const h = host();
    const client = h.client();
    const first = await client.getClientInfo();
    expect(await client.getClientInfo()).toEqual(first);
    h.state.etag = 'W/"v2"';
    h.state.body = { value: 2 };
    expect(await client.getClientInfo()).toEqual({ value: 2 });
    expect(await client.getClientInfo()).toEqual({ value: 2 });
    expect(validators(h.seen)).toEqual([undefined, 'W/"v1"', 'W/"v1"', 'W/"v2"']);
  });

  it("revalidates every allowlisted read, keyed by normalized path and query", async () => {
    const h = host();
    const client = h.client();
    const reads = [
      () => client.getSystemActivity(),
      () => client.getActivityHistory(5),
      () => client.listNavigation({ limit: 30, projectId: "p" }),
      () => client.listBranches("c1"),
      () => client.getBot("b1"),
      () => client.listBotWorkThreads("b1"),
      () => client.listAutomations()
    ];
    for (const read of reads) await read();
    for (const read of reads) await read();
    await client.listNavigation({ projectId: "p", limit: 30 });
    await client.listNavigation({ projectId: "other", limit: 30 });
    expect(validators(h.seen)).toEqual([
      ...reads.map(() => undefined), ...reads.map(() => 'W/"v1"'), 'W/"v1"', undefined
    ]);
  });

  it("leaves sync, other reads and mutations unconditional", async () => {
    const h = host();
    const client = h.client();
    for (let round = 0; round < 2; round += 1) {
      await client.listConversations();
      await client.listBotNeedsYou();
      await client.listBots();
      await client.getAutomation("a1");
      await client.markBotSeen("b1");
      await client.updateBot("b1", { name: "n" });
    }
    await client.getConversationSync("c1", 0).catch(() => undefined);
    await client.getConversationSync("c1", 0).catch(() => undefined);
    expect(validators(h.seen).filter(Boolean)).toEqual([]);
  });

  it("stays off unless opted in", async () => {
    const h = host();
    const client = h.client({ conditionalGet: undefined });
    await client.getClientInfo();
    await client.getClientInfo();
    expect(validators(h.seen)).toEqual([undefined, undefined]);
  });

  it("never shares bodies across origins, paired identities or auth generations", async () => {
    const h = host();
    await h.client().getClientInfo();
    for (const options of [
      { origin: "https://other.test" },
      { conditionalGet: { ...scope, serverId: "server-b" } },
      { conditionalGet: { ...scope, deviceId: "device-b" } },
      { conditionalGet: { ...scope, authGeneration: 2 } }
    ]) await h.client(options).getClientInfo();
    expect(validators(h.seen).filter(Boolean)).toEqual([]);
  });

  it("evicts the least recently used entry beyond 128", async () => {
    const h = host();
    const client = h.client();
    for (let index = 0; index < 128; index += 1) await client.getBot("bot-" + index);
    await client.getBot("bot-0");
    await client.getBot("bot-128");
    h.seen.length = 0;
    await client.getBot("bot-0");
    await client.getBot("bot-1");
    expect(validators(h.seen)).toEqual(['W/"v1"', undefined]);
  });

  it("retries once without a validator when a 304 has no stored body", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(Response.json({ value: 1 }));
    const h = host();
    await expect(h.client({ fetchImpl }).getClientInfo()).resolves.toEqual({ value: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const stuck = vi.fn(async () => new Response(null, { status: 304 }));
    await expect(h.client({ fetchImpl: stuck as unknown as typeof fetch }).getClientInfo())
      .rejects.toMatchObject({ statusCode: 304 });
    expect(stuck).toHaveBeenCalledTimes(2);
  });

  it("drops every cached body on 401 and on an explicit clear", async () => {
    const h = host();
    const onUnauthorized = vi.fn();
    const client = h.client({ onUnauthorized });
    await client.getClientInfo();
    h.state.status = 401;
    await expect(client.listBranches("c1")).rejects.toMatchObject({ statusCode: 401 });
    expect(onUnauthorized).toHaveBeenCalledOnce();
    h.state.status = 200;
    await client.getClientInfo();
    client.clearResponseCache();
    await client.getClientInfo();
    expect(validators(h.seen)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("does not let a read that was in flight during a clear repopulate the cache", async () => {
    const h = host();
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    h.fetchImpl.mockImplementationOnce(() => pending);
    const client = h.client();
    const inFlight = client.getClientInfo();
    client.clearResponseCache();
    release(Response.json({ value: 1 }, { headers: { etag: 'W/"v1"' } }));
    await inFlight;
    await client.getClientInfo();
    expect(validators(h.seen)).toEqual([undefined]);
  });
});
