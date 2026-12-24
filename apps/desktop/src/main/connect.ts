import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { CloudNotificationsClient, CloudNotificationsError, validateCloudOrigin, type InboxFilter } from "@nexus/client/cloudNotifications";
import type { ConnectInbox, ConnectStatus } from "../shared/bridge";

/** Private, user-supplied settings. Nothing here ships with the app or reaches the renderer. */
type ConnectConfig = { origin: string; firebaseApiKey: string; googleClientId: string; googleClientSecret: string };
type Session = { refreshToken: string; installationId: string };
type Storage = { encrypt(text: string): Promise<Buffer>; decrypt(bytes: Buffer): Promise<string> };
export type ConnectDependencies = { directory: string; storage: Storage; openBrowser(url: string): Promise<void>; fetcher?: typeof fetch };

export function parseConnectConfig(raw: unknown): ConnectConfig | null {
  const value = raw as Partial<Record<keyof ConnectConfig, unknown>> | null;
  const text = (key: keyof ConnectConfig) => typeof value?.[key] === "string" ? (value[key] as string).trim() : "";
  const origin = validateCloudOrigin(text("origin"));
  const config = { origin: origin ?? "", firebaseApiKey: text("firebaseApiKey"), googleClientId: text("googleClientId"), googleClientSecret: text("googleClientSecret") };
  return Object.values(config).every(Boolean) ? config : null;
}

export class DesktopConnect {
  private client: CloudNotificationsClient | null = null;
  private idToken: { value: string; expiresAt: number } | null = null;
  private signingIn = false;
  private readonly fetcher: typeof fetch;
  constructor(private readonly deps: ConnectDependencies) { this.fetcher = deps.fetcher ?? fetch; }

  private get configPath() { return join(this.deps.directory, "nexus-connect.json"); }
  private get sessionPath() { return join(this.deps.directory, "nexus-connect-session"); }
  private async config() {
    try { return parseConnectConfig(JSON.parse(await readFile(this.configPath, "utf8"))); } catch { return null; }
  }
  private async session(): Promise<Session | null> {
    try {
      const value = JSON.parse(await this.deps.storage.decrypt(await readFile(this.sessionPath))) as Session;
      return typeof value.refreshToken === "string" && typeof value.installationId === "string" ? value : null;
    } catch { return null; }
  }
  private async save(session: Session) {
    await writeFile(this.sessionPath, await this.deps.storage.encrypt(JSON.stringify(session)), { mode: 0o600 });
  }
  private reset() { this.client?.dispose(); this.client = null; this.idToken = null; }

