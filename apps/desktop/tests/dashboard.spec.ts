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

test("Dashboard renders both themes, all subscriptions, breakdown slices and private exports", async () => {
  test.setTimeout(180000);
  const profile = await mkdtemp(join(tmpdir(), "nexus-desktop-dashboard-"));
  const root = resolve("../..");
  const shotsDir = process.env.NEXUS_DASHBOARD_SHOTS ? resolve(process.env.NEXUS_DASHBOARD_SHOTS) : null;
  if (shotsDir) await mkdir(shotsDir, { recursive: true });
  const shot = async (page: Page, filename: string) => {
    if (shotsDir) await page.screenshot({ path: join(shotsDir, filename), animations: "disabled" });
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
      await page.locator(".titlebar").getByRole("button", { name: "Settings", exact: true }).click();
      await page.locator(".sidebar").getByRole("button", { name: "Appearance", exact: true }).click();
      await page.locator(".settings-card", { hasText: "Appearance & tabs" }).locator("select").first().selectOption(mode);
    };
    const sections = page.getByRole("navigation", { name: "Sections" });
    await setTheme("light");

    // Navigate to Dashboard via section rail.
    await sections.getByRole("button", { name: "Dashboard", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Dashboard", level: 1 })).toBeVisible();

    const dashboard = page.locator(".dashboard-view");
    const checkLayout = async () => {
      await expect(dashboard.locator(".dv-hero")).toContainText(/\$|Tokens/);
      expect(await dashboard.evaluate(el => [el, ...el.querySelectorAll(".dv-body, .dv-box, .dv-grid, .dv-model, .dv-sub, .dv-thread")]
        .every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    };
    await checkLayout();
    await expect(dashboard).not.toContainText(/context-only|(?<!un)priced|no tokens/i);
    await expect(dashboard.locator(".dv-sub", { hasText: "Gemini" })).toContainText("84.9%");
    await expect(dashboard.locator(".dv-sub", { hasText: "Claude/GPT" })).toBeVisible();
    await expect(dashboard.locator(".dv-legend > span")).toHaveCount(4);
    await expect(dashboard.getByRole("group", { name: "Breakdown dimension" })).toBeVisible();
    await expect(dashboard).not.toContainText("% left");
    const units = dashboard.getByRole("group", { name: "Unit" });
    const chart = dashboard.locator(".dv-trend");
    const bars = chart.locator("li");
    await expect(dashboard.getByRole("heading", { name: "API equivalent (estimate)" })).toBeVisible();
    await expect(chart.getByRole("list", { name: "Daily API equivalent" })).toBeVisible();
    for (const [range, days] of [["24h", [2]], ["30d", [31]], ["7d", [8]]] as const) {
      await dashboard.getByRole("button", { name: range, exact: true }).click();
      await expect(bars).toHaveCount(days[0]);
      await shot(page, `trend-${range}.png`);
    }
    await shot(page, "home-light.png");
    await units.getByRole("button", { name: "Tokens" }).click();
    await expect(chart.getByRole("list", { name: "Daily tokens" })).toBeVisible();
    await expect(dashboard.locator(".dv-kinds dt")).toHaveText(["Cached input", "Uncached input", "Cache write", "Output"]);
    // Missing data shows as marks on the chart, never as explanatory wording.
    await expect(dashboard.locator(".dv-usage")).not.toContainText(/without|unknown|missing|not measured|partial/i);
    await expect(chart.locator("li[data-state=partial] em").first()).toHaveText("*");
    await expect(dashboard.locator(".dv-usage .dv-legend")).toHaveCount(0);
    await bars.last().focus();
    await shot(page, "home-tokens-light.png");
    await dashboard.getByRole("button", { name: "30d", exact: true }).click();
    await expect(bars).toHaveCount(31);
    await expect(units.getByRole("button", { name: "Tokens" })).toHaveAttribute("aria-pressed", "true");
    await checkLayout();
    // A day whose only turn has context telemetry is unknown, not zero.
    await expect(chart.locator("li[data-state=unmeasured]")).toHaveCount(1);
    await expect(chart.locator("li[data-state=unmeasured] em")).toHaveText("—");
    await expect(chart.locator("li[data-state=unmeasured]")).toHaveAttribute("aria-label", /not measured/);
    await expect(chart.locator("li[data-state=unmeasured]")).not.toHaveAttribute("title", /not measured|missing/);
    await shot(page, "home-tokens-30d-light.png");
    await dashboard.getByRole("button", { name: "7d", exact: true }).click();
    await units.getByRole("button", { name: "API equivalent" }).click();
    await setTheme("dark");
    await sections.getByRole("button", { name: "Dashboard", exact: true }).click();
    await setWindowSize(app, 960, 820);
    await checkLayout();
    await shot(page, "home-dark.png");
    await units.getByRole("button", { name: "Tokens" }).click();
    await checkLayout();
    await shot(page, "home-tokens-dark-narrow.png");
    await units.getByRole("button", { name: "API equivalent" }).click();
    const back = dashboard.getByRole("button", { name: "Back to overview" });
    const measuredHeight = await dashboard.locator(".dv-sub .dv-track").first().evaluate(node => node.clientHeight);
    await dashboard.locator(".dv-sub").first().click();
    await expect(dashboard.getByRole("heading", { name: "Weekly cycles" }).last()).toBeVisible();
    await expect(dashboard.locator(".dv-heat rect")).toHaveCount(42);
    await shot(page, "subscription.png");
    await back.click();
    for (const [name, rowClass] of [["Bots", ".dv-bot"], ["Threads", ".dv-thread"], ["Models", "button.dv-model"]] as const) {
      await dashboard.getByRole("button", { name, exact: true }).click();
      await dashboard.locator(rowClass).first().click();
      await expect(dashboard.locator(".dv-head").first()).toBeVisible();
      if (name === "Bots") {
        await dashboard.getByRole("group", { name: "Quota pool" }).locator("button").nth(1).click();
        await expect(dashboard.locator(".dv-head")).toHaveCount(1);
        const shareHeight = await dashboard.locator(".dv-grid .dv-track").first().evaluate(node => node.clientHeight);
        expect(shareHeight).toBeGreaterThan(0);
        expect(shareHeight).toBeLessThan(measuredHeight);
        await expect(dashboard.locator(".dv-head")).toContainText(/Share.*\$.*Tokens/);
        await expect(dashboard.locator(".dv-body > p.meta")).toHaveCount(0);
        await shot(page, "bot.png");
      }
      await back.click();
    }
    const more = dashboard.getByRole("button", { name: "More options" });
    await more.click();
    await dashboard.getByText("JSON export").click();
    await expect(dashboard.locator("pre")).not.toContainText("breakdown");
    await dashboard.getByRole("checkbox", { name: "Include details with identifiers" }).check();
    await expect(dashboard.locator("pre")).toContainText("breakdown");
    await page.keyboard.press("Escape");
    await more.click();
    await dashboard.getByText("Skill usage").click();
    await expect(dashboard).toContainText("no observed use");
    await back.click();
    await page.locator(".sidebar").getByRole("button", { name: "Beta", exact: true }).click();
    await expect(dashboard).toContainText("No activity in this range");
    await shot(page, "host-beta-empty.png");
    await page.locator(".sidebar").getByRole("button", { name: "Alpha", exact: true }).click();
    await expect(dashboard.locator(".dv-trend li")).toHaveCount(8);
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
