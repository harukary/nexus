---
name: mobile
description: Set up, diagnose, and operate physical iPhones and iPads, iOS Simulators, and Android devices and emulators with the nexus mobile CLI for screen QA, app management, and Simulator slimming. Not for builds, store distribution, macOS, or web DOM.
---

# Mobile

## Scope and operation path

The owner connects the Nexus app to a host with `nexusctl pair`. The steps below are for operating QA devices.

Detect, prepare, observe, operate, and slim Simulators only through `nexus mobile`. `nexus mobile help` is the source of truth for commands and options. Do not call internal tools directly in normal operation, and do not fall back to another backend or device on failure. A product repository's own test suite is separate from this path.

```bash
nexus mobile doctor
nexus mobile list-devices
nexus mobile doctor --device <id>
nexus mobile screenshot --device <id>
```

- Give the device ID explicitly or use the repository's `.agents/skills/sim/config.json` (`ios.device_udid`, `ios.app_bundle_id`, `android.serial`). Do not guess among candidates. Creating, cloning, or deleting Simulators and emulators needs explicit user instruction.
- Check missing tools with `nexus mobile setup --platform <ios-device|ios-simulator|android>` and add `--install true` only when allowed to install. For first iPhone pairing the owner runs `nexusctl mobile pair --to <tailscale-device> --as <alias>` in an interactive terminal and approves on the device. Keep keys and codes out of conversations and logs. Revoking trust on the device and deleting stored host keys follow the owner's explicit instruction.

## Safety and QA

- Observe, act, confirm. Do not resend an operation with an unknown result before observing again. Check the app version, connection target, and actual screen, and separate failures of the automation from app defects.
- `configured` for a physical iPhone only means stored pairing. Confirm reachability with a real `screenshot`. `tap/swipe/type` use pixel coordinates of the latest image and `--look-id` (about 60 seconds, single use); do not put other observations or actions in between. Do not use `list-elements` without coordinates for element operations.
- Follow asynchronous installs to a real device with `install-status`. Do not substitute plain pasting for testing Japanese IME conversion. Do not treat Simulator results as device results.
- For OS consent, authentication, sending, and deletion, check permission and purpose. Delete unneeded temporary screenshots after QA.

Only when Simulator slimming is needed, see [simslim operation and restore](references/simulator-slim.md).

## Completion check

Report the target device, app version, operations performed, results observed afterwards, and what was not verified.
