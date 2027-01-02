import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, type TestAppContext } from "../../helpers/createTestApp.js";

const admin = { authorization: "Bearer test-token" };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
let ctx: TestAppContext;
let base: string;
let root: string;
let device: { authorization: string };

const write = (relPath: string, content: string | Buffer, mtime?: number) => {
  const file = path.join(root, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mtime) fs.utimesSync(file, mtime, mtime);
};

const call = async (method: "GET" | "POST" | "DELETE", url: string, payload?: object, headers: Record<string, string> = device) => {
  const response = await ctx.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  return { status: response.statusCode, body: response.json() as any };
};
const register = (folder: string) => call("POST", "/api/projects/demo/page-folders", { path: folder });
const content = (file: string) => call("GET", `/api/projects/demo/pages/content?path=${encodeURIComponent(file)}`);

beforeEach(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-pages-")));
  root = path.join(base, "project");
  fs.mkdirSync(root);
  ctx = createTestApp({ env: { NEXUS_HOME: path.join(base, "home") } });
  ctx.store.createProject({ workspaceId: "default", id: "demo", name: "Demo", primaryRoot: root });
  const pairing = await call("POST", "/api/devices/pairing", { origin: "https://my-host.tail.ts.net:8445" }, admin);
  const paired = await call("POST", "/api/devices/pair", { serverId: pairing.body.serverId, code: pairing.body.code, deviceName: "Phone", platform: "android" }, {});
  device = { authorization: `Bearer ${paired.body.token}` };
});

