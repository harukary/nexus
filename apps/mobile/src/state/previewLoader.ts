import { NexusApiError, type NexusApiClient } from "@nexus/client/client";
import {
  buildPreviewCacheKey,
  deleteIndexedPreview,
  onHostPreviewsCleared,
  previewExists,
  previewGeneration,
  readIndexedPreview,
  touchIndexedPreview,
  writeIndexedPreview,
  type PreviewCacheKeyInput
} from "./previewCache";

interface VerifiedEntry {
  serverId: string;
  uri: string;
  generation: number;
}

interface InFlightEntry {
  serverId: string;
  generation: number;
  promise: Promise<string | null>;
}

const sessionVerified = new Map<string, VerifiedEntry>();
const inFlightLoads = new Map<string, InFlightEntry>();

onHostPreviewsCleared((serverId) => {
  for (const [key, entry] of sessionVerified) {
    if (entry.serverId === serverId) sessionVerified.delete(key);
  }
  for (const [key, entry] of inFlightLoads) {
    if (entry.serverId === serverId) inFlightLoads.delete(key);
  }
});

export function markPreviewSessionVerified(input: PreviewCacheKeyInput, uri: string, generation: number): void {
  if (generation !== previewGeneration(input.scope.serverId)) return;
  const key = buildPreviewCacheKey(input);
  sessionVerified.set(key, { serverId: input.scope.serverId, uri, generation });
}

export function invalidatePreviewEntry(input: PreviewCacheKeyInput): void {
  const key = buildPreviewCacheKey(input);
  sessionVerified.delete(key);
  deleteIndexedPreview(input);
}

/**
 * Returns a preview URI only if it was already authenticated and verified during
 * the current auth generation. Persisted disk entries from prior sessions are NOT
 * returned here so cold start always revalidates with the Host first.
 */
export function readSessionVerifiedPreviewUri(input: PreviewCacheKeyInput): string | null {
  const key = buildPreviewCacheKey(input);
  const entry = sessionVerified.get(key);
  if (!entry) return null;
  if (entry.generation !== previewGeneration(input.scope.serverId) || !previewExists(entry.uri)) {
    sessionVerified.delete(key);
    return null;
  }
  return entry.uri;
}

function isAuthOrMissingError(error: unknown): boolean {
  return (
    error instanceof NexusApiError &&
    (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 404)
  );
}

export function loadVerifiedPreviewUri(options: {
  apiClient: NexusApiClient;
  keyInput: PreviewCacheKeyInput;
  fileName: string;
  maxBytes: number;
  fallbackMimeType?: string;
  isAllowedMime: (mimeType: string) => boolean;
}): Promise<string | null> {
  const { apiClient, keyInput, fileName, maxBytes, fallbackMimeType, isAllowedMime } = options;
  const verified = readSessionVerifiedPreviewUri(keyInput);
  if (verified) return Promise.resolve(verified);

  const key = buildPreviewCacheKey(keyInput);
  const generation = previewGeneration(keyInput.scope.serverId);
  const existing = inFlightLoads.get(key);
  if (existing && existing.generation === generation) {
    return existing.promise;
  }

  const persisted = readIndexedPreview(keyInput);
  const url = apiClient.getArtifactContentUrl(keyInput.artifactId);

  const run = async (): Promise<string | null> => {
    try {
      const result = await apiClient.revalidateAuthenticatedBinary(url, {
        ...(persisted?.entry.etag ? { ifNoneMatch: persisted.entry.etag } : {}),
        maxBytes,
        ...(fallbackMimeType ? { fallbackMimeType } : {})
      });

      if (generation !== previewGeneration(keyInput.scope.serverId)) {
        return null;
      }

      if (result.status === "not_modified") {
        if (persisted && previewExists(persisted.uri)) {
          touchIndexedPreview(keyInput, result.etag ?? persisted.entry.etag);
          sessionVerified.set(key, { serverId: keyInput.scope.serverId, uri: persisted.uri, generation });
          return persisted.uri;
        }
        // Disk file vanished mid-flight; refetch unconditionally once.
        const fresh = await apiClient.fetchAuthenticatedBinary(url, {
          maxBytes,
          ...(fallbackMimeType ? { fallbackMimeType } : {})
        });
        if (generation !== previewGeneration(keyInput.scope.serverId)) {
          return null;
        }
        if (!isAllowedMime(fresh.mimeType)) {
          deleteIndexedPreview(keyInput);
          return null;
        }
        const file = writeIndexedPreview({
          ...keyInput,
          binary: fresh,
          fileName,
          etag: fresh.etag ?? null,
          generation
        });
        sessionVerified.set(key, { serverId: keyInput.scope.serverId, uri: file.uri, generation });
        return file.uri;
      }

      if (!isAllowedMime(result.binary.mimeType)) {
        deleteIndexedPreview(keyInput);
        return null;
      }
      const file = writeIndexedPreview({
        ...keyInput,
        binary: result.binary,
        fileName,
        etag: result.binary.etag ?? null,
        generation
      });
      sessionVerified.set(key, { serverId: keyInput.scope.serverId, uri: file.uri, generation });
      return file.uri;
    } catch (error) {
      if (isAuthOrMissingError(error)) {
        sessionVerified.delete(key);
        deleteIndexedPreview(keyInput);
      }
      return null;
    } finally {
      const current = inFlightLoads.get(key);
      if (current && current.generation === generation && current.promise === promise) {
        inFlightLoads.delete(key);
      }
    }
  };

  const promise = run();
  inFlightLoads.set(key, { serverId: keyInput.scope.serverId, generation, promise });
  return promise;
}
