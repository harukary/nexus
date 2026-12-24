# Host And Restart

## Switching hosts, cleaning an old host, stopping diagnostic processes
- **Switching hosts**: do not carry over assumptions about the old remote. Re-check `hostname`, Git root, required toolchain and build outputs, Simulator UDID, and `process started / port LISTEN / localhost response / external URL response` on the current host. If `pnpm run` fails in a pre-start dependency gate, do not confuse it with an app failure.
- **Cleaning an old host**: stopping services, removing projected secrets, and deleting the source checkout are separate gates. Before deleting a checkout, confirm tools referring to it, running cwd, and preservation of unpushed, untracked, and generated output.
- **Stopping temporary processes**: do not kill by command line substring, to avoid taking down the controller shell. Re-check executable, arguments, and PID ancestry and stop only the target PID.

## Build / Restart / Read-back
1. A daemon reading compiled `dist` needs `pnpm build` or equivalent after source changes before restart.
2. **Restart surfaces differ**: `nexusctl restart` reserves a graceful restart through the API; `nexusctl host restart [--force true]` from Mobile or CLI follows the host maintenance contract; `nexusctl daemon-restart` is the supervisor's internal entry (calling it from an active turn can cut its own connection, so do not judge success from a CLI timeout or exit code alone, and do not blindly retry). Match acceptance and completion by the request ID in host state and startup events; do not use a Thread notification message to judge completion.
3. **Completion check**: `restart.ownerPid` / `ownerStartedAt` in the authenticated `/api/health` are control metadata and may keep old values. Read back the real PID from `lsof -nP -iTCP:<port> -sTCP:LISTEN` for the `gatewayPort` of `nexusctl paths`, `$NEXUS_HOME/logs/supervisor.log` (`server.child_started` / `port_busy`), and the response of the changed API or command itself.

## Host events and runtime env
- Investigate events with `nexusctl host status` and `nexusctl host events --limit 50 --source system --event-type TYPE` (no payload).
- For local checks after a failed startup use `nexusctl host recovery-status`. To recover, fix the target host, stop the registered service safely, then `nexusctl host recover retry --confirm true`, or `nexusctl host recover rollback --confirm true` when the same database schema can be confirmed. Then run `nexusctl ensure` and check state. Database restore and manual removal of old releases are not part of normal recovery.
- The daemon reads `NEXUS_HOME/{.bitwarden.env,.env,.env.secret,run/runtime-secrets.env}`, separately from the shell's `printenv` (with `NEXUS_HOME` set explicitly, the repository `.env` may not be read). Check key presence without showing values, and after changes restart and confirm the real path responds.