afterEach(async () => {
  await ctx.close();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("pages", () => {
  it("lists only registered folders, picks up new pages, and keeps files when unregistered", async () => {
    write("coverage/index.html", "<title>Coverage</title>");
    write("reports/old/index.html", "<title>Old &amp; slow</title>", 1000);
    expect((await call("GET", "/api/pages")).body).toEqual({ projects: [] });

    expect((await register("reports")).status).toBe(201);
    expect((await register("reports/")).status).toBe(200);
    write("reports/new/index.html", "<h1>No title</h1>", 2000);
    write("reports/new/other.html", "<title>Not a page</title>");
    write("reports/node_modules/x/index.html", "<title>Dependency</title>");
    write("reports/.cache/index.html", "<title>Hidden</title>");

    const all = (await call("GET", "/api/pages")).body;
    expect(all.projects).toHaveLength(1);
    expect(all.projects[0]).toMatchObject({ projectId: "demo", projectName: "Demo" });
    expect(all.projects[0].folders[0].pages).toEqual([
      { path: "reports/new/index.html", title: "new", mtimeMs: 2000_000 },
      { path: "reports/old/index.html", title: "Old & slow", mtimeMs: 1000_000 }
    ]);
    expect((await call("DELETE", "/api/projects/demo/page-folders?path=reports")).status).toBe(200);
    expect((await call("DELETE", "/api/projects/demo/page-folders?path=reports")).status).toBe(404);
    expect((await content("reports/old/index.html")).status).toBe(404);
    expect(fs.existsSync(path.join(root, "reports/old/index.html"))).toBe(true);
  });

  it("allows build output chosen explicitly and separates empty from missing folders", async () => {
    write("dist/index.html", "<title>Built</title>");
    fs.mkdirSync(path.join(root, "empty"));
    for (const folder of ["dist", "empty"]) expect((await register(folder)).status).toBe(201);
    let folders = (await call("GET", "/api/projects/demo/pages")).body.folders;
    expect(folders.map((f: any) => [f.name, f.available, f.pages.length])).toEqual([["dist", true, 1], ["empty", true, 0]]);
    fs.rmSync(path.join(root, "empty"), { recursive: true });
    folders = (await call("GET", "/api/projects/demo/pages")).body.folders;
    expect(folders[1]).toMatchObject({ path: "empty", available: false });
    expect((await call("DELETE", "/api/projects/demo/page-folders?path=empty")).status).toBe(200);
  });

  it("shows a page of nested registrations once, under the closest folder", async () => {
    write("site/app/index.html", `<link rel="stylesheet" href="/app.css">`);
    write("site/app/app.css", "a{color:red}");
    await register("site");
    await register("site/app");
    const folders = (await call("GET", "/api/projects/demo/pages")).body.folders;
    expect(folders.map((f: any) => [f.path, f.pages.length])).toEqual([["site", 0], ["site/app", 1]]);
    expect((await content("site/app/index.html")).body.html).toContain("a{color:red}");
  });

  it("rejects paths outside the project, sensitive folders and symlinks", async () => {
    fs.mkdirSync(path.join(base, "outside"));
    fs.writeFileSync(path.join(base, "outside/index.html"), "outside");
    fs.symlinkSync(path.join(base, "outside"), path.join(root, "link"));
    write("secrets/index.html", "x");
    write("plain/page.txt", "x");
    expect((await register("../outside")).status).toBe(400);
    expect((await register("link")).status).toBe(403);
    expect((await register("secrets")).status).toBe(403);
    expect((await register("plain/page.txt")).status).toBe(400);
    expect((await register("nope")).status).toBe(404);
    write("site/index.html", "<title>Site</title>");
    fs.symlinkSync(path.join(base, "outside"), path.join(root, "site/link"));
    expect((await register("site")).status).toBe(201);
    expect((await call("GET", "/api/projects/demo/pages")).body.folders[0].pages).toHaveLength(1);
    expect((await content("site/link/index.html")).status).toBe(403);
    expect((await content("site/../secrets/index.html")).status).toBe(400);
  });

  it("returns one self-contained document", async () => {
    write("site/a/index.html", `<!doctype html><html><head><title>A</title>
      <link rel="stylesheet" href="../css/main.css?v=1" media="screen"><link rel=stylesheet href=/print.css>
      <link rel="stylesheet" href="https://example.com/x.css"><link rel="icon" href="/favicon.ico">
      <style>.hero{background:url('/img/a%20b.png')}</style><script src="app.js"></script></head>
      <body><img src="../img/a b.png" srcset="big.png 2x" alt="1 > 0"><picture><source srcset="/img/a%20b.png 1x, x.png 2x"><img src=/img/gone.png></picture>
      <div style="background:url(&quot;/img/a%20b.png&quot;)"></div><a href="/other">Other</a></body></html>`);
    write("site/css/main.css", `@charset "utf-8";@import url("base.css") layer(base) (min-width: 10px);/* url(no.png) */.x{content:"url(no.png)";background:url(../img/a%20b.png)}@font-face{src:url(f.woff2)}`);
    write("site/css/base.css", `@import "main.css";b{color:blue}`);
    write("site/print.css", "i{color:green}");
    write("site/img/a b.png", PNG);
    await register("site");
    const { status, body } = await content("site/a/index.html");
    const data = `data:image/png;base64,${PNG.toString("base64")}`;
    expect(status).toBe(200);
    expect(body).toMatchObject({ title: "A", hasScripts: true, externalAssets: 1, missingAssets: 1 });
    expect(body.html.split(data)).toHaveLength(6);
    expect(body.html).toContain("@layer base{@media (min-width: 10px){b{color:blue}}}");
    expect(body.html).toContain(`content:"url(no.png)"`);
    expect(body.html).toContain(`<style media="screen">`);
    expect(body.html).toContain("i{color:green}");
    expect(body.html).toContain(`<a href="/other">`);
    expect(body.html).not.toMatch(/<script|<link|srcset="big/);
    expect(body.source).toContain("<script");
  });

  it("never reads assets outside the registered folder", async () => {
    write("private.css", "p{color:red}");
    write("site/.env", "TOKEN=x");
    write("site/index.html", `<link rel="stylesheet" href="../private.css"><link rel="stylesheet" href="/.env"><link rel="stylesheet" href="%2e%2e/private.css">`);
    await register("site");
    const { body } = await content("site/index.html");
    expect(body.html).toBe("");
    expect(body.missingAssets).toBe(3);
  });
});
