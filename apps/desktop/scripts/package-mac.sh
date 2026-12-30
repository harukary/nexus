#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)" == Darwin ]] || { echo "macOS is required." >&2; exit 1; }
# Keep at least one argument for macOS's Bash 3.2 (nounset + empty arrays).
args=( "--platform=darwin" )
suffix=development
release=false
check_only=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release) release=true ;;
    --check) check_only=true; release=true ;;
    *) echo "Usage: package-mac.sh [--release [--check] | --check]" >&2; exit 2 ;;
  esac
  shift
done
if [[ "$release" == true ]]; then
  # NEXUS_MAC_SIGN_IDENTITY and NEXUS_MAC_NOTARY_PROFILE are non-secret
  # identifier names; signing keys and notary credentials stay in the Keychain.
  if [[ -z "${NEXUS_MAC_SIGN_IDENTITY:-}" ]]; then
    echo "NEXUS_MAC_SIGN_IDENTITY is unset. Set a Developer ID Application signing identity name (non-secret identifier; private key stays in Keychain)." >&2
    echo "Check available identities with: security find-identity -v -p codesigning" >&2
    exit 1
  fi
  if [[ -z "${NEXUS_MAC_NOTARY_PROFILE:-}" ]]; then
    echo "NEXUS_MAC_NOTARY_PROFILE is unset. Set a notarytool Keychain profile name (non-secret identifier; credentials stay in Keychain)." >&2
    echo "Verify a profile with: xcrun notarytool history --keychain-profile <profile> --output-format json" >&2
    exit 1
  fi
  security find-identity -v -p codesigning | grep -F "$NEXUS_MAC_SIGN_IDENTITY" | grep -q 'Developer ID Application' || {
    echo "Developer ID Application signing identity unavailable. Check with: security find-identity -v -p codesigning" >&2; exit 1;
  }
  version="$(node -p 'require("./package.json").version')"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Stable Desktop version required." >&2; exit 1; }
  # Host and Desktop ship in one vX.Y.Z release, so their versions must match.
  [[ "$version" == "$(node -p 'require("../../package.json").version')" ]] || {
    echo "Desktop and Host versions differ." >&2; exit 1;
  }
  # Fail fast before building. Data Protection Keychain items do not appear in
  # `security dump-keychain`, so rely on the notarytool exit status.
  xcrun notarytool history --keychain-profile "$NEXUS_MAC_NOTARY_PROFILE" --output-format json >/dev/null || {
    echo "notarytool Keychain profile check failed. Verify with: xcrun notarytool history --keychain-profile <profile> --output-format json" >&2; exit 1;
  }
  if [[ "$check_only" == true ]]; then
    echo "Release preflight OK (version $version)."
    exit 0
  fi
  args+=( "--osx-sign.identity=$NEXUS_MAC_SIGN_IDENTITY" "--osx-notarize.keychainProfile=$NEXUS_MAC_NOTARY_PROFILE" "--extra-resource=scripts/nexus-desktop-stable-release" )
  suffix="$version"
fi
pnpm build
node scripts/write-licenses.mjs out/licenses
# Keep the existing app bundle identity and name across builds. Only the built
# renderer/main/preload and explicitly selected public setup scripts are copied.
pnpm exec electron-packager . 'Nexus Desktop' --arch=arm64 --out=out --overwrite --prune=false \
  --app-bundle-id=com.harukary.nexus.desktop --app-category-type=public.app-category.developer-tools --icon=assets/icon.icns \
  --ignore='^/(assets|src|tests|node_modules|out|test-results|playwright-report|scripts)' \
  --ignore='^/vite.config.ts$' --ignore='^/tsconfig.json$' --ignore='^/playwright.config.ts$' --ignore='^/vitest.config.ts$' \
  --extra-resource=../../scripts/runtime-package.mjs --extra-resource=../../scripts/desktop-local-install.sh --extra-resource=out/licenses "${args[@]}"
app="out/Nexus Desktop-darwin-arm64/Nexus Desktop.app"
[[ -d "$app" && -f "$app/Contents/Resources/runtime-package.mjs" && -f "$app/Contents/Resources/desktop-local-install.sh"  ]]
for license in LICENSE LICENSE.electron LICENSES.chromium.html THIRD_PARTY_LICENSES.txt THIRD_PARTY_NOTICES.md; do
  [[ -s "$app/Contents/Resources/licenses/$license" ]] || { echo "Missing bundled license: $license" >&2; exit 1; }
done
if [[ "$suffix" != development ]]; then
  [[ -f "$app/Contents/Resources/nexus-desktop-stable-release" ]]
  codesign --verify --deep --strict "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute "$app"
fi
# Stage the entire artifact set until all verification has succeeded. The
# stable manifest is promoted last; a failed DMG must not advertise a new ZIP.
stage="$(mktemp -d "out/.desktop-release.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
archive_name="Nexus-Desktop-mac-arm64-$suffix.zip"
archive="$stage/$archive_name"
ditto -c -k --sequesterRsrc --keepParent "$app" "$archive"
(cd "$stage" && shasum -a 256 "$archive_name" > "$archive_name.sha256")
files=("$archive_name" "$archive_name.sha256")
if [[ "$suffix" != development ]]; then
  dmg_name="Nexus-Desktop-mac-arm64-$version.dmg"
  dmg="$stage/$dmg_name"
  # Both formats contain the same signed/notarized app. The disk image is
  # separately signed, notarized and stapled for the installation path.
  mkdir "$stage/dmg-source"
  ditto "$app" "$stage/dmg-source/Nexus Desktop.app"
  codesign --verify --deep --strict "$stage/dmg-source/Nexus Desktop.app"
  xcrun stapler validate "$stage/dmg-source/Nexus Desktop.app"
  ln -s /Applications "$stage/dmg-source/Applications"
  hdiutil create -volname "Nexus Desktop" -srcfolder "$stage/dmg-source" -format UDZO "$dmg"
  codesign --force --timestamp --sign "$NEXUS_MAC_SIGN_IDENTITY" "$dmg"
  codesign --verify --strict "$dmg"
  xcrun notarytool submit "$dmg" --keychain-profile "$NEXUS_MAC_NOTARY_PROFILE" --wait --output-format json | tee "$stage/dmg-notary.json"
  node -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); if(r.status!=="Accepted"){console.error("DMG notarization failed: "+r.status+" ("+r.id+")");process.exit(1)} console.log("DMG notarization accepted: "+r.id)' "$stage/dmg-notary.json"
  xcrun stapler staple "$dmg"
  xcrun stapler validate "$dmg"
  codesign --verify --strict "$dmg"
  spctl --assess --type open --context context:primary-signature "$dmg"
  hdiutil verify "$dmg"
  (cd "$stage" && shasum -a 256 "$dmg_name" > "$dmg_name.sha256")
  # The download page links to releases/latest/download/<fixed name>, so the same
  # image is also published without the version in its name.
  latest_dmg="Nexus-Desktop-mac-arm64.dmg"
  cp "$dmg" "$stage/$latest_dmg"
  (cd "$stage" && shasum -a 256 "$latest_dmg" > "$latest_dmg.sha256")
  node scripts/write-release-manifest.mjs "$version" "$archive"
  files+=("$dmg_name" "$dmg_name.sha256" "$latest_dmg" "$latest_dmg.sha256" "Nexus-Desktop-darwin-arm64-releases.json")
fi
for file in "${files[@]}"; do
  mv -f "$stage/$file" "out/$file"
  printf '%s\n' "out/$file"
done
