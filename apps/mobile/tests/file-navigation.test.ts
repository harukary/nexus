import { describe, expect, it } from "vitest";
import { createFileListScrollRestoration, fileSourceKey, initialFileHistory, previousFileLocation, relativeFileTarget, visitFileLocation } from "../src/features/files/fileNavigation";

describe("scoped file navigation", () => {
  const source = {kind:"shared-skill",packageId:"skill_demo"} as const;
  it("restores a skill entry when returning from its reference", () => {
    const initial = initialFileHistory({kind:"file",path:"SKILL.md"},source);
    const next = visitFileLocation(initial,{kind:"file",path:"references/guide.md"});
    expect(previousFileLocation(next).current).toEqual(initial.current);
    const dir = visitFileLocation(initial,{kind:"directory",path:".agents"});
    expect(dir.current.location.kind).toBe("directory");
    expect(visitFileLocation(dir,{kind:"file",path:"LICENSE"}).current.location.kind).toBe("file");
  });
  it("preserves the saved list offset through mounting and partial virtualized layout", () => {
    const scroll = createFileListScrollRestoration(720);
    expect(scroll.initialIndex(45, 39)).toBe(16);
    expect(scroll.initialIndex(45, 5)).toBe(4);
    expect(scroll.initialIndex(45, 0)).toBeUndefined();
    expect(createFileListScrollRestoration(undefined).initialIndex(45, 39)).toBeUndefined();
    expect(scroll.acceptOffset(0)).toBe(false);
    expect(scroll.layout({contentHeight:440})).toBeNull();
    expect(scroll.layout({viewportHeight:600})).toBeNull();
    expect(scroll.layout({contentHeight:900})).toBe(300);
    expect(scroll.acceptOffset(300)).toBe(false);
    expect(scroll.layout({contentHeight:1800})).toBe(720);
    expect(scroll.acceptOffset(720)).toBe(true);
    expect(scroll.layout({contentHeight:1900})).toBeNull();
    expect(scroll.acceptOffset(0)).toBe(true);
  });

  it("lets a user drag override an unfinished restoration", () => {
    const scroll = createFileListScrollRestoration(720);
    expect(scroll.layout({viewportHeight:600,contentHeight:900})).toBe(300);
    scroll.interrupt();
    expect(scroll.acceptOffset(120)).toBe(true);
    expect(scroll.layout({contentHeight:1800})).toBeNull();
    expect(createFileListScrollRestoration(undefined).acceptOffset(0)).toBe(true);
  });

  it("resolves relative links but rejects escaping or absolute paths", () => {
    expect(relativeFileTarget("SKILL.md","references/guide.md#L4")).toEqual({path:"references/guide.md",line:4});
    expect(relativeFileTarget("references/guide.md","../SKILL.md")).toEqual({path:"SKILL.md"});
    expect(relativeFileTarget("SKILL.md","references/guide.md",true)).toEqual({path:"references/guide.md"});
    for(const target of ["../private","%2e%2e/private","/etc/passwd","https://example.test/file","file:///tmp/a","a\\b"]) {
      expect(relativeFileTarget("SKILL.md",target)).toBeNull();
    }
    const repo = {kind:"repository-skill",projectId:"p",checkoutRootId:"primary",skillName:"demo"} as const;
    expect(fileSourceKey(source)).not.toEqual(fileSourceKey(repo));
    expect(fileSourceKey(source)).not.toEqual(fileSourceKey({...source,packageId:"skill_other"}));
    expect(fileSourceKey(repo)).not.toEqual(fileSourceKey({...repo,checkoutRootId:"root_feature"}));
    const thread={kind:"thread",conversationId:"thread",rootId:"cwd_root"} as const;
    expect(fileSourceKey(thread)).not.toEqual(fileSourceKey({...thread,rootId:"cwd_other"}));
    expect(fileSourceKey(thread)).not.toEqual(fileSourceKey({...thread,conversationId:"another"}));
    const initial=initialFileHistory({kind:"file",path:"docs/readme.md"},thread);
    expect(previousFileLocation(initial).current.location).toEqual({kind:"directory",path:""});
  });
});
