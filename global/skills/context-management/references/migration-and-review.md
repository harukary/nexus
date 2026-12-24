# Context Layout Migration

Not needed for ordinary design discussion or source editing. Apply only when migration is in the requested scope.

## Legacy Layout Migration

1. Run `nexusctl context migrate --dry-run` first.
2. Only exact digest matches between legacy and common/private sources are skipped. Differences in same-named Skills or the same Prompt path, and symlinks, are not resolved automatically: report conflicts and stop (no migration marker is written while conflicts exist).
3. After migration, record the archive and source paths and check consistency with `nexusctl context publish` and `nexusctl context check`.
