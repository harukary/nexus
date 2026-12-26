import type { HostConnection } from "../../state/authStore";

export const botKey = (host: { profile: Pick<HostConnection["profile"], "serverId" | "deviceId"> }) =>
  ["bots", host.profile.serverId, host.profile.deviceId] as const;
