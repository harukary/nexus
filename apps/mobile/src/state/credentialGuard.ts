/**
 * Checks whether a 401 unauthorized event matches the currently active profile and credential
 * generation epoch. Prevents a delayed 401 from an older token (including after re-pairing the
 * same serverId) from deleting or revoking the newly paired credential.
 */
export function isCurrentCredentialEpoch(input: {
  activeServerId: string | null;
  activeEpoch: number;
  targetServerId: string;
  targetEpoch?: number;
}): boolean {
  if (!input.activeServerId || input.activeServerId !== input.targetServerId) {
    return false;
  }
  if (input.targetEpoch !== undefined && input.targetEpoch !== input.activeEpoch) {
    return false;
  }
  return true;
}
