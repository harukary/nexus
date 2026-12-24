# Simulator resource management

Use when the user wants slimmer Simulators. simslim is an optional dependency; normal operation continues without it.

```bash
nexus mobile setup --platform ios-simulator --slim true
nexus mobile measure --device <id>
nexus mobile slim --device <id> --requires push,storekit,universal-links
nexus mobile doctor --device <id> --slim true --requires push,storekit,universal-links
nexus mobile restore --device <id>
```

- `slim` / `restore` may reboot. Apply only to a single target whose ownership and use you checked. Check category and feature IDs with `doctor --slim true`, keep needed features with `--except` / `--keep` or a repository-managed `--profile`, and check feature requirements with `--requires`. Search, StoreKit/Push, Web, Photos, and iCloud are kept by default. Check other OS integration needs individually.
- Use the standard state or a real device for final acceptance QA, for isolating OS integration defects, and when required features are unclear. No bulk changes to all devices, resident monitoring, or disk deletion.
- Report the target, backend, connection state, observed results, measured values before and after (if measured), and unverified items.
