---
name: nexus-release
description: Cut and verify a public HARUKARY Nexus release (Host tarball, signed/notarized Mac Desktop DMG, GitHub Release, Homebrew tap update, and mobile build-target separation). Use when preparing or publishing vX.Y.Z releases or mobile release candidates in harukary/nexus.
---

# Nexus Release

Public OSS release workflow for `harukary/nexus`. Keep store credentials, Bitwarden mappings, review-host URLs, and personal hostnames out of this repository.

## 1. Pre-flight & Version Alignment

- Work on clean, pushed `main` (`git status -sb`). Preserve unrelated concurrent edits.
- Host (`package.json`) and Desktop (`apps/desktop/package.json`) ship together in one `vX.Y.Z` release and **must have the exact same version** (`package-mac.sh --release` enforces this).
- Run checks before tagging or packaging:
  - Root: `pnpm lint`, `pnpm test`, `pnpm build`, `pnpm context:audit:public`
  - Desktop: `pnpm --dir apps/desktop lint && pnpm --dir apps/desktop test && pnpm --dir apps/desktop build`
  - Mobile: `pnpm --dir apps/mobile lint && pnpm --dir apps/mobile test`

## 2. Host Package & Signed Mac Desktop DMG

- **Host package** (macOS Apple Silicon, clean committed tree):
  ```bash
  pnpm package:host
  ```
  Outputs `nexus-host-darwin-arm64.tar.gz` and `nexus-host-darwin-arm64.json` (includes `nodeMajor` for legacy clients and `minNodeVersion` for `>=22.13.0` clients). Do not bundle `node_modules` into the tarball.
- **Desktop DMG** (requires `NEXUS_MAC_SIGN_IDENTITY` and `NEXUS_MAC_NOTARY_PROFILE`):
  ```bash
  pnpm --dir apps/desktop release:mac
  ```
  Verify the built `.app` passes `codesign --verify --deep --strict` and `spctl -a -vv` (`Notarized Developer ID`). Ensure the release includes both the versioned DMG and the fixed-name `Nexus-Desktop-mac-arm64.dmg` so `/download/` links stay stable.

## 3. GitHub Release (`vX.Y.Z`)

- Create a draft release first, attach all release assets (including `scripts/runtime-package.mjs`, Host tarball + manifest JSON, versioned & fixed-name DMG, and updater manifest), verify every asset digest and count, and publish only after explicit confirmation.
- Verify the published latest download links respond (`200 OK`):
  - `https://github.com/harukary/nexus/releases/latest/download/Nexus-Desktop-mac-arm64.dmg`
  - `https://github.com/harukary/nexus/releases/latest/download/nexus-host-darwin-arm64.json`
- Test fresh installation with `scripts/desktop-local-install.sh --check` (and `--yes` in an isolated test environment when changing installer behavior).

## 4. Homebrew Tap (`harukary/homebrew-tap`)

- Compute the SHA-256 of the published `Nexus-Desktop-mac-arm64.dmg`.
- Update `packaging/homebrew/Casks/nexus.rb` in `harukary/nexus` and mirror it to `Casks/nexus.rb` in `harukary/homebrew-tap` with matching `version` and `sha256`.
- Verify Ruby syntax with `ruby -c packaging/homebrew/Casks/nexus.rb`.

## 5. Mobile Build Targets (`apps/mobile/`)

Always keep store candidates and internal builds separated by target:

| Target | Purpose | Held-back features (e.g. Bots) | Distribution |
| --- | --- | --- | --- |
| `production` | Sole store candidate | Hidden | TestFlight / Play Internal first, then store review |
| `internal` | Internal QA only | Shown | TestFlight / Play Internal only (never promote/submit) |

- Allocate **higher** `ios.buildNumber` / `android.versionCode` for `internal` than for `production`, and verify the `production` candidate on real devices first.
- Build and verify artifacts through `apps/mobile/scripts/release/build.mjs`:
  ```bash
  pnpm --dir apps/mobile release:build production ios
  pnpm --dir apps/mobile release:build production android
  pnpm --dir apps/mobile release:build production ios --verify
  pnpm --dir apps/mobile release:build production android --verify
  ```
- See `apps/mobile/scripts/release/README.md` for signing and upload commands (`asc.mjs`, `google-play.mjs`).
