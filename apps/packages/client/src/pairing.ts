import { validateServerOrigin } from "./client";
import type { PairingQrPayload } from "./types";

export function parsePairingQrPayload(raw: string): PairingQrPayload | null {
  const trimmed = raw.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed)) {
    // Never accept raw HTTP URLs embedding tokens.
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Partial<PairingQrPayload>;
    if (
      parsed.v !== 1 ||
      parsed.type !== "nexus-pair" ||
      typeof parsed.serverId !== "string" ||
      !parsed.serverId.trim() ||
      typeof parsed.origin !== "string" ||
      !parsed.origin.trim() ||
      typeof parsed.code !== "string" ||
      !parsed.code.trim()
    ) {
      return null;
    }
    const cleanOrigin = validateServerOrigin(parsed.origin, { allowLoopbackHttp: true });
    return {
      v: 1,
      type: "nexus-pair",
      serverId: parsed.serverId.trim(),
      origin: cleanOrigin,
      code: parsed.code.trim()
    };
  } catch {
    return null;
  }
}
