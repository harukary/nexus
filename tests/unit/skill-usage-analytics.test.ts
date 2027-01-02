import { expect, it } from "vitest";
import { buildSkillUsageAnalytics, type SkillAnalyticsScope, type SkillCatalog } from "../../src/context/skill-usage-analytics.js";

it("classifies observed names once, keeping managed modes and catalog totals separate", () => {
  const catalog: SkillCatalog = {
    revision: "rev",
    entries: [
      { name: "shared", scope: "common", packageId: "a", mode: "auto", mutable: true, directory: "missing" },
      { name: "personal", scope: "user", packageId: "b", mode: "manual", mutable: true, directory: "missing" }
    ]
  };
  const row = (name: string, reference = "") => ({
    name, reference, backend: null, conversationId: "c", usedAt: "2026-12-31T00:00:00.000Z"
  });
  const report = (scope?: SkillAnalyticsScope) => buildSkillUsageAnalytics({
    catalog,
    loadRepositorySkillNames: () => new Set(["local", "invoked", "shared", "unused"]),
    reads: [row("shared"), row("personal"), row("local"), row("local", "references/example.md"), row("removed")],
    explicit: [row("invoked"), row("local")],
    filter: scope ? { scope } : {}
  });
  const { items, catalogRevision, catalogTax } = report();
  expect(catalogRevision).toBe("rev");
  expect(catalogTax).toMatchObject({ totalSkills: 2, autoSkillCount: 1, manualSkillCount: 1 });
  expect(items).toHaveLength(5);
  expect(report("common").items).toMatchObject([{ name: "shared", mode: "auto", readCount: 1 }]);
  expect(report("user").items).toMatchObject([{ name: "personal", mode: "manual" }]);
  expect(report("repository").items).toMatchObject([
    { name: "local", readCount: 1, explicitCount: 1, referenceReadCount: 1, mode: null, packageId: null, mutable: false },
    { name: "invoked", explicitCount: 1, mode: null }
  ]);
  expect(report("unlisted").items).toMatchObject([{ name: "removed", mode: null }]);
});
