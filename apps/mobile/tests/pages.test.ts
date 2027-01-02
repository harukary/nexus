import { describe, expect, it } from "vitest";
import { groupPages, parsePageLink, resolvePageHref } from "@nexus/client/pages";
import type { PageFolder, ProjectPages } from "@nexus/client/types";

const folder = (path: string, pages: [string, string, number][], available = true): PageFolder =>
  ({ rootId: "primary", path, name: path, available, truncated: false, pages: pages.map(([file, title, mtimeMs]) => ({ path: file, title, mtimeMs })) });
const project = (projectId: string, ...folders: PageFolder[]): ProjectPages => ({ projectId, projectName: projectId.toUpperCase(), folders });

describe("page links", () => {
  it("reads the path, Project and root", () => {
    expect(parsePageLink("nexus://page/reports/a/index.html")).toEqual({ path: "reports/a/index.html", rootId: "primary" });
    expect(parsePageLink("nexus://page/a%20b/index.html?project=p-1&root=root_ab")).toEqual({ path: "a b/index.html", projectId: "p-1", rootId: "root_ab" });
  });
  it("rejects anything that is not a plain relative path on this host", () => {
    for (const url of [undefined, "", "nexus://page/", "nexus://thread/conv_1", "https://page/a", "nexus://page//etc/index.html", "nexus://page/a/../index.html",
      "nexus://page/a/%2e%2e/index.html", "nexus://page/a%5Cb", "nexus://page/a%00", "nexus://page/%zz", "nexus://page/a?project=", "nexus://page/a?project=a/b", "nexus://page/a?next=x", "nexus://page/a#b"])
      expect(parsePageLink(url), String(url)).toBeNull();
  });
});

describe("links inside a page", () => {
  const from = { projectId: "p", rootId: "primary", path: "docs/site/a/index.html" };
  const folders = [{ rootId: "primary", path: "docs" }, { rootId: "primary", path: "docs/site" }, { rootId: "other", path: "docs/site/a" }];
  const resolve = (href: string) => resolvePageHref(href, from, folders)?.path ?? null;
  it("resolves relative links from the page, with the closest folder as the site root", () => {
    expect(resolve("./sub/index.html")).toBe("docs/site/a/sub/index.html");
    expect(resolve("sub/")).toBe("docs/site/a/sub/index.html");
    expect(resolve("../b?x=1#y")).toBe("docs/site/b/index.html");
    expect(resolve("/guide/index.html")).toBe("docs/site/guide/index.html");
    expect(resolve("/")).toBe("docs/site/index.html");
    expect(resolve("..")).toBe("docs/site/index.html");
    expect(resolve("/v1.2")).toBe("docs/site/v1.2/index.html");
    expect(resolve("../a%20b/index.html")).toBe("docs/site/a b/index.html");
    expect(resolvePageHref("/x", { ...from, path: "a/index.html" }, [{ rootId: "primary", path: "" }])?.path).toBe("x/index.html");
  });
  it("opens page links in their Project and root", () => {
    expect(resolvePageHref("nexus://page/r/index.html", from, [])).toEqual({ projectId: "p", rootId: "primary", path: "r/index.html" });
    expect(resolvePageHref("nexus://page/r/index.html?project=q&root=root_1", from, [])).toEqual({ projectId: "q", rootId: "root_1", path: "r/index.html" });
  });
  it("rejects what Pages cannot open", () => {
    for (const href of ["", "?a", "../../x", "/../x", "other.html", "notes.md", "a\\b", "mailto:a@example.com", "javascript:alert(1)", "file:///etc/hosts", "nexus://thread/c", "nexus://app/index.html"])
      expect(resolve(href), href).toBeNull();
    expect(resolvePageHref("./b", from, [])).toBeNull();
  });
});

describe("groupPages", () => {
  const projects = [
    project("old", folder("site", [["site/index.html", "Home", 1]])),
    project("new", folder("reports", [["reports/a/index.html", "Alpha", 5], ["reports/b/index.html", "Beta", 9]]), folder("empty", []), folder("gone", [], false)),
    project("none")
  ];
  it("orders Projects and pages by update time and keeps folders that show nothing", () => {
    const groups = groupPages(projects);
    expect(groups.map((group) => group.projectId)).toEqual(["new", "old"]);
    expect(groups[0]!.pages.map((page) => page.title)).toEqual(["Beta", "Alpha"]);
    expect(groups[0]!.emptyFolders.map((item) => [item.name, item.available])).toEqual([["empty", true], ["gone", false]]);
  });
  it("searches titles, paths and Project names", () => {
    expect(groupPages(projects, " alpha ").map((group) => group.pages.length)).toEqual([1]);
    expect(groupPages(projects, "reports/b")[0]!.pages[0]!.title).toBe("Beta");
    expect(groupPages(projects, "new")[0]!.pages).toHaveLength(2);
    expect(groupPages(projects, "nothing")).toEqual([]);
  });
  it("does not call a folder empty when a nested registration lists its pages", () => {
    expect(groupPages([project("p", folder("site", []), folder("site/app", [["site/app/index.html", "App", 1]]))])[0]!.emptyFolders).toEqual([]);
  });
});