  private async post(url: string, body: URLSearchParams | object): Promise<Record<string, unknown>> {
    const form = body instanceof URLSearchParams;
    const response = await this.fetcher(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
      headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" },
      body: form ? body : JSON.stringify(body) });
    if (!response.ok) throw new CloudNotificationsError(response.status === 400 || response.status === 401 ? 401 : 503, response.status === 400 || response.status === 401 ? "invalid_auth" : "cloud_unavailable");
    return await response.json() as Record<string, unknown>;
  }

  private async token(config: ConnectConfig, force: boolean): Promise<string> {
    if (!force && this.idToken && this.idToken.expiresAt > Date.now() + 60000) return this.idToken.value;
    const session = await this.session();
    if (!session) throw new CloudNotificationsError(401, "invalid_auth");
    const result = await this.post("https://securetoken.googleapis.com/v1/token?key=" + encodeURIComponent(config.firebaseApiKey),
      new URLSearchParams({ grant_type: "refresh_token", refresh_token: session.refreshToken }));
    this.idToken = { value: String(result.id_token), expiresAt: Date.now() + Number(result.expires_in ?? 3600) * 1000 };
    if (typeof result.refresh_token === "string" && result.refresh_token !== session.refreshToken) await this.save({ ...session, refreshToken: result.refresh_token });
    return this.idToken.value;
  }

  async status(): Promise<ConnectStatus> {
    const config = await this.config();
    return { configured: !!config, signedIn: !!config && !!await this.session(), configPath: this.configPath };
  }

  /** Google's installed-app flow: system browser, loopback redirect and PKCE. */
  async signIn(timeoutMs = 180000): Promise<ConnectStatus> {
    const config = await this.config();
    if (!config) throw new CloudNotificationsError(400, "not_configured");
    if (this.signingIn) throw new CloudNotificationsError(409, "sign_in_running");
    this.signingIn = true;
    const state = randomBytes(24).toString("base64url"), verifier = randomBytes(48).toString("base64url");
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
      const redirect = "http://127.0.0.1:" + (server.address() as { port: number }).port;
      const code = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new CloudNotificationsError(400, "sign_in_cancelled")), timeoutMs);
        server.on("request", (request, response) => {
          const url = new URL(request.url ?? "/", redirect);
          // Only the callback carrying our state counts; anything else is ignored.
          if (url.searchParams.get("state") !== state) { response.writeHead(404).end(); return; }
          const value = url.searchParams.get("code");
          response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" })
            .end(value ? "Signed in. Return to Nexus Desktop." : "Sign-in was cancelled. Return to Nexus Desktop.");
          clearTimeout(timer);
          if (value) resolve(value); else reject(new CloudNotificationsError(400, "sign_in_cancelled"));
        });
      });
      code.catch(() => {});
      await this.deps.openBrowser("https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
        client_id: config.googleClientId, redirect_uri: redirect, response_type: "code", scope: "openid email", state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", prompt: "select_account" }));
      const google = await this.post("https://oauth2.googleapis.com/token", new URLSearchParams({
        code: await code, client_id: config.googleClientId, client_secret: config.googleClientSecret,
        code_verifier: verifier, redirect_uri: redirect, grant_type: "authorization_code" }));
      const firebase = await this.post("https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=" + encodeURIComponent(config.firebaseApiKey), {
        postBody: new URLSearchParams({ id_token: String(google.id_token), providerId: "google.com" }).toString(),
        requestUri: "http://localhost", returnSecureToken: true });
      if (typeof firebase.refreshToken !== "string") throw new CloudNotificationsError(401, "invalid_auth");
      this.reset();
      await this.save({ refreshToken: firebase.refreshToken, installationId: (await this.session())?.installationId ?? randomUUID() });
      return this.status();
    } finally {
      this.signingIn = false;
      server.closeAllConnections();
      server.close();
    }
  }

  async signOut(): Promise<ConnectStatus> {
    this.reset();
    await rm(this.sessionPath, { force: true });
    return this.status();
  }

  private async cloud(): Promise<CloudNotificationsClient> {
    const config = await this.config(), session = await this.session();
    if (!config || !session) throw new CloudNotificationsError(401, "invalid_auth");
    this.client ??= new CloudNotificationsClient(config.origin, force => this.token(config, force), session.installationId, this.fetcher);
    return this.client;
  }
  async inbox(filter: InboxFilter, before: number | null): Promise<ConnectInbox> {
    return (await this.cloud()).getInbox(filter, before);
  }
  async markRead(id: number) { return (await this.cloud()).markRead(id); }
  async markAllRead(throughId: number) { return (await this.cloud()).markAllRead(throughId); }
}

const messages: Record<string, string> = {
  not_configured: "Nexus Connect is not configured on this Mac.",
  invalid_auth: "Sign in again to read notifications.",
  plus_required: "The notification inbox requires Nexus Plus on this account.",
  account_not_found: "No Nexus Connect account exists for this sign-in. Create it in the mobile app first.",
  sign_in_cancelled: "Sign-in was not completed.",
  sign_in_running: "A sign-in is already waiting in your browser."
};
export const connectMessage = (error: unknown) =>
  (error instanceof CloudNotificationsError && messages[error.code]) || "Nexus Connect is unavailable. Try again.";
