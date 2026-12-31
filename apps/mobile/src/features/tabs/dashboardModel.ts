import type { QueryClient } from "@tanstack/react-query";
import type { DashboardRange, DashboardTarget } from "@nexus/client/dashboard";
import type { HostConnection } from "../../state/authStore";
import type { ColorTokens } from "../../theme";

type HostIdentity = Pick<HostConnection, "epoch"> & {
  profile: Pick<HostConnection["profile"], "serverId" | "deviceId">;
  client?: HostConnection["client"];
};

export function usageAnalyticsHostKey(host: HostIdentity) {
  return ["usage-analytics", host.profile.serverId, host.profile.deviceId, host.epoch] as const;
}

export function dashboardKey(host: HostIdentity, range: DashboardRange, target?: DashboardTarget) {
  return [...usageAnalyticsHostKey(host), "dashboard", range, target?.kind, target?.id] as const;
}

export async function refreshUsageAnalytics(client: QueryClient, host: HostIdentity) {
  // A provider read records the latest measurements before the summary is rebuilt.
  await host.client?.getUnifiedUsage().catch(() => undefined);
  await client.invalidateQueries({ queryKey: usageAnalyticsHostKey(host), refetchType: "active" });
}

export function poolColor(name: string, colors: ColorTokens) {
  switch (name) {
    case "Claude":
    case "Claude/GPT": return colors.status.attention;
    case "Gemini": return colors.status.running;
    case "Codex": return colors.status.success;
    default: return colors.fg.muted;
  }
}
