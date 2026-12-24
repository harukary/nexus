import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

import { parseDelimitedList, type Env } from "../../config/env.js";

export interface CloudflareAccessIdentity {
  subject: string;
  issuer: string;
  audience: string[];
  email?: string;
  payload: JWTPayload;
}

export interface CloudflareAccessAuth {
  enabled: boolean;
  verifyJwt(token: string): Promise<CloudflareAccessIdentity | null>;
}

function normalizeTeamDomain(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const withProtocol = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = new URL(withProtocol);
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.origin;
}

export function createCloudflareAccessAuth(env: Env): CloudflareAccessAuth {
  const issuer = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
  const audiences = parseDelimitedList(env.CF_ACCESS_AUD);

  if (issuer.length === 0 || audiences.length === 0) {
    return {
      enabled: false,
      async verifyJwt() {
        return null;
      }
    };
  }

  const jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));

  return {
    enabled: true,
    async verifyJwt(token: string): Promise<CloudflareAccessIdentity | null> {
      try {
        const { payload } = await jwtVerify(token, jwks, {
          issuer,
          audience: audiences
        });
        return {
          subject: typeof payload.sub === "string" ? payload.sub : "",
          issuer,
          audience: Array.isArray(payload.aud)
            ? payload.aud.filter((value): value is string => typeof value === "string")
            : typeof payload.aud === "string"
              ? [payload.aud]
              : [],
          ...(typeof payload.email === "string" ? { email: payload.email } : {}),
          payload
        };
      } catch {
        return null;
      }
    }
  };
}
