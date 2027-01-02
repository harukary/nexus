import type { PageLocation, ProjectPages } from "./types";

/** In-app link to a page on the same Host: `nexus://page/<path>[?project=<id>][&root=<rootId>]`.
 * The path is relative to the Project root. Without `project`, the Thread's own Project is meant. */
export interface PageLink {
  path: string;
  projectId?: string;
  rootId: string;
}

export type OpenPageLink = (link: PageLink) => void;

const PAGE_LINK_RE = /^nexus:\/\/page\/([^?#\s]{1,4096})(?:\?([^#\s]{1,512}))?$/;
const ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;

export function parsePageLink(raw: string | undefined): PageLink | null {
  const match = typeof raw === "string" ? PAGE_LINK_RE.exec(raw) : null;
  if (!match) return null;
  let path: string;
  try {
    path = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  if (/[\\\x00-\x1f\x7f]/.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) return null;
  const link: PageLink = { path, rootId: "primary" };
  for (const pair of match[2]?.split("&") ?? []) {
    const [name, value = ""] = pair.split("=", 2);
    if (!ID_RE.test(value)) return null;
    if (name === "project") link.projectId = value;
    else if (name === "root") link.rootId = value;
    else return null;
  }
  return link;
}

/** The page a link inside another page leads to, or null when Pages cannot open it.
 * Relative links resolve like a site whose root `/` is the closest registered folder of the current page. */
export function resolvePageHref(href: string, from: PageLocation, folders: { rootId: string; path: string }[]): PageLocation | null {
  if (href.startsWith("nexus:")) {
    const link = parsePageLink(href);
    return link && { projectId: link.projectId ?? from.projectId, rootId: link.rootId, path: link.path };
  }
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return null;
  let target = href.split(/[?#]/, 1)[0]!;
  try {
    target = decodeURIComponent(target);
  } catch {
    // A literal percent sign is a valid file name.
  }
  if (!target || /[\\\x00-\x1f\x7f]/.test(target)) return null;
  const site = folders
    .filter((folder) => folder.rootId === from.rootId && (folder.path === "" || from.path.startsWith(`${folder.path}/`)))
    .sort((a, b) => b.path.length - a.path.length)[0]?.path;
  if (site === undefined) return null;
  const inside = site ? from.path.slice(site.length + 1) : from.path;
  const parts = target.startsWith("/") ? [] : inside.split("/").slice(0, -1);
  const segments = target.split("/");
  for (const segment of segments) {
    if (segment === "..") {
      if (!parts.pop()) return null;
    } else if (segment && segment !== ".") parts.push(segment);
  }
  const last = segments.at(-1)!;
  // `v1.2` is a folder name, `notes.md` a file.
  if (!last || last === "." || last === ".." || !/\.[a-z][a-z0-9]{0,7}$/i.test(last)) parts.push("index.html");
  if (parts.at(-1) !== "index.html") return null;
  return { projectId: from.projectId, rootId: from.rootId, path: (site ? [site, ...parts] : parts).join("/") };
}

export interface PageRow extends PageLocation {
  title: string;
  /** Milliseconds since the epoch. */
  mtimeMs: number;
}

export interface PageGroup {
  projectId: string;
  projectName: string;
  /** Newest first. */
  pages: PageRow[];
  /** Registered folders that currently show nothing. */
  emptyFolders: { rootId: string; path: string; name: string; available: boolean }[];
  latestMs: number;
}

export const pageKey = (page: PageLocation): string => JSON.stringify([page.projectId, page.rootId, page.path]);

/** Pages shown per Project before the list is expanded. */
export const PAGES_PER_GROUP = 3;

/** One group per Project, most recently updated first. A search keeps only Projects with a matching page. */
export function groupPages(projects: ProjectPages[], query = ""): PageGroup[] {
  const needle = query.trim().toLowerCase();
  return projects
    .map((project) => {
      const inProject = project.projectName.toLowerCase().includes(needle);
      const pages = project.folders
        .flatMap((folder) => folder.pages.map((page) => ({ ...page, projectId: project.projectId, rootId: folder.rootId })))
        .filter((page) => !needle || inProject || page.title.toLowerCase().includes(needle) || page.path.toLowerCase().includes(needle))
        .sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
      return {
        projectId: project.projectId,
        projectName: project.projectName,
        pages,
        emptyFolders: needle ? [] : project.folders
          .filter((folder) => !folder.pages.length && !project.folders.some((other) => other !== folder && other.rootId === folder.rootId && other.pages.length &&
            (folder.path === "" || other.path.startsWith(`${folder.path}/`))))
          .map(({ rootId, path, name, available }) => ({ rootId, path, name, available })),
        latestMs: pages[0]?.mtimeMs ?? 0
      };
    })
    .filter((group) => group.pages.length || group.emptyFolders.length)
    .sort((a, b) => b.latestMs - a.latestMs || a.projectName.localeCompare(b.projectName));
}
