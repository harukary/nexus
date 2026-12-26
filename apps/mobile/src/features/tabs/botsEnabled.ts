import Constants from "expo-constants";

// Held back from the store build only; internal testing, development and QA keep Bots.
export const botsEnabled = Constants.expoConfig?.extra?.nexusBuildTarget !== "production";
