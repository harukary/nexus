const { withAppBuildGradle, withXcodeProject } = require("expo/config-plugins");

// Signing values come only from the release scripts' environment; nothing is stored in the repo.
// Without them, prebuild output keeps the default development signing.

const ANDROID_MARKER = "// nexus-mobile:release-signing";
const ANDROID_BLOCK = `
${ANDROID_MARKER}
android {
    signingConfigs {
        release {
            storeFile file(System.getenv('NEXUS_UPLOAD_STORE_FILE'))
            storePassword System.getenv('NEXUS_UPLOAD_STORE_PASSWORD')
            keyAlias 'nexus-upload'
            keyPassword System.getenv('NEXUS_UPLOAD_STORE_PASSWORD')
        }
    }
    buildTypes {
        release {
            signingConfig signingConfigs.release
        }
    }
}
`;

function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (next) => {
    if (process.env.NEXUS_ANDROID_RELEASE_SIGNING !== "true") return next;
    if (!next.modResults.contents.includes(ANDROID_MARKER)) {
      next.modResults.contents = `${next.modResults.contents.trimEnd()}\n${ANDROID_BLOCK}`;
    }
    return next;
  });
}

function applyIosSigning(configurations, env = process.env) {
  const profile = env.NEXUS_IOS_PROFILE_NAME;
  const team = env.NEXUS_IOS_TEAM_ID;
  if (!profile || !team) return;
  // Pin the exact locally installed certificate when several identities
  // match. The QA device build uses its development certificate's SHA-1.
  const certificate = env.NEXUS_IOS_SIGNING_CERTIFICATE_SHA1;
  if (certificate && !/^[0-9a-fA-F]{40}$/.test(certificate)) {
    throw new Error("NEXUS_IOS_SIGNING_CERTIFICATE_SHA1 must be a certificate fingerprint");
  }
  const identity = `"${certificate || "Apple Distribution"}"`;
  for (const item of Object.values(configurations)) {
    // Only the app target defines a bundle identifier; Pods live in a separate project.
    if (item?.name !== "Release" || !item.buildSettings?.PRODUCT_BUNDLE_IDENTIFIER) continue;
    Object.assign(item.buildSettings, {
      CODE_SIGN_STYLE: "Manual",
      CODE_SIGN_IDENTITY: identity,
      '"CODE_SIGN_IDENTITY[sdk=iphoneos*]"': identity,
      DEVELOPMENT_TEAM: team,
      PROVISIONING_PROFILE_SPECIFIER: `"${profile}"`
    });
  }
}

function withIosReleaseSigning(config) {
  return withXcodeProject(config, (next) => {
    applyIosSigning(next.modResults.pbxXCBuildConfigurationSection());
    return next;
  });
}

module.exports = (config) => withIosReleaseSigning(withAndroidReleaseSigning(config));
module.exports.applyIosSigning = applyIosSigning;
