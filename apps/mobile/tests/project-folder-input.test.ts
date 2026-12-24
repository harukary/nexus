import { describe, expect, it } from "vitest";
import { folderQueryForInput, isValidProjectFolderName } from "../src/features/project-add/projectFolderInput";

describe("project folder picker input", () => {
  it("requests only the immediate parent and prefix while typing", () => {
    expect(folderQueryForInput("~/workspace/rec")).toEqual({ path: "~/workspace/", prefix: "rec" });
    expect(folderQueryForInput("~/workspace/")).toEqual({ path: "~/workspace/" });
    expect(folderQueryForInput("/tmp")).toEqual({ path: "/", prefix: "tmp" });
    expect(folderQueryForInput("")).toEqual({});
    expect(folderQueryForInput("workspace/rec")).toBeNull();
  });

  it("requires a single new folder name", () => {
    expect(isValidProjectFolderName("新しいプロジェクト")).toBe(true);
    for (const invalid of ["", ".", "..", "nested/folder", "folder\\example", "trailing ", "null\0name"]) {
      expect(isValidProjectFolderName(invalid)).toBe(false);
    }
  });
});
