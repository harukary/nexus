import type { z } from "zod";
export type SecretSettings = { provider: "local" } | { provider: "bitwarden"; projectId: string; executable: string;
  accessToken: { source: "keychain"; account: string; service: string } | { source: "environment" } | { source: "file"; path: string } };
export const secretSettingsSchema: z.ZodType<SecretSettings, z.ZodTypeDef, unknown>;
export function loadSecretSettings(config?: NodeJS.ProcessEnv): SecretSettings;
export const RUNTIME_SECRET_KEYS: readonly string[];
export const BITWARDEN_BOOTSTRAP_KEYS: readonly string[];
export function safeChildEnvironment(source?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export class SecretResolutionError extends Error {
  readonly code: string;
  readonly key?: string;
  readonly reason?: string;
  constructor(code: string, key?: string, reason?: string);
}
export interface SecretResolver {
  resolve(name: string): string | undefined;
  check(name: string): string;
  listKeys(): string[];
  set(name: string, value: string, note?: string): Promise<"created" | "updated">;
}
export function resolveBitwardenAccessToken(config: NodeJS.ProcessEnv, settings?: SecretSettings): string | null;
export function createSecretResolver(config?: NodeJS.ProcessEnv, settings?: SecretSettings): SecretResolver;
