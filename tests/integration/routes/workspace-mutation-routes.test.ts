import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeRootId } from "../../../src/projects/workspace-reader.js";
import { MAX_WORKSPACE_UPLOAD_BYTES } from "../../../src/projects/workspace-writer.js";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

let ctx: TestAppContext;
let base: string;
let root: string;
let device: { authorization: string };
const files = "/api/projects/fixture/files";
const admin = { authorization: "Bearer test-token" };

async function get(url: string) {
  return ctx.app.inject({ url, headers: device });
}

function mutate(rootToken: string, payload: Record<string, unknown>, endpoint = files, rootId = "primary") {
  return ctx.app.inject({
    method: "POST", url: endpoint + "/mutate", headers: { ...device, "x-nexus-reveal-sensitive": "true" },
    payload: { rootId, rootToken, ...payload }
  });
}

function write(rel: string, body: string | Buffer) {
  fs.writeFileSync(path.join(root, rel), body);
}

function editable(rootToken: string, relative: string, endpoint = files) {
  return get(endpoint + "/editable?" + new URLSearchParams({ rootId: "primary", rootToken, path: relative }));
}

async function writable(url = files) {
  const response = await get(url);
  expect(response.statusCode).toBe(200);
  return response.json().write as {
    rootToken: string; move: boolean; trash: boolean; entries: Array<{ path: string; revision: string }>;
  };
}

beforeEach(async () => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-files-mutate-")));
  root = path.join(base, "root");
  fs.mkdirSync(root);
  ctx = createTestApp();
  ctx.store.createProject({ workspaceId: "default", id: "fixture", name: "Fixture", primaryRoot: root });
  const pairing = await ctx.app.inject({
    method: "POST", url: "/api/devices/pairing", headers: admin, payload: { origin: "https://files.test" }
  });
  const { code, serverId } = pairing.json();
  const paired = await ctx.app.inject({
    method: "POST", url: "/api/devices/pair",
    payload: { serverId, code, deviceName: "Fixture", platform: "ios" }
  });
  expect(paired.statusCode).toBe(201);
  device = { authorization: `Bearer ${paired.json().token}` };
});

