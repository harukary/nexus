# Bitwarden Ops Reference

## Three-layer projection diagnosis and safe `.env` handling
- Separate secret presence into three layers: (1) the definition in the private mapping, (2) the projection on the `NEXUS_HOME` runtime side, (3) the repo-local projection (including mismatched loader paths between the root and nested app subdirectories). In `runtime-direct` mode, a missing local projection file alone does not mean missing.
- **Do not `source` a `.env` containing quoted JSON in a shell.** Read only the target key with a parser, strip the outer quotes, validate the JSON, and pass it directly to the target process's stdin.
- Do not mistake a helper's unsupported option error for a missing secret; check `--help`, make an equivalent safe call, and read back after projection.
