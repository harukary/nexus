# Coordinates and evidence

## Window coordinates

Images from `get-window-state` and `screenshot` are in pixel coordinates within that window. Pass image pixel coordinates directly to `click --x/--y` and `drag --from-x/...`. Cua Driver converts Retina scale and macOS screen points internally. Do not multiply manually or add the window frame position.

When AX elements exist, prefer `element_token` over coordinates. Build `<snapshot_id>:N` from the `snapshot_id` of `get-window-state` and `[N]` in the tree, and use it in the same `--session`. Old element tokens are invalid after a new capture. `--session` is a public label for the execution context, not a credential.

## Evidence

When treating a screenshot as verification, check that the file exists and is non-empty, the target window, and the screen state after capture. Do not consider an operation successful when the driver returns `effect:"unverifiable"`; confirm by capturing again. Do not retry an unknown change unconditionally.

Minimize captures of login, OTP, and secret screens, and do not share originals.
