# Storage Maintenance

## Capacity and memory investigation, staged cleanup
- Read `df`, `vm_stat`, `sysctl vm.swapusage`, `memory_pressure`, and top RSS separately, and dig one level at a time only into large directories with `du -x -d 1 <target>` (avoid broad `du` over several roots; distinguish allocated from apparent size for sparse images).
- When space is tight, first make working room for `VACUUM`, in the order `low-risk caches → repo-local generated/ → session and log retention → SQLite compaction`.
- For partial deletion (keeping `latest` and so on), separate a `keep manifest` and a `delete manifest` before running, and afterwards read back both the deletions and that everything kept remains. Do not touch `generated/` directly under a shared workspace without explicit instruction.

## SQLite maintenance (Nexus / OpenCode / Codex)
- **Nexus runtime DB**: before `nexusctl compact` (`VACUUM`), check table and index sizes, freelist, and live row counts (if live rows dominate, space does not return without retention deletion).
- **OpenCode DB**: a different schema from the Nexus DB; do not delete rows directly. With explicit approval: stop the process → check free space → WAL checkpoint → `VACUUM` → read back.
- **Codex diagnostic log DB (`$CODEX_HOME/logs_*.sqlite`)**: a diagnostic database separate from conversation history. Deleting the file only recreates it; to curb growth that official settings cannot disable, add a `BEFORE INSERT ... RAISE(IGNORE)` trigger on the `logs` table and confirm with `PRAGMA quick_check` and 60 seconds without row growth, and report this separately from reducing existing size (`DELETE` / `VACUUM`, which need a stop).
