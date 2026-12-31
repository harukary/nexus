import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { NexusApiClient } from "@nexus/client/client";
import { operations } from "../src/main/operations";
import type { SendReceipts } from "../src/main/send-receipts";
import { AnalyticsView } from "../src/renderer/AnalyticsView";
import type { HostStatus } from "../src/shared/bridge";

const HOST: HostStatus = {
  serverId: "srv-1",
  deviceId: "dev-1",
  origin: "https://host.test",
  name: "Test host",
  state: "connected"
};

describe("desktop IPC operations for usage analytics", () => {
  it("delegates valid queries and rejects invalid arguments", async () => {
    const client = {
      fetchAuthenticatedBinary: vi.fn().mockResolvedValue({ bytes: new TextEncoder().encode('{"view":"dashboard"}') }),
      getUsageAnalyticsSummary: vi.fn().mockResolvedValue({}),
      listBotUsageAnalytics: vi.fn().mockResolvedValue({}),
      listThreadUsageAnalytics: vi.fn().mockResolvedValue({}),
      getThreadUsageAnalytics: vi.fn().mockResolvedValue({})
    } as unknown as NexusApiClient;
    const ops = operations(client, "srv-1", "dev-1", {} as SendReceipts);

    await ops.getUsageDashboard({ range: "7d", target: { kind: "quota", id: "gemini-weekly" } });
    expect(client.fetchAuthenticatedBinary).toHaveBeenCalledWith(
      "/api/monitoring/analytics/summary?range=7d&view=dashboard&kind=quota&id=gemini-weekly", {});
    expect(() => ops.getUsageDashboard({ range: "all" as never })).toThrow();
    await ops.getUsageAnalyticsSummary({ range: "7d", backend: "claude" });
    await ops.listBotUsageAnalytics({ range: "30d" });
    await ops.listThreadUsageAnalytics({ range: "24h", sort: "cost", limit: 25 });
    await ops.getThreadUsageAnalytics("conv-123", { range: "all", backend: "antigravity" });

    expect(client.getUsageAnalyticsSummary).toHaveBeenCalledWith({ range: "7d", backend: "claude" });
    expect(client.listBotUsageAnalytics).toHaveBeenCalledWith({ range: "30d" });
    expect(client.listThreadUsageAnalytics).toHaveBeenCalledWith({
      range: "24h",
      sort: "cost",
      limit: 25
    });
    expect(client.getThreadUsageAnalytics).toHaveBeenCalledWith("conv-123", {
      range: "all",
      backend: "antigravity"
    });

    expect(() => ops.getUsageAnalyticsSummary({ range: "99d" as never })).toThrow("Invalid usage analytics range.");
    expect(() => ops.listThreadUsageAnalytics({ sort: "bogus" as never })).toThrow("Invalid usage analytics sort.");
    expect(() => ops.listThreadUsageAnalytics({ limit: 0 })).toThrow("Invalid usage analytics limit.");
    expect(() => ops.getThreadUsageAnalytics("", { range: "7d" })).toThrow("Invalid request argument.");
  });
});

describe("Dashboard v4", () => {
  it("shows both weekly pools with the same duration and hides details on Home", () => {
    const client = new QueryClient();
    client.setQueryData(["host", HOST.serverId, HOST.deviceId, "usage-analytics", "dashboard", "7d", undefined], {
      apiEquivalentCostUsd: 42, pools: [], breakdown: { bot: [] },
      quotas: ["Claude/GPT", "Gemini"].map((name, i) => ({
        id: name, name: name + " · Weekly", durationMinutes: 10080, measuredUsedPercent: i ? 84.9 : 49,
        apiEquivalentCostUsd: 21
      }))
    });
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(AnalyticsView, { hosts: [HOST], hostId: HOST.serverId, setHostId: vi.fn(), picker: false, openThread: vi.fn() })));
    expect(html).toContain("Gemini · Weekly");
    expect(html).toContain("Claude/GPT · Weekly");
    expect(html).toContain("84.9%");
    expect(html).not.toMatch(/priced|tokens|Daily|Skill usage|JSON export/);
    client.clear();
  });
});
