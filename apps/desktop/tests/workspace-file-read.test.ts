import {describe, expect, it} from "vitest";
import {workspaceFileScopeKey, workspaceRead} from "../src/renderer/workspaceRead";

describe("Desktop Files read state", () => {
  const data = {entries: []};
  const error = (kind: string) => Object.assign(new Error("Fixture"), {kind});
  it("keeps exact cached rows on network failure without authorizing changes", () => {
    expect(workspaceRead(true, {data, error: error("network"), isSuccess: false}))
      .toEqual({data, stale: true, current: false});
    expect(workspaceRead(false, {data, error: null, isSuccess: true}))
      .toEqual({data, stale: true, current: false});
  });

  it.each(["forbidden", "unauthenticated", "not_found", "tls", "conflict"])("does not display cached rows after %s", kind => {
    expect(workspaceRead(true, {data, error: error(kind), isSuccess: false}))
      .toEqual({data: undefined, stale: false, current: false});
  });

  it("distinguishes unknown from a confirmed empty folder", () => {
    expect(workspaceRead(true, {error: null, isSuccess: false}))
      .toEqual({data: undefined, stale: false, current: false});
    expect(workspaceRead(true, {data, error: null, isSuccess: true}))
      .toEqual({data, stale: false, current: true});
  });
});

describe("Desktop Files workspace identity", () => {
  it("does not carry editable selections over a device/scope/root change", () => {
    const host = {serverId: "host", deviceId: "device"};
    const project = {kind: "project" as const, projectId: "item", rootId: "primary"};
    expect(new Set([
      workspaceFileScopeKey(host, project),
      workspaceFileScopeKey({...host, deviceId: "new"}, project),
      workspaceFileScopeKey(host, {...project, rootId: "secondary"}),
      workspaceFileScopeKey(host, {kind: "thread", threadId: "item", rootId: "primary"}),
      workspaceFileScopeKey(host, {...project, kind: "repository-skill", skillName: "item"}),
      workspaceFileScopeKey(host, {kind: "shared-skill", packageId: "item"}),
    ]).size).toBe(6);
    expect(workspaceFileScopeKey(host, project))
      .toBe(workspaceFileScopeKey({...host}, {rootId: "primary", projectId: "item", kind: "project"}));
  });
});
