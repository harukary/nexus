#!/usr/bin/env bash
# Build a standalone, debug-signed local QA APK without touching the installed Play application.
set -euo pipefail
cd "$(dirname "$0")/../.."
export NEXUS_BUILD_TARGET="${1:-local}"
[[ "$NEXUS_BUILD_TARGET" == local || "$NEXUS_BUILD_TARGET" == cloud-qa ]] || { echo "Select local or cloud-qa." >&2; exit 1; }
export EXPO_NO_DOTENV=1
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export LANG=en_US.UTF-8
unset NEXUS_ANDROID_RELEASE_SIGNING
mkdir -p dist
mkdir dist/.native-build-lock || { echo "Another native build owns the workspace." >&2; exit 1; }
trap 'rmdir dist/.native-build-lock' EXIT
CI=1 pnpm exec expo prebuild --platform android --clean --no-install
(cd android && ./gradlew --no-daemon :app:assembleRelease)
mkdir -p dist/qa/android
cp android/app/build/outputs/apk/release/app-release.apk dist/qa/android/Nexus-QA.apk
ls -l dist/qa/android/Nexus-QA.apk
shasum -a 256 dist/qa/android/Nexus-QA.apk
