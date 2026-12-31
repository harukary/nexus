import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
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
            hostId: "host", setHostId: () => {}, picker: false, openThread: () => {}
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
      const state = { fail: true };
      const row = { name: "Private thread", id: "private-id", apiEquivalentCostUsd: 42, tokens: 200, models: [] };
      const data = {
        view: "dashboard", window: { range: "7d" }, apiEquivalentCostUsd: 42,
        pools: [], quotas: [], breakdown: { bot: [], project: [], thread: [row], model: [] }, directThreads: [row]
      };
      Object.defineProperty(window, "nexus", { value: {
        call: async (_host: string, method: string) => {
          calls.push(method);
          return state.fail ? { ok: false, message: "Host unavailable", kind: "unavailable" }
            : { ok: true, value: data };
        }
      } });
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (text: string) => { clipboard.push(text); }
      } });
      return { calls, clipboard, state, data };
    });
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });

    await expect(page.getByRole("status")).toContainText("Host unavailable");
    await bridge.evaluate(({ state }) => { state.fail = false; });
    await page.getByText("Retry").click();
    // This Host predates the daily series: the amount stays, nothing is invented.
    await expect(page.getByText("Update this Host to see the daily trend and token breakdown.")).toBeVisible();
    await expect(page.getByRole("group", { name: "Unit" })).toHaveCount(0);
    await expect(page.locator(".dv-trend")).toHaveCount(0);
    const shots = process.env.NEXUS_DASHBOARD_SHOTS;
    const shot = async (name: string) => {
      if (shots) await page.locator(".dv-usage").screenshot({ path: resolve(shots, name), animations: "disabled" });
    };
    await page.addStyleTag({ path: resolve("src/renderer/styles.css") });
    await shot("older-host.png");
    // Nothing in the period could be measured: dashes everywhere, no zero.
    await bridge.evaluate(({ data }) => {
      const unknown = { turns: 2, unmeasuredTurns: 2, unpricedTurns: 0, apiEquivalentCostUsd: null, tokens: null };
      Object.assign(data, {
        apiEquivalentCostUsd: 0, usage: { total: unknown, daily: [{ date: "2026-04-14", ...unknown }] }
      });
    });
    await page.getByRole("button", { name: "Refresh dashboard" }).click();
    await expect(page.locator(".dv-figures strong").first()).toHaveText("—");
    await expect(page.locator(".dv-trend")).toContainText("Max —");
    await page.getByRole("button", { name: "Tokens" }).click();
    await expect(page.locator(".dv-figures strong").first()).toHaveText("—");
    await expect(page.locator(".dv-kinds dd")).toHaveText(["—", "—", "—", "—"]);
    await expect(page.locator(".dv-usage")).not.toContainText(/without|unknown|missing|not measured/i);
    await shot("unmeasured.png");
    await page.getByText("Threads", { exact: true }).click();
    await expect(page.getByText("Private thread")).toBeVisible();
    await bridge.evaluate(({ calls }) => { calls.length = 0; });
    await page.getByRole("button", { name: "Refresh dashboard" }).click();
    await expect.poll(() => bridge.evaluate(({ calls }) => [...calls])).toEqual(["getUnifiedUsage", "getUsageDashboard"]);
    await page.getByRole("button", { name: "More options" }).click();
    await page.getByText("JSON export").click();
    await page.getByText("Copy JSON").click();
    await expect.poll(() => bridge.evaluate(({ clipboard }) => clipboard.length)).toBe(1);
    expect(await bridge.evaluate(({ clipboard }) => clipboard[0])).not.toContain("private-id");
    await page.getByRole("checkbox").check();
    await page.getByText("Copy JSON").click();
    await expect.poll(() => bridge.evaluate(({ clipboard }) => clipboard[1])).toContain("private-id");
  } finally {
    await app?.close();
    await rm(profile, { recursive:true, force:true });
  }
});
