export type BitwardenMappingEntry = {
  envKey: string;
  bitwardenKey: string;
  target: string;
  required?: boolean;
};

export type BitwardenSyncConfig = {
  runner?: string;
  script: string;
  args?: string[];
};

export type BitwardenRepoEntry = {
  id: string;
  repoPath: string;
  mode: string;
  description: string;
  sync: BitwardenSyncConfig | null;
  mappings: BitwardenMappingEntry[];
};

export type BitwardenManifest = {
  version: number;
  repos: BitwardenRepoEntry[];
};

export type BitwardenCheckReport = {
  repo: string;
  mode: string;
  description: string;
  syncConfigured: boolean;
  requiredCount: number;
  optionalCount: number;
  missingRequired: BitwardenMappingEntry[];
  missingOptional: BitwardenMappingEntry[];
  complete: boolean;
};

export function resolveManifestPath(): URL;
export function loadWorkspaceManifest(): BitwardenManifest;
export function resolveRepoRoot(): string;
export function resolveWorkspaceRoot(repoRoot: string): string;
export function listRepoEntries(manifest: BitwardenManifest): BitwardenRepoEntry[];
export function selectRepoEntries(manifest: BitwardenManifest, repoSelector?: string): BitwardenRepoEntry[];
export function listRequiredSecretKeys(entries: BitwardenRepoEntry[], options?: { includeOptional?: boolean }): string[];
export function buildRepoCheckReport(
  entries: BitwardenRepoEntry[],
  secretItems: Array<{ key?: string | null }>,
  options?: { includeOptional?: boolean }
): BitwardenCheckReport[];
export function runRepoSync(
  entry: BitwardenRepoEntry,
  options?: { workspaceRoot: string; projectId?: string | null; account?: string | null }
): {
  repo: string;
  status: string;
  reason?: string;
  scriptPath?: string;
  exitCode?: number | null;
};
export function resolveBitwardenProjectState(dotenv: Record<string, string>): {
  projectId: string | null;
  account: string | null;
  executable: string;
  available: boolean;
  accessTokenSource: "env" | "file" | "keychain" | null;
  failure: { code: string; message: string } | null;
  secretCount: number;
  secretItems: Array<{ key: string }>;
};
