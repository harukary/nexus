# Releasing

One release tagged `vX.Y.Z` carries both the Host and the macOS Desktop. The Host
updater and the Desktop updater both read the repository's latest release, so a
release must always contain the assets of both. Releases are for macOS on Apple
silicon.

## Prerequisites

- "Immutable releases" is enabled in the repository settings. The Host refuses a
  release that is not immutable.
- A `Developer ID Application` signing identity in the Keychain, and a
  `notarytool` Keychain profile.
- The Node.js major version that installations are expected to use. A Host
  artifact only installs on the same major version.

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

For the first release there is no earlier version to update from. Check a fresh
installation with the README commands, `node runtime-package.mjs check X.Y.Z`
(prints `null`), startup, pairing, restart, and the signed Desktop on another
account or Mac.

From the second release on:

- `node scripts/runtime-package.mjs check <previous version>` prints the new release.
- A Host on the previous version updates from Desktop or the mobile app and
  reports the new revision.
- A signed Desktop on the previous version finds the update and installs it.
