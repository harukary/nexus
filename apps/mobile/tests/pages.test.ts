import { describe, expect, it } from "vitest";
import { groupPages, parsePageLink } from "@nexus/client/pages";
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
