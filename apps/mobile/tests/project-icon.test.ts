import { describe, expect, it } from "vitest";
import { isProjectIconPath, projectIconFileName } from "@nexus/client/projectIcon";

describe("projectIcon helpers", () => {
  it("accepts safe relative image paths", () => {
    expect(isProjectIconPath("assets/icon.png")).toBe(true);
    expect(isProjectIconPath("favicon.JPG")).toBe(true);
    expect(isProjectIconPath("images/logo.webp")).toBe(true);
    expect(isProjectIconPath("brand.gif")).toBe(true);
  });

  it("rejects traversal, absolute paths, and non-image files", () => {
    expect(isProjectIconPath("../icon.png")).toBe(false);
    expect(isProjectIconPath("/etc/icon.png")).toBe(false);
    expect(isProjectIconPath("assets\\icon.png")).toBe(false);
    expect(isProjectIconPath("docs/readme.md")).toBe(false);
    expect(isProjectIconPath("assets/logo.svg")).toBe(false);
    expect(isProjectIconPath("")).toBe(false);
    expect(isProjectIconPath(null)).toBe(false);
  });

  it("extracts the file name from a relative path", () => {
    expect(projectIconFileName("assets/app/icon.png")).toBe("icon.png");
    expect(projectIconFileName("icon.png")).toBe("icon.png");
  });
});
