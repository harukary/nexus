import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";

test("Dashboard refreshes visible queries and exports details only after opt-in", async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createElement } from "react";
        import { createRoot } from "react-dom/client";
        import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
        import { AnalyticsView } from "./src/renderer/AnalyticsView";
        createRoot(document.getElementById("root")).render(createElement(
          QueryClientProvider, { client: new QueryClient() },
          createElement(AnalyticsView, {
            hosts: [{ serverId: "host", deviceId: "device", state: "connected", name: "Mock host" }],
            hostId: "host", setHostId: () => {}, picker: false, openThread: () => {},
            initialBreakdown: "threads"
          })
        ));
      `,
      resolveDir: process.cwd(),
      loader: "tsx"
    },
    jsx: "automatic",
    loader: { ".png": "dataurl" },
    bundle: true,
    write: false,
    logLevel: "silent"
  });
  const profile = await mkdtemp(join(tmpdir(), "dashboard-offline-"));
  let app: ElectronApplication | undefined;
  try {
    const entry = join(profile, "offline.cjs");
    await writeFile(entry, `
      const {app, BrowserWindow, session} = require("electron");
      app.whenReady().then(() => {
        session.defaultSession.webRequest.onBeforeRequest((details, callback) =>
          callback({cancel: /^https?:/.test(details.url)}));
        const window = new BrowserWindow({show:false, webPreferences:{backgroundThrottling:false}});
        window.loadURL("about:blank");
      });`);
    app = await electron.launch({ args: [entry, "--user-data-dir=" + profile, "--disable-background-networking"] });
    const page = await app.firstWindow();
    await page.route("**/*", route => route.abort());
    await page.setContent('<div id="root"></div>');
    const bridge = await page.evaluateHandle(() => {
      const calls: string[] = [];
      const clipboard: string[] = [];
      const state = { failThreads: true };
      const totals = {
        turns: 1, exactTokenTurns: 0, contextOnlyTurns: 1, estimatedUsd: null, sumStepContext: 0,
        uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
        reasoningTokens: 0, toolCalls: 0, stepCount: 1, unpricedModels: ["private-model"]
      };
      const windowPeriod = { range: "7d", from: null, to: null };
      const thread = {
        conversationId: "private-thread-id", title: "Private thread title",
        backends: [], models: [], totals
      };
      const responses: Record<string, unknown> = {
        getUsageAnalyticsSummary: {
          window: windowPeriod, totals: { ...totals, turns: 60 }, daily: [], byBackend: [],
          byProject: [{ projectId: "private-project-id", projectName: "Private project", totals }]
        },
        listThreadUsageAnalytics: {
          items: [thread, ...Array.from({ length: 49 }, (_, index) => ({
            ...thread, conversationId: `thread-${index}`, title: `Thread ${index}`
          }))],
          totalCount: 60
        },
        getUnifiedUsage: { backends: [{ backend: "claude", error: "private error" }] },
        getThreadUsageAnalytics: { window: windowPeriod, thread, turns: [] },
        listSkillUsageAnalytics: { items: [] }
      };
      Object.defineProperty(window, "nexus", { value: {
        call: async (_host: string, method: string) => {
          calls.push(method);
          return method === "listThreadUsageAnalytics" && state.failThreads
            ? { ok: false, message: "private thread error", kind: "unavailable" }
            : { ok: true, value: responses[method] };
        }
      } });
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (text: string) => { clipboard.push(text); }
      } });
      return { calls, clipboard, state };
    });
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });

    await expect(page.getByText("Partial dashboard: Thread telemetry unavailable.")).toBeVisible();
    await bridge.evaluate(({ state }) => { state.failThreads = false; });
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByText("Showing top 50 of 60 matching threads · 10 omitted")).toBeVisible();

    await page.getByRole("button", { name: /Private thread title/ }).click();
    const detail = page.getByLabel("Turn-by-turn telemetry");
    await expect(detail.getByText("0 of 1 recorded turns · 1 omitted", { exact: false })).toBeVisible();
    await bridge.evaluate(({ calls }) => { calls.length = 0; });
    await page.getByRole("button", { name: "Refresh dashboard" }).click();
    await expect.poll(() => bridge.evaluate(({ calls }) => [...calls].sort())).toEqual([
      "getThreadUsageAnalytics", "getUnifiedUsage", "getUsageAnalyticsSummary", "listThreadUsageAnalytics"
    ]);

    await detail.getByRole("button", { name: "JSON" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("button", { name: "Copy", exact: true }).click();
    const aggregate = await bridge.evaluate(({ clipboard }) => clipboard.at(-1)!);
    expect(JSON.parse(aggregate)).toMatchObject({ window: { range: "7d" }, totals: { turns: 1 } });
    expect(aggregate).not.toMatch(/private|Private|unpricedModels/);

    await drawer.getByRole("checkbox", { name: "Include details with identifiers" }).check();
    await expect(drawer).toContainText("0 of 1 recorded turns · 1 omitted");
    await drawer.getByRole("button", { name: "Copy", exact: true }).click();
    expect(await bridge.evaluate(({ clipboard }) => clipboard.at(-1))).toContain("private-thread-id");
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Skill usage", exact: true }).click();
    await expect(page.getByRole("region", { name: "Skill usage" })).toContainText("no observed use");
    await expect(page.getByText("No Skill usage or catalog entries available for this filter.")).toBeVisible();
    await bridge.evaluate(({ calls }) => { calls.length = 0; });
    await page.getByRole("button", { name: "Refresh dashboard" }).click();
    await expect.poll(() => bridge.evaluate(({ calls }) => [...calls])).toEqual(["listSkillUsageAnalytics"]);
  } finally {
    await app?.close();
    await rm(profile, { recursive:true, force:true });
  }
});
