# Releasing

One release tagged `vX.Y.Z` carries both the Host and the macOS Desktop. The Host
updater and the Desktop updater both read the repository's latest release, so a
release must always contain the assets of both. Releases are for macOS on Apple
silicon.

## Prerequisites

- "Immutable releases" is enabled in the repository settings. The Host refuses a
  release that is not immutable.
- A `Developer ID Application` signing identity in the Keychain, and a
  `notarytool` Keychain profile. `NEXUS_MAC_SIGN_IDENTITY` and
  `NEXUS_MAC_NOTARY_PROFILE` are non-secret identifier names; private keys and
  notary credentials stay in the Keychain.
- The Node.js major version that installations are expected to use. A Host
  artifact only installs on the same major version.

### Signing and notarization preflight

Before starting a full release build, verify both signing identity and
notarization profile connectivity:

```bash
security find-identity -v -p codesigning
xcrun notarytool history --keychain-profile "<profile>" --output-format json >/dev/null
```

> Note: Entries stored in the macOS Data Protection Keychain do not appear in
> `security dump-keychain`. Check the exit status of `xcrun notarytool history`
> instead.

You can also run the release script preflight without building:

```bash
NEXUS_MAC_SIGN_IDENTITY="Developer ID Application: ..." \
NEXUS_MAC_NOTARY_PROFILE="<profile>" \
bash apps/desktop/scripts/package-mac.sh --check
```

## Build

1. Set the same `X.Y.Z` in `package.json` and `apps/desktop/package.json`, then
   commit and push. The working tree must be clean. Record the commit with
   `sha=$(git rev-parse HEAD)` and do not change the checkout until publishing.
2. Remove artifacts of earlier builds, so that a failed build cannot leave an
   old file with the same name to be uploaded. Then build the Host artifact:

   ```bash
   rm -rf tmp/host-package && rm -f apps/desktop/out/Nexus-Desktop-*
   pnpm package:host
   ```

3. Build, sign and notarize Desktop:

   ```bash
   export NEXUS_MAC_SIGN_IDENTITY="Developer ID Application: ..."
   export NEXUS_MAC_NOTARY_PROFILE="..."
   pnpm --dir apps install --frozen-lockfile
   pnpm --dir apps/desktop release:mac
   ```

## Publish

Create a draft with every asset. An immutable release cannot be edited after it
is published, so check the draft first.

```bash
desktop=apps/desktop/out
# Both builds must come from the commit that the tag will point to.
test "$(git rev-parse HEAD)" = "$sha" && test -z "$(git status --porcelain)"
grep -F "\"revision\": \"$sha\"" tmp/host-package/nexus-host-darwin-arm64.json
gh release create vX.Y.Z --target "$sha" --draft --title vX.Y.Z --notes-file <notes.md> \
  scripts/runtime-package.mjs \
  tmp/host-package/nexus-host-darwin-arm64.tar.gz \
  tmp/host-package/nexus-host-darwin-arm64.json \
  "$desktop/Nexus-Desktop-mac-arm64-X.Y.Z.dmg" \
  "$desktop/Nexus-Desktop-mac-arm64-X.Y.Z.dmg.sha256" \
  "$desktop/Nexus-Desktop-mac-arm64.dmg" \
  "$desktop/Nexus-Desktop-mac-arm64.dmg.sha256" \
  "$desktop/Nexus-Desktop-mac-arm64-X.Y.Z.zip" \
  "$desktop/Nexus-Desktop-mac-arm64-X.Y.Z.zip.sha256" \
  "$desktop/Nexus-Desktop-darwin-arm64-releases.json"
```

Publish it as a normal release marked latest, not a prerelease.

## Verify

Run the read-only release verification script after publishing to check all 10
asset names, sizes, SHA-256 digests, the Latest Release API, both fixed
`/releases/latest/download/` URLs (HTTP 200 and digest), and the local Homebrew
cask (`packaging/homebrew/Casks/nexus.rb`):

```bash
node scripts/verify-release.mjs vX.Y.Z
```

### Distribution surface version checklist

Verify each surface independently rather than assuming they share one version:

- **App Store (iOS)**: published / review build version and `ios.buildNumber`
- **Google Play (Android)**: published / review build version and `android.versionCode`
- **GitHub Release**: immutable latest release tag `vX.Y.Z` with all 10 assets
- **Homebrew tap**: `Casks/nexus.rb` version and SHA-256 matching `Nexus-Desktop-mac-arm64.dmg`
- **Installed Desktop**: signed `Nexus Desktop.app` bundle version and Gatekeeper check
- **Host revision**: active `runtime/current/dist/runtime-build.json` (`version` and 40-char `revision`)

### Updating a Host from an immutable release tarball

- **Fresh or stopped Host**:
  ```bash
  node scripts/runtime-package.mjs install <HOME> --start true
  ```
- **Running Host** (keeps the active Host serving while downloading and verifying):
  1. `node scripts/runtime-package.mjs check <current-version>`
     (returns `null` when the version number matches even if the revision differs;
     pass `--allow-same-version --current-revision <current-sha>` and optionally
     `--target-tag vX.Y.Z` to accept a same-version, different-revision immutable
     release with `sameVersion: true`. Identical revisions return `null`, and
     downgrades are refused. Via an authenticated Host, the equivalent command is
     `nexusctl host check-update --allow-same-version [--target-tag vX.Y.Z]`).
  2. `node scripts/runtime-package.mjs prepare-official <HOME> '<approval-json>' <operation-uuid>`
  3. `node scripts/runtime-release.mjs check <HOME> <candidate-dir> <target-revision>`
  4. `nexusctl host switch-release <candidate-dir> --revision <target-revision> --confirm true`
     (reports any `src/storage/migrations` diff and warns on removed or modified
     migrations before stopping the current Host).

  Activation runs the candidate's own script, and releases up to v0.2.1 refuse
  the candidate of step 2 with `invalid_prepared_release_owner` (the previous
  Host is restarted). For those targets, delete
  `<candidate-dir>/.nexus-prepared.json` between steps 3 and 4. The file only
  lets a failed remote update discard its own candidate. Updates started from
  Desktop or Mobile are not affected.

For the first release there is no earlier version to update from. Check a fresh
installation with the README commands, `node runtime-package.mjs check X.Y.Z`
(prints `null`), startup, pairing, restart, and the signed Desktop on another
account or Mac.

From the second release on:

- `node scripts/runtime-package.mjs check <previous version>` prints the new release.
- A Host on the previous version updates from Desktop or the mobile app and
  reports the new revision.
- A signed Desktop on the previous version finds the update and installs it.
