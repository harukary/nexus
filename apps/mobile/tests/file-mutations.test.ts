import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { NexusApiClient } from "@nexus/client/client";
import { applyEditorChange, editorText } from "@nexus/client/fileEditing";
import { fileMutationOutcome, invalidateFileMutation,invalidateUnassignedFileMutation } from "../src/features/files/fileMutationState";

const source = { kind: "repository-skill", projectId: "p/id", checkoutRootId: "feature-root", skillName: "repo skill" } as const;
const rootToken = "0".repeat(64);
const revision = "a".repeat(64);
const save = { action: "save", path: "SKILL.md", revision, text: "\uFEFFnew\r\n\r\n" } as const;

describe("Files mutation client and state", () => {
  it("opens the complete editor and sends the original revision and raw draft once", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      Response.json(init?.method === "GET" ? { path: "SKILL.md", revision, text: "\uFEFFbefore\r\n" } : { path: "SKILL.md" }));
    const client = new NexusApiClient({ origin: "https://host.test", fetchImpl });
    await expect(client.readEditableFile(source, "SKILL.md", rootToken)).resolves.toEqual({
      path: "SKILL.md", revision, text: "\uFEFFbefore\r\n",
    });
    await expect(client.mutateFile(source, rootToken, save)).resolves.toEqual({ path: "SKILL.md" });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("/api/projects/p%2Fid/context/feature-root/skills/repo%20skill/files/editable?");
    const [url, options] = fetchImpl.mock.calls[1]!;
    expect(String(url)).toBe("https://host.test/api/projects/p%2Fid/context/feature-root/skills/repo%20skill/files/mutate");
    expect(JSON.parse(String(options?.body))).toEqual({ ...save, rootId: "primary", rootToken });
    expect(new Headers(options?.headers).has("X-Nexus-Reveal-Sensitive")).toBe(false);
  });

  it.each([
    ["lost response", () => Promise.reject(new Error("socket closed")), "uncertain"],
    ["timeout", () => Promise.reject(new DOMException("Aborted", "AbortError")), "uncertain"],
    ["invalid receipt", () => Promise.resolve(Response.json({ result: "ok" })), "uncertain"],
    ["proxy errors", () => Promise.resolve(new Response("bad gateway", { status: 502 })), "uncertain"],
    ["stale revision", () => Promise.resolve(Response.json({ error: "revision_mismatch" }, { status: 409 })), "stale"],
    ["known destination conflict", () => Promise.resolve(Response.json({ error: "destination_exists" }, { status: 409 })), "rejected"],
  ])("handles %s without sending a second write", async (_name, response, outcome) => {
    const fetchImpl = vi.fn(response);
    const client = new NexusApiClient({ origin: "https://host.test", fetchImpl });
    const result = await client.mutateFile(source, rootToken, save).catch(fileMutationOutcome);
    expect(result).toBe(outcome);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("preserves BOM, mixed newline delimiters and final newline when changing the visible text", () => {
    const raw = "\uFEFFold\r\nsecond\rthird\nfourth\r\n";
    const visible = editorText(raw);
    expect(applyEditorChange(raw, visible)).toBe(raw);
    expect(applyEditorChange(raw, visible.replace("second", "new"))).toBe("\uFEFFold\r\nnew\rthird\nfourth\r\n");
    expect(applyEditorChange(raw, visible.replace("third", "thi\nrd"))).toBe("\uFEFFold\r\nsecond\rthi\r\nrd\nfourth\r\n");
    expect(applyEditorChange(raw, visible.slice(0, -1))).toBe("\uFEFFold\r\nsecond\rthird\nfourth");
  });

  it("refreshes related Files and working Git caches without invalidating shared or other project files", async () => {
    const client = new QueryClient();
    const affected = [
      ["files", "host", "device", "project", "repo", "primary", ""],
      ["file-content-range", "host", "device", "repository-skill", "repo", "primary", "test", "SKILL.md"],
      ["file-image", "host", "device", "project", "repo", "other", "logo.png"],
      ["files","host","device","thread","unassigned","cwd_root",""],
      ["composer-completion","host","device","unassigned"],
      ["git-status", "host", "repo", "primary", "device"],
      ["git-diff-page", "host", "repo", "primary", "working", "file"],
      ["project-skills", "host", "device", "repo", "primary"],
      ["context-prompts","host","device","repository","repo","primary"],
      ["context-subagents","host","device","repository","repo","primary"],
    ];
    const untouched = [
      ["files", "host", "device", "shared-skill", "repo"],
      ["context-prompts","host","device","shared"],
      ["context-prompts","host","device","repository","other","primary"],
      ["context-subagents","host","device","shared"],
      ["context-subagents","host","device","repository","other","primary"],
      ["files", "host", "device", "project", "other", "primary", ""],
      ["git-status", "other-host", "repo", "primary", "device"],
    ];
    for (const key of [...affected, ...untouched]) client.setQueryData(key, {});
    await invalidateFileMutation(client, "host", "device", "repo");
    for (const key of affected) expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    for (const key of untouched) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    expect(client.getQueryData(["files-change", "host", "device", "repo"])).toBe(1);
    client.clear();
  });

  it("refreshes potentially overlapping registered and unassigned scopes on the same host",async()=>{
    const client=new QueryClient();
    const affected=[
      ["files","host","device","thread","unassigned","cwd_root",""],
      ["files","host","device","project","repo","primary",""],
      ["context-subagents","host","device","repository","repo","primary"],
      ["git-status","host","repo","primary","device"]
    ];
    const untouched=[
      ["files","host","device","shared-skill","skill"],
      ["files","host","other-device","thread","unassigned","cwd_root",""],
      ["files","other-host","device","thread","unassigned","cwd_root",""]
    ];
    for(const key of [...affected,...untouched])client.setQueryData(key,{});
    client.setQueryData(["files-change","host","device","repo"],0);
    await invalidateUnassignedFileMutation(client,"host","device");
    for(const key of affected)expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    for(const key of untouched)expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    expect(client.getQueryData(["files-change","host","device","repo"])).toBe(1);
    expect(client.getQueryData(["files-change","host","device","@unassigned"])).toBe(1);
    client.clear();
  });
});
