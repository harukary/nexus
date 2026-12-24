import path from "node:path";

const NORMALLY_HIDDEN_NAMES = new Set([
  "node_modules", ".pnpm-store", "dist", "coverage", ".next", ".expo", "build",
  ".turbo", ".cache", ".gradle", ".venv", "__pycache__"
]);
const ENV_TEMPLATE_NAME = /^\.?env(?:\.[a-z0-9_-]+)*\.(?:example|sample|template)$/;
const SENSITIVE_NAMES = new Set([
  ".git", ".secret", ".npmrc", ".netrc", ".ssh", ".aws", ".azure", ".gnupg",
  ".kube", ".docker", "secrets", "credentials", "id_rsa", "id_ed25519", "id_ecdsa",
  "credentials.json", "service-account.json"
]);
const SENSITIVE_EXTENSIONS = new Set([".pem", ".p8", ".p12", ".key", ".keystore", ".jks"]);
const protectedDirectory = /^(?:\.ssh|\.aws|\.azure|\.gnupg|\.nexus|\.kube|\.docker|credentials|secrets|keychains|keyrings)$/i;

export function classifyWorkspacePath(relPath, isDirectory = true) {
  const segments = relPath.toLowerCase().split("/");
  return {
    normallyHidden: segments.some((segment,index) => segment === ".git" ||
      ((isDirectory || index < segments.length-1) && NORMALLY_HIDDEN_NAMES.has(segment))),
    sensitive: segments.some(segment => SENSITIVE_NAMES.has(segment) ||
      ((segment === ".env" || segment.startsWith(".env.")) && !ENV_TEMPLATE_NAME.test(segment)) ||
      SENSITIVE_EXTENSIONS.has(path.extname(segment)))
  };
}
export function isSensitiveRelativePath(relPath) {
  return classifyWorkspacePath(relPath).sensitive;
}
export function isProtectedProjectPath(value) {
  return isSensitiveRelativePath(value) || value.split("/").some(part=>protectedDirectory.test(part)) ||
    /(?:^|\/)\.config\/(?:gh|gcloud|op|1password)(?:\/|$)/i.test(value);
}
