import { defineConfig } from "@playwright/test";
export default defineConfig({ testDir: "./tests", testMatch: "**/*.spec.ts", workers: 1, timeout: 45000, use: { screenshot: "only-on-failure", actionTimeout: 15000, trace: "retain-on-failure" } });
