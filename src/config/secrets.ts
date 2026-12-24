import type { Env } from "./env.js";

type SecretScope = "gateway";

interface SecretRule {
  name: keyof Pick<
    Env,
    | "GATEWAY_AUTH_TOKEN"
  >;
  scope: SecretScope;
  requiredWhen: (env: Env) => boolean;
  recommendedWhen: (env: Env) => boolean;
  reason: string;
}

export interface SecretStatus {
  name: string;
  scope: SecretScope;
  present: boolean;
  required: boolean;
  recommended: boolean;
  reason: string;
}

export interface SecretReport {
  status: SecretStatus[];
  missingRequired: SecretStatus[];
  missingRecommended: SecretStatus[];
}

const SECRET_RULES: SecretRule[] = [
  {
    name: "GATEWAY_AUTH_TOKEN",
    scope: "gateway",
    requiredWhen: () => true,
    recommendedWhen: () => true,
    reason: "Used for API authentication (browsers may also use Cloudflare Access)"
  }
];

function hasValue(value: string): boolean {
  return value.trim().length > 0;
}

export function evaluateSecrets(env: Env): SecretReport {
  const status = SECRET_RULES.map<SecretStatus>((rule) => {
    const rawValue = env[rule.name];
    return {
      name: rule.name,
      scope: rule.scope,
      present: typeof rawValue === "string" ? hasValue(rawValue) : false,
      required: rule.requiredWhen(env),
      recommended: rule.recommendedWhen(env),
      reason: rule.reason
    };
  });

  const missingRequired = status.filter((v) => v.required && !v.present);
  const missingRecommended = status.filter((v) => !v.required && v.recommended && !v.present);
  return { status, missingRequired, missingRecommended };
}

export function assertRequiredSecrets(env: Env): void {
  const report = evaluateSecrets(env);
  if (report.missingRequired.length === 0) {
    return;
  }
  const details = report.missingRequired.map((v) => `${v.name}(${v.scope})`).join(", ");
  throw new Error(`Missing required secrets: ${details}`);
}
