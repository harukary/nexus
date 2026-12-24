const { createRunOncePlugin } = require("expo/config-plugins");

// Expo's default prebuild plugins apply expo-apple-authentication whenever
// the dependency is installed. Reserve its run-once identity on builds that
// do not offer Apple sign-in, without removing the native module from Metro.
module.exports = createRunOncePlugin((config) => config, "expo-apple-authentication");
