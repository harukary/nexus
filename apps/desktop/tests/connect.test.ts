import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopConnect, parseConnectConfig } from "../src/main/connect";

const settings = { origin: "https://connect.example.test", firebaseApiKey: "key", googleClientId: "client", googleClientSecret: "secret" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function fixture(configured = true) {
  const directory = await mkdtemp(join(tmpdir(), "nexus-connect-test-"));
  directories.push(directory);
  if (configured) await writeFile(join(directory, "nexus-connect.json"), JSON.stringify(settings));
  const requests: string[] = [];
  const connect = new DesktopConnect({
    directory,
    storage: { encrypt: async text => Buffer.from(text).reverse(), decrypt: async bytes => Buffer.from(bytes).reverse().toString() },
    // Stands in for the browser: completes the loopback redirect with a wrong state first.
    openBrowser: async value => {
      const url = new URL(value), redirect = url.searchParams.get("redirect_uri")!;
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect((await fetch(redirect + "/?code=forged&state=other")).status).toBe(404);
      await fetch(redirect + "/?code=granted&state=" + url.searchParams.get("state"));
    },
    fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push(url.split("?")[0]!);
      if (url.startsWith("https://oauth2.googleapis.com/")) {
        expect((init!.body as URLSearchParams).get("code")).toBe("granted");
        return json({ id_token: "google-id" });
      }
      if (url.startsWith("https://identitytoolkit.googleapis.com/")) return json({ refreshToken: "refresh-1" });
      if (url.startsWith("https://securetoken.googleapis.com/")) return json({ id_token: "a.b.c", refresh_token: "refresh-2", expires_in: "3600" });
      if (url.startsWith(settings.origin + "/v1/notifications?")) return json({ items: [], nextBefore: null, unreadCount: 0 });
      return json({ error: "not_found" }, 404);
    }) as typeof fetch
  });
  return { connect, directory, requests };
}

describe("DesktopConnect", () => {
  it("requires every setting", () => {
    expect(parseConnectConfig(settings)).toEqual(settings);
    expect(parseConnectConfig({ ...settings, googleClientSecret: "" })).toBeNull();
    expect(parseConnectConfig({ ...settings, origin: "http://connect.example.test" })).toBeNull();
  });
  it("reports an unconfigured Mac without contacting anything", async () => {
    const { connect, requests } = await fixture(false);
    expect(await connect.status()).toMatchObject({ configured: false, signedIn: false });
    expect(requests).toEqual([]);
  });
  it("signs in through the loopback redirect, stores only the encrypted token and reads the inbox", async () => {
    const { connect, directory, requests } = await fixture();
    expect(await connect.signIn(5000)).toMatchObject({ signedIn: true });
    expect(await readFile(join(directory, "nexus-connect-session"), "utf8")).not.toContain("refresh-1");
    expect(await connect.inbox("all", null)).toEqual({ items: [], nextBefore: null, unreadCount: 0 });
    expect(requests.at(-1)).toBe(settings.origin + "/v1/notifications");
    expect(await connect.signOut()).toMatchObject({ signedIn: false });
    await expect(connect.inbox("all", null)).rejects.toThrow();
  });
});
