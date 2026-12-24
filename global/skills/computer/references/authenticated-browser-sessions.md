# Handoff for logging in to the dedicated browser profile

Everyday Chrome and the dedicated `nexus browser` profile do not share authentication. Involve `computer` only when the first login of the dedicated profile needs help with a native macOS dialog.

1. Fix the `pid` and `window_id` of the dedicated Chrome started by `nexusctl browser login`, and help only with the required native dialogs without leaving passwords or one-time codes in captures or logs.
2. After confirming login with the target account, quit the dedicated Chrome normally, confirm `stopped` with `nexusctl browser status`, and always return to `nexus browser` for the actual work and read-back.
