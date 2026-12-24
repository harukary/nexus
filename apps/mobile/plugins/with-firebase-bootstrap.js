const { withAppDelegate } = require("expo/config-plugins");

// RNFirebase 26 looks for factory.startReactNative in AppDelegate.swift.
// Expo 58 starts React Native in SceneDelegate, so the upstream plugin may
// import FirebaseCore without initializing the default Firebase app.
const launchMethod = /^([ \t]*)(?:public\s+)?override\s+func\s+application\s*\(\s*_\s+application\s*:\s*UIApplication\s*,\s*didFinishLaunchingWithOptions\s+launchOptions\s*:\s*\[UIApplication\.LaunchOptionsKey\s*:\s*Any\]\?\s*(?:=\s*nil)?\s*\)\s*->\s*Bool\s*\{/m;

function ensureFirebaseBootstrap(contents) {
  if (/^[ \t]*FirebaseApp\.configure\(\)[ \t]*(?:\/\/.*)?$/m.test(contents)) return contents;
  if (!launchMethod.test(contents)) {
    throw new Error("Cannot locate the iOS launch method for Firebase initialization.");
  }
  if (!/^[ \t]*import\s+Firebase(?:Core)?[ \t]*$/m.test(contents)) {
    contents = "import FirebaseCore\n" + contents;
  }
  return contents.replace(launchMethod, (header, indent) =>
    header + "\n" + indent + "  FirebaseApp.configure()"
  );
}

module.exports = (config) => withAppDelegate(config, (next) => {
  if (next.modResults.language !== "swift") {
    throw new Error("Nexus Firebase initialization requires a Swift AppDelegate.");
  }
  next.modResults.contents = ensureFirebaseBootstrap(next.modResults.contents);
  return next;
});
module.exports.ensureFirebaseBootstrap = ensureFirebaseBootstrap;