afterEach(async () => {
  await ctx.close();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("host workspace mutations", () => {
  it("serves suffix byte ranges ending at the end of the file", async () => {
    write("sample.bin", "abcdefghij");
    const download = (range: string) => ctx.app.inject({
      url: files + "/download?rootId=primary&path=sample.bin", headers: { ...device, range }
    });
    const suffix = await download("bytes=-3");
    expect(suffix.statusCode).toBe(206);
    expect(suffix.headers["content-range"]).toBe("bytes 7-9/10");
    expect(suffix.body).toBe("hij");
    const full = await download("bytes=-30");
    expect(full.statusCode).toBe(206);
    expect(full.body).toBe("abcdefghij");
    expect((await download("bytes=-0")).statusCode).toBe(416);
  });

  it("creates only explicit entries, uploads raw bytes, and duplicates without clobbering", async () => {
    const { rootToken } = await writable();
    expect((await mutate(rootToken, { action: "create-directory", path: "docs" })).statusCode).toBe(200);
    expect((await mutate(rootToken, { action: "create-file", path: "docs/empty.txt" })).statusCode).toBe(200);
    expect(fs.readFileSync(path.join(root, "docs/empty.txt"))).toEqual(Buffer.alloc(0));
    expect((await mutate(rootToken, { action: "create-file", path: "docs/empty.txt" })).json().error).toBe("destination_exists");
    expect((await mutate(rootToken, { action: "create-file", path: "missing/sub/file" })).statusCode).toBe(404);
    expect(fs.existsSync(path.join(root, "missing"))).toBe(false);
    const bytes = Buffer.alloc(128 * 1024 + 1, 0xab);
    bytes[0] = 0;
    bytes[bytes.length - 1] = 0xff;
    expect((await mutate(rootToken, { action: "upload", path: "sample.bin", contentBase64: bytes.toString("base64") })).statusCode).toBe(200);
    const listing = await writable();
    const revision = listing.entries.find(item => item.path === "sample.bin")!.revision;
    expect((await mutate(rootToken, { action: "duplicate", path: "sample.bin", revision, destination: "docs/copy.bin" })).statusCode).toBe(200);
    expect((await mutate(rootToken, { action: "duplicate", path: "sample.bin", revision, destination: "docs/copy.bin" })).statusCode).toBe(409);
    expect(fs.readFileSync(path.join(root, "docs/copy.bin"))).toEqual(bytes);
    expect(fs.statSync(path.join(root, "docs/copy.bin")).ino).not.toBe(fs.statSync(path.join(root, "sample.bin")).ino);
    expect((await mutate(rootToken, { action: "upload", path: "bad", contentBase64: "a!===" })).statusCode).toBe(400);
    expect((await mutate(rootToken, { action: "upload", path: "oversize", contentBase64: Buffer.alloc(MAX_WORKSPACE_UPLOAD_BYTES + 1).toString("base64") })).statusCode).toBe(413);
    expect(fs.existsSync(path.join(root, "oversize"))).toBe(false);
    expect(fs.readdirSync(root)).toEqual(["docs", "sample.bin"]);
  });

  it("reads complete UTF-8 and atomically replaces exact bytes only at the original revision", async () => {
    const original = "\uFEFF一行\r\nrow\rfinal\n";
    const next = "\uFEFF一行\r\nrow改\rfinal\n\n";
    write("note", original);
    fs.chmodSync(path.join(root, "note"), 0o751);
    write("binary", Buffer.from([255]));
    write("nul", Buffer.from([65, 0]));
    const { rootToken } = await writable();
    const before = fs.statSync(path.join(root, "note"));
    const edit = (await editable(rootToken, "note")).json();
    expect(edit).toMatchObject({ path: "note", text: original });
    const saved = await mutate(rootToken, { action: "save", path: "note", revision: edit.revision, text: next });
    expect(saved.statusCode).toBe(200);
    const after = fs.statSync(path.join(root, "note"));
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o751);
    expect(fs.readFileSync(path.join(root, "note"))).toEqual(Buffer.from(next));
    expect((await mutate(rootToken, { action: "save", path: "note", revision: edit.revision, text: "stale" })).json().error).toBe("revision_mismatch");

    const current = (await editable(rootToken, "note")).json();
    write("note", "host edit");
    expect((await mutate(rootToken, { action: "save", path: "note", revision: current.revision, text: "draft" })).statusCode).toBe(409);
    expect(fs.readFileSync(path.join(root, "note"), "utf8")).toBe("host edit");
    expect((await editable(rootToken, "binary")).json().error).toBe("not_utf8");
    expect((await editable(rootToken, "nul")).json().error).toBe("not_utf8");
  });

  it("moves files and directories within the root using exclusive rename", async () => {
    fs.mkdirSync(path.join(root, "parent"));
    fs.mkdirSync(path.join(root, "child"));
    write("child/inside", "text");
    write("note", "text");
    write("taken", "keep");
    const { rootToken, entries, move } = await writable();
    const revision = entries.find(item => item.path === "note")!.revision;
    const folderRevision = entries.find(item => item.path === "child")!.revision;
    expect((await mutate(rootToken, { action: "move", path: "note", revision, destination: "taken" })).statusCode).toBe(409);
    const moved = await mutate(rootToken, { action: "move", path: "note", revision, destination: "parent/変更" });
    expect(moved.statusCode, moved.payload).toBe(move ? 200 : 501);
    if (move) {
      const movedFolder = await mutate(rootToken, { action: "move", path: "child", revision: folderRevision, destination: "parent/folder" });
      expect(movedFolder.statusCode, movedFolder.payload).toBe(200);
      expect(fs.existsSync(path.join(root, "child"))).toBe(false);
      expect(fs.existsSync(path.join(root, "note"))).toBe(false);
      expect(fs.readFileSync(path.join(root, "parent/folder/inside"), "utf8")).toBe("text");
      expect(fs.readFileSync(path.join(root, "parent/変更"), "utf8")).toBe("text");
    }
    expect(fs.readFileSync(path.join(root, "taken"), "utf8")).toBe("keep");
  });

  it("blocks protected descendants, symlinks, special files and read-only roots independently of reveal", async () => {
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(root, "folder"));
    fs.mkdirSync(path.join(root, "folder/readonly"));
    fs.mkdirSync(path.join(root, "protected"));
    fs.mkdirSync(path.join(root, "ordinary/nested"), { recursive: true });
    ctx.store.upsertProjectRoot({ workspaceId: "default", projectId: "fixture", path: path.join(root, "folder/readonly"), access: "read_only" });
    fs.symlinkSync(outside, path.join(root, "linked"));
    fs.symlinkSync(outside, path.join(root, "ordinary/nested/linked"));
    fs.symlinkSync(path.join(outside, "missing"), path.join(root, "dangling"));
    if (process.platform !== "win32") execFileSync("mkfifo", [path.join(root, "fifo")]);
    write(".env", "protected");
    write("protected/.git", "worktree marker");
    write("readonly", "keep");
    fs.chmodSync(path.join(root, "readonly"), 0o444);
    const { rootToken, entries } = await writable();
    const revision = entries.find(item => item.path === "protected")!.revision;
    const lockedRevision = entries.find(item => item.path === "folder")!.revision;
    const ordinaryRevision = entries.find(item => item.path === "ordinary")!.revision;
    for (const bad of ["../escape", "/absolute", "C:/absolute", "folder//new", "folder/./new", ".", "linked/outside", "folder/readonly/new", ".env.local", "folder/foo.pem"]) {
      const result = await mutate(rootToken, { action: "create-file", path: bad });
      expect(result.statusCode, bad).toBeGreaterThanOrEqual(400);
    }
    expect((await mutate(rootToken, { action: "upload", path: "dangling", contentBase64: "" })).statusCode).toBe(409);
    expect((await editable(rootToken, ".env")).statusCode).toBe(403);
    expect((await editable(rootToken, "readonly")).statusCode).toBe(403);
    if (process.platform !== "win32") expect((await editable(rootToken, "fifo")).statusCode).toBe(403);
    expect((await mutate(rootToken, { action: "move", path: "protected", revision, destination: "moved" })).statusCode).toBe(403);
    expect((await mutate(rootToken, { action: "trash", path: "protected", revision })).statusCode).toBe(403);
    expect((await mutate(rootToken, { action: "trash", path: "folder", revision: lockedRevision })).statusCode).toBe(403);
    expect((await mutate(rootToken, { action: "move", path: "folder", revision: lockedRevision, destination: "renamed" })).statusCode).toBe(403);
    expect((await mutate(rootToken, { action: "move", path: "ordinary", revision: ordinaryRevision, destination: "renamed" })).json().error).toBe("symlink_blocked");
    expect((await mutate(rootToken, { action: "move", path: "ordinary", revision: ordinaryRevision, destination: "ordinary/nested/deeper" })).statusCode).toBe(403);
    expect((await mutate(rootToken, { action: "create-file", path: "new" }, files, computeRootId(path.join(root, "folder/readonly"), false))).statusCode).toBe(403);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.existsSync(path.join(root, "protected/.git"))).toBe(true);
  });

  it("rejects old capabilities when a registration or the directory at its path changes", async () => {
    const first = await writable();
    fs.renameSync(root, root + "-old");
    fs.mkdirSync(root);
    expect((await mutate(first.rootToken, { action: "create-file", path: "wrong-root" })).json().error).toBe("root_changed");
    const second = await writable();
    ctx.store.updateProject({ workspaceId: "default", projectId: "fixture", name: "Fixture", primaryRoot: root + "-old" });
    expect((await mutate(second.rootToken, { action: "create-file", path: "wrong-root" })).json().error).toBe("root_changed");
    expect(fs.readdirSync(root)).toEqual([]);
    expect(fs.readdirSync(root + "-old")).toEqual([]);
  });

  it("keeps generated backend Context read-only while permitting source files",async()=>{
    for(const dir of [".codex/prompts",".opencode/commands",".agents/commands"]){
      fs.mkdirSync(path.join(root,dir),{recursive:true});
      write(dir+"/review.md","source fixture");
    }
    write(".codex/.nexus-project-commands-manifest","review.md");
    const {rootToken}=await writable();
    for(const relative of [".codex/prompts/review.md",".opencode/commands/review.md",".codex/.nexus-project-commands-manifest"]){
      expect((await editable(rootToken,relative)).statusCode).toBe(403);
      expect((await mutate(rootToken,{action:"create-file",path:path.dirname(relative)+"/new.md"})).statusCode).toBe(relative.includes("manifest")?200:403);
      expect(fs.readFileSync(path.join(root,relative),"utf8")).toBe(relative.includes("manifest")?"review.md":"source fixture");
    }
    const source=(await editable(rootToken,".agents/commands/review.md")).json();
    expect((await mutate(rootToken,{action:"save",path:".agents/commands/review.md",revision:source.revision,text:"updated"})).statusCode).toBe(200);
    const generated=await get(files+"?path=.codex%2Fprompts");
    expect(generated.json()).not.toHaveProperty("write");
    expect((await get(files+"/content?path=.codex%2Fprompts%2Freview.md")).statusCode).toBe(200);
  });

  it("binds repository Skill lists, files and writes to the selected authorized checkout", async () => {
    execFileSync("git", ["init", "-b", "main", root], { stdio: "ignore" });
    fs.mkdirSync(path.join(root, ".agents/skills/test"), { recursive: true });
    write(".agents/skills/test/SKILL.md", "---\nname: test\ndescription: Main\n---\nMain instructions\n");
    execFileSync("git", ["-C", root, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture"], { stdio: "ignore" });
    const checkout = path.join(root, ".worktree", "feature");
    fs.mkdirSync(path.dirname(checkout));
    execFileSync("git", ["-C", root, "worktree", "add", "-b", "feature", checkout], { stdio: "ignore" });
    fs.writeFileSync(path.join(checkout, ".agents/skills/test/SKILL.md"), "---\nname: test\ndescription: Feature\n---\nFeature instructions\n");

    const prefix = "/api/projects/fixture/context/";
    const rootId = computeRootId(checkout, false);
    const primary = prefix + "primary/skills";
    const feature = prefix + rootId + "/skills";
    const mainFiles = primary + "/test/files", featureFiles = feature + "/test/files";
    expect((await get(primary)).json().skills[0].description).toBe("Main");
    expect((await get(feature)).json().skills[0].description).toBe("Feature");
    expect((await get(mainFiles + "/content?path=SKILL.md")).json().lines).toContain("Main instructions");
    expect((await get(featureFiles + "/content?path=SKILL.md")).json().lines).toContain("Feature instructions");
    const mainToken = (await writable(mainFiles)).rootToken;
    const featureToken = (await writable(featureFiles)).rootToken;
    expect(mainToken).not.toBe(featureToken);
    expect((await mutate(mainToken, { action: "create-file", path: "wrong.md" }, featureFiles)).json().error).toBe("root_changed");
    expect((await mutate(featureToken, { action: "create-file", path: "reference.md" }, featureFiles)).statusCode).toBe(200);
    expect(fs.existsSync(path.join(checkout, ".agents/skills/test/reference.md"))).toBe(true);
    expect(fs.existsSync(path.join(root, ".agents/skills/test/reference.md"))).toBe(false);

    const other = path.join(base, "external");
    fs.mkdirSync(path.join(other, ".agents/skills/test"), { recursive: true });
    fs.writeFileSync(path.join(other, ".agents/skills/test/SKILL.md"), "---\nname: test\ndescription: External\n---\nExternal\n");
    const externalId = computeRootId(other, false);
    expect((await get(prefix + externalId + "/skills")).statusCode).toBe(404);
    ctx.store.upsertProjectRoot({ workspaceId: "default", projectId: "fixture", path: other, access: "read_only" });
    const externalFiles = prefix + externalId + "/skills/test/files";
    const readonly = await get(externalFiles);
    expect(readonly.statusCode).toBe(200);
    expect(readonly.json()).not.toHaveProperty("write");
    expect((await mutate(featureToken, { action: "create-file", path: "wrong.md" }, externalFiles)).statusCode).toBe(403);

    // Neither the old unscoped endpoint nor an enclosing Files root can address the feature checkout.
    expect((await get("/api/projects/fixture/skills")).statusCode).toBe(404);
    expect((await get(files + "/content?path=.worktree/feature/.agents/skills/test/SKILL.md")).statusCode).toBe(403);
    expect((await get(featureFiles + "/content?path=../SKILL.md")).statusCode).toBe(400);
  }, 30000);

  it("limits Skill writes to the canonical repository package", async () => {
    fs.mkdirSync(path.join(root, ".agents/skills/test"), { recursive: true });
    write(".agents/skills/test/SKILL.md", "---\nname: test\n---\nBody\n");
    const skill = "/api/projects/fixture/context/primary/skills/test/files";
    const { rootToken } = await writable(skill);
    expect((await mutate(rootToken, { action: "create-file", path: "reference.md" }, skill)).statusCode).toBe(200);
    expect((await mutate(rootToken, { action: "create-file", path: "../outside" }, skill)).statusCode).toBe(400);
    expect(fs.existsSync(path.join(root, ".agents/skills/test/reference.md"))).toBe(true);
    fs.renameSync(root, root + "-old");
    fs.mkdirSync(root);
    fs.renameSync(path.join(root + "-old", ".agents"), path.join(root, ".agents"));
    expect((await mutate(rootToken, { action: "create-file", path: "wrong-repo.md" }, skill)).json().error).toBe("root_changed");
    const sharedRoot = path.join(ctx.env.NEXUS_HOME, "global/skills/test");
    fs.mkdirSync(sharedRoot, { recursive: true });
    fs.writeFileSync(path.join(sharedRoot, "SKILL.md"), "---\nname: test\n---\nShared\n");
    const sharedItem=(await get("/api/context/shared")).json().skills.items.find((item:{name:string})=>item.name==="test");
    const shared = "/api/context/shared/skills/"+sharedItem.packageId+"/files";
    const listing = await get(shared);
    expect(listing.statusCode).toBe(200);
    expect(listing.json()).not.toHaveProperty("write");
    expect((await mutate(rootToken, { action: "create-file", path: "reference.md" }, shared)).statusCode).toBe(403);
    expect((await editable(rootToken, "SKILL.md", shared)).statusCode).toBe(403);
    expect(fs.readdirSync(sharedRoot)).toEqual(["SKILL.md"]);
  });
});
