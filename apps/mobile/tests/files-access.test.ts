import { describe, expect, it, vi } from "vitest";
import { NexusApiClient } from "@nexus/client/client";

const source = {kind:"project",projectId:"sample",rootId:"primary"} as const;

describe("Files access requests", () => {
  it("requests expanded listings explicitly and leaves search independent", async () => {
    const entry = { kind: "file", path: ".env.local", sensitivity: "sensitive" };
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL) => Response.json({ entries: [entry] }));
    const client = new NexusApiClient({ origin: "https://host.test", fetchImpl });
    await expect(client.listFiles(source)).resolves.toMatchObject({ entries: [entry] });
    await client.listFiles(source, "dist", undefined, true);
    await client.searchFiles(source, "dist", "content");
    const [normal, expanded, search] = fetchImpl.mock.calls.map(([url]) => new URL(String(url)));
    expect(normal!.searchParams.has("includeHidden")).toBe(false);
    expect(expanded!.searchParams.get("includeHidden")).toBe("true");
    expect(expanded!.searchParams.get("path")).toBe("dist");
    expect(search!.searchParams.has("includeHidden")).toBe(false);
  });

  it("uses the explicit Thread cwd root for all common file operations without a reveal header",async()=>{
    const thread={kind:"thread",conversationId:"thread/id",rootId:"cwd_fixture"} as const;
    const fetchImpl=vi.fn(async(_url:RequestInfo|URL,init?:RequestInit)=>Response.json(
      init?.method==="POST"?{path:"new.md"}:{path:"new.md",revision:"a".repeat(64),text:"fixture",rootId:thread.rootId}));
    const client=new NexusApiClient({origin:"https://host.test",fetchImpl});
    await client.listFiles(thread,"docs",undefined,true);
    await client.searchFiles(thread,"name");
    await client.readFileContent(thread,"new.md",{revealSensitive:true});
    await client.readEditableFile(thread,"new.md","b".repeat(64));
    await client.mutateFile(thread,"b".repeat(64),{action:"create-file",path:"new.md"});
    const calls=fetchImpl.mock.calls.map(([url,init])=>({url:new URL(String(url)),init}));
    expect(calls.map(call=>call.url.pathname)).toEqual(["","/search","/content","/editable","/mutate"].map(suffix=>"/api/conversations/thread%2Fid/files"+suffix));
    expect(calls.slice(0,4).every(call=>call.url.searchParams.get("rootId")===thread.rootId)).toBe(true);
    expect(calls.every(call=>!new Headers(call.init?.headers).has("X-Nexus-Reveal-Sensitive"))).toBe(true);
    expect(JSON.parse(String(calls[4]?.init?.body))).toMatchObject({rootId:thread.rootId,rootToken:"b".repeat(64)});
    expect(client.getFileDownloadUrl(thread,"new.md")).toContain("/api/conversations/thread%2Fid/files/download?rootId=cwd_fixture");
  });

  it("sends reveal permission only for an explicitly opted-in, cancellable read", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).get("X-Nexus-Reveal-Sensitive") !== "true") {
        return Response.json({ error: "sensitive_reveal_required" }, { status: 403 });
      }
      return Response.json({ path: ".env.local", lines: ["FIXTURE_ONLY=true"] });
    });
    const client = new NexusApiClient({ origin: "https://host.test", fetchImpl });
    await expect(client.readFileContent(source, ".env.local"))
      .rejects.toMatchObject({ code: "sensitive_reveal_required" });
    const controller = new AbortController();
    await expect(client.readFileContent(source, ".env.local", {
      revealSensitive: true, signal: controller.signal
    })).resolves.toMatchObject({ lines: ["FIXTURE_ONLY=true"] });
    expect(String(fetchImpl.mock.calls[1]?.[0])).not.toContain("reveal");
    expect(client.getFileDownloadUrl(source, ".env.local")).not.toContain("reveal");

    const slow = new NexusApiClient({
      origin: "https://host.test",
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      })
    });
    const pending = slow.readFileContent(source, ".env.local", { revealSensitive: true, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: "uncertain" });
  });
});
