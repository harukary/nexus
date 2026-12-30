import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

type Fixture = { name: string; origin: string; serverId: string; qrPayload: string; rootId: string; allowed: string };

async function connect(page: Page, host: Fixture) {
  await page.getByLabel("Connection name").fill(host.name);
  await page.getByLabel("Pairing JSON").fill(host.qrPayload);
  await page.getByRole("button", { name: "Connect host", exact: true }).click();
  await expect(page.locator(`.status-host[title="${host.name} · connected"]`)).toBeVisible({ timeout: 15000 });
}

async function setWindowSize(app: ElectronApplication, width: number, height: number) {
  await app.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) return;
    win.setResizable(true);
    win.setSize(size.width, size.height);
  }, { width, height });
}

test("Dashboard Neon 2-layer telemetry: populated, light/dark, responsive 960px, breakdowns, JSON drawer, and empty host", async () => {
  test.setTimeout(180000);
  const profile = await mkdtemp(join(tmpdir(), "nexus-desktop-dashboard-"));
  const root = resolve("../..");
  const shotsDir = process.env.NEXUS_DASHBOARD_SHOTS ? resolve(process.env.NEXUS_DASHBOARD_SHOTS) : null;
  if (shotsDir) await mkdir(shotsDir, { recursive: true });
  const shot = async (page: Page, filename: string) => {
    if (shotsDir) await page.screenshot({ path: join(shotsDir, filename) });
  };

  const fixture = spawn(process.execPath, ["--import", "tsx", resolve("tests/fixture-daemon.mjs")], {
    cwd: root,
    env: { ...process.env, NEXUS_ANALYTICS_FIXTURE: "1" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const lines = createInterface({ input: fixture.stdout! });
  let stderr = "";
  fixture.stderr!.on("data", data => { stderr = (stderr + String(data)).slice(-2000); });

  let app: ElectronApplication | undefined;
  try {
    const hosts = await new Promise<Fixture[]>((res, rej) => {
      const timer = setTimeout(() => rej(new Error("Fixture startup timed out: " + stderr)), 25000);
      lines.on("line", line => {
        if (line.startsWith("NEXUS_FIXTURE ")) {
          clearTimeout(timer);
          res(JSON.parse(line.slice(14)));
        }
      });
      fixture.once("exit", code => { clearTimeout(timer); rej(new Error("Fixture exited: " + code + " " + stderr)); });
      fixture.once("error", err => { clearTimeout(timer); rej(err); });
    });
    const [alpha, beta] = hosts;

    app = await electron.launch({ args: [resolve("."), "--user-data-dir=" + profile] });
    const page = await app.firstWindow();
    await setWindowSize(app, 1440, 900);

    await page.getByRole("button", { name: "Connect a host", exact: true }).click();
    await connect(page, alpha);
    await connect(page, beta);

    // Explicitly switch to Light theme for deterministic light screenshot.
    const setTheme = async (mode: "light" | "dark") => {
      await sections.getByRole("button", { name: "Settings", exact: true }).click();
      await page.locator(".sidebar").getByRole("button", { name: "Appearance", exact: true }).click();
      await page.locator(".settings-card", { hasText: "Appearance & tabs" }).locator("select").first().selectOption(mode);
    };
    const sections = page.getByRole("navigation", { name: "Sections" });
    await setTheme("light");

    // Navigate to Dashboard via section rail.
    await sections.getByRole("button", { name: "Dashboard", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Dashboard", level: 1 })).toBeVisible();

    // Verify Layer 1 populated telemetry for Alpha.
    await expect(page.locator(".dashboard-hero-figure")).toContainText("$");
    await expect(page.locator(".dashboard-hero")).toContainText("priced");
    await expect(page.locator(".dashboard-hero")).toContainText("context-only");
    await expect(page.locator(".dashboard-provider-card")).toHaveCount(3);
    await expect(page.locator(".dashboard-provider-card", { hasText: "Claude" })).toContainText("Account quota");
    await expect(page.locator(".dashboard-provider-card", { hasText: "Antigravity" })).toContainText("Context-only");
    await expect(page.locator(".dashboard-daily-card")).toContainText("Weekly reset");
    await expect(page.locator(".dashboard-daily-card")).toContainText("100% observed (≥99.5%)");
    const history = page.locator(".dashboard-provider-card", { hasText: "Claude" }).locator(".dashboard-quota-history");
    await history.locator(":scope > summary").click();
    await expect(history.getByRole("img", { name: "5h quota used, 0 to 100%" })).toBeVisible();
    await expect(history.getByRole("img", { name: "Weekly quota used, 0 to 100%" })).toBeVisible();
    await expect(history).toContainText("100% (≥99.5%) observed runs · 1");
    await expect(history).toContainText("Inferred resets · 1");
    await expect(history).toContainText("5h limit · Message match");
    const short = history.locator(".dashboard-quota-series").filter({ has: page.getByRole("img", { name: "5h quota used, 0 to 100%" }) });
    await short.locator("summary").click();
    await expect(short).toContainText("Account usage 28% → 100% (+72pt)");
    await expect(short).toContainText("Gap over 30 min");
    await expect(short.getByRole("button", { name: /Desktop shell layout refactor.*fixture-model/ })).toBeVisible();
    await history.locator(":scope > summary").click();
    // Ensure no legacy "Work" terminology appears anywhere in the Dashboard.
    await expect(page.locator(".dashboard-view")).not.toContainText("Home+Work");
    await expect(page.locator(".dashboard-view")).not.toContainText("Home + Work");
    await shot(page, "01-dashboard-light-1440.png");

    // Switch to Dark theme and capture 1440px dark screenshot.
    await setTheme("dark");
    await sections.getByRole("button", { name: "Dashboard", exact: true }).click();
    await expect(page.locator(".dashboard-provider-card")).toHaveCount(3);
    await shot(page, "02-dashboard-dark-1440.png");

    // Switch back to Light and verify 960px viewport layout.
    await setTheme("light");
    await sections.getByRole("button", { name: "Dashboard", exact: true }).click();
    await setWindowSize(app, 960, 820);
    await expect(page.locator(".dashboard-hero")).toBeVisible();
    await shot(page, "03-dashboard-960.png");

    // Restore 1440px and exercise Breakdown tabs + Layer 2 drill-down.
    await setWindowSize(app, 1440, 900);
    const breakdown = page.locator(".dashboard-breakdown-card");
    const dimGroup = breakdown.getByRole("group", { name: "Breakdown dimension" });
    await expect(dimGroup.getByRole("button", { name: "Bots", exact: true })).toHaveAttribute("aria-pressed", "true");
    await breakdown.locator(".dashboard-breakdown-trigger").first().click();
    await expect(breakdown.locator(".dashboard-subthread-row").first()).toBeVisible();

    await dimGroup.getByRole("button", { name: "Projects", exact: true }).click();
    await expect(breakdown).toContainText("Nexus Core");
    await dimGroup.getByRole("button", { name: "Models", exact: true }).click();
    await expect(breakdown).toContainText("claude-sonnet-4-6");
    await expect(breakdown).toContainText("Unpriced");

    await dimGroup.getByRole("button", { name: "Threads", exact: true }).click();
    const firstThread = breakdown.locator(".dashboard-breakdown-trigger").first();
    await expect(firstThread).toBeVisible();
    await firstThread.click();
    await expect(breakdown.locator(".dashboard-turns-table")).toBeVisible();
    await breakdown.scrollIntoViewIfNeeded();
    await shot(page, "04-dashboard-breakdowns.png");

    // Verify aggregate defaults, explicit details, and Escape-to-close.
    await page.locator(".dashboard-json-btn").click();
    const drawer = page.getByRole("dialog", { name: "Telemetry JSON" });
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(".dashboard-json-pre")).toContainText('"byBackend"');
    await expect(drawer.locator(".dashboard-json-pre")).not.toContainText('"quotaHistory"');
    await expect(drawer.locator(".dashboard-json-pre")).not.toContainText("Nexus Core");
    await drawer.getByRole("checkbox", { name: "Include details with identifiers" }).check();
    await expect(drawer.locator(".dashboard-json-pre")).toContainText('"quotaHistory"');
    await expect(drawer).toContainText("Quota history includes Thread and Bot references");
    await drawer.getByRole("checkbox", { name: "Include details with identifiers" }).uncheck();
    await expect(drawer.locator(".dashboard-json-pre")).not.toContainText('"insights"');
    await shot(page, "05-dashboard-json.png");
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);

    // Filter by provider and range, then reset.
    await page.getByRole("group", { name: "Provider filter" }).getByRole("button", { name: "Claude" }).click();
    await expect(page.locator(".dashboard-provider-card")).toHaveCount(1);
    await page.getByRole("group", { name: "Time range" }).getByRole("button", { name: "Rolling 24h" }).click();
    await expect(page.locator(".dashboard-hero-figure")).toContainText("$");
    await page.getByRole("group", { name: "Provider filter" }).getByRole("button", { name: "All" }).click();
    await page.getByRole("group", { name: "Time range" }).getByRole("button", { name: "7d" }).click();

    await page.getByRole("button", { name: "Skill usage", exact: true }).click();
    await expect(page.getByRole("region", { name: "Skill usage" })).toContainText("no observed use");
    await page.getByRole("button", { name: "Refresh dashboard" }).click();
    await page.getByRole("button", { name: "Back to overview" }).click();
    await expect(page.locator(".dashboard-hero")).toBeVisible();

    // Switch to Beta host (zero recorded turns) for empty state screenshot.
    await page.locator(".sidebar").getByRole("button", { name: "Beta", exact: true }).click();
    await expect(page.locator(".dashboard-empty-card")).toContainText("No recorded turns in this window");
    await shot(page, "06-dashboard-empty.png");

    await page.locator(".sidebar").getByRole("button", { name: "Alpha", exact: true }).click();
    await history.locator(":scope > summary").click();
    await history.getByRole("button", { name: /Desktop shell layout refactor.*fixture-model/ }).click();
    await expect(page.locator(".dashboard-view")).toHaveCount(0);
    await expect(page.getByText("Desktop shell layout refactor", { exact: true }).first()).toBeVisible();
  } finally {
    if (app) await app.close();
    lines.close();
    fixture.stdin?.end();
    const finished = new Promise<void>(resolveDone => {
      if (fixture.exitCode !== null || fixture.signalCode !== null) resolveDone();
      else fixture.once("exit", () => resolveDone());
    });
    const terminate = setTimeout(() => fixture.kill("SIGTERM"), 5000);
    await finished;
    clearTimeout(terminate);
    await rm(profile, { recursive: true, force: true });
  }
});
