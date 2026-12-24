import { useState } from "react";
import {
  BACKEND_LABELS,
  type BackendKind,
  type McpConnectionView,
  type McpNativePreset,
  type McpOAuthStatusView,
  type McpPresetInput,
  type NativeMcpBackendStatus,
} from "@nexus/client/types";
import { Modal } from "./Modal";
import { unwrap, type HostStatus } from "../shared/bridge";

const LOGIN_BACKENDS = new Set<BackendKind>(["codex", "claude", "opencode"]);

function parseScopes(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function NativeMcpAddDialog({
  presets,
  backends,
  revision,
  busy,
  close,
  add,
}: {
  presets: readonly McpNativePreset[];
  backends: BackendKind[];
  revision: string;
  busy: boolean;
  close: () => void;
  add: (input: McpPresetInput) => void;
}) {
  const [preset, setPreset] = useState(presets[0]?.id ?? "");
  const selectedPreset = presets.find((p) => p.id === preset);
  const [label, setLabel] = useState(selectedPreset?.label ?? "");
  const [selected, setSelected] = useState<BackendKind[]>(backends);
  const [showAdvanced, setShowAdvanced] = useState(Boolean(selectedPreset?.requiresClientConfig));
  const [clientId, setClientId] = useState("");
  const [clientSecretEnv, setClientSecretEnv] = useState("");
  const [scopesText, setScopesText] = useState(selectedPreset?.defaultScopes?.join(" ") ?? "");

  const needsClient = Boolean(selectedPreset?.requiresClientConfig);
  const valid = Boolean(
    selectedPreset &&
      label.trim() &&
      selected.length &&
      (!needsClient || clientId.trim().length > 0),
  );

  return (
    <Modal title="Add shared connection" close={close}>
      <p className="meta">
        Sign in once through the Host-local OAuth gateway and share it across all selected backends, including Antigravity. Tokens stay in the Host Keychain.
      </p>
      <label className="field">
        Service
        <select
          value={preset}
          onChange={(e) => {
            const next = e.target.value;
            setPreset(next);
            const item = presets.find((p) => p.id === next);
            if (item) {
              setLabel(item.label);
              setScopesText(item.defaultScopes?.join(" ") ?? "");
              if (item.requiresClientConfig) setShowAdvanced(true);
            }
          }}
        >
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        Label
        <input value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} />
      </label>
      <fieldset className="field">
        <legend>Backends</legend>
        {backends.map((b) => (
          <label key={b} className="check-row">
            <input
              type="checkbox"
              checked={selected.includes(b)}
              onChange={(e) =>
                setSelected((prev) =>
                  e.target.checked ? [...prev, b] : prev.filter((item) => item !== b),
                )
              }
            />
            <span>{BACKEND_LABELS[b].full}</span>
          </label>
        ))}
      </fieldset>
      {!needsClient && (
        <button type="button" className="secondary" onClick={() => setShowAdvanced((v) => !v)}>
          {showAdvanced ? "Hide OAuth client settings" : "Advanced OAuth client (optional)"}
        </button>
      )}
      {(showAdvanced || needsClient) && (
        <>
          <label className="field">
            OAuth Client ID{needsClient ? " (required)" : ""}
            <input value={clientId} onChange={(e) => setClientId(e.target.value)} />
          </label>
          <label className="field">
            Client Secret env var name (optional)
            <input value={clientSecretEnv} onChange={(e) => setClientSecretEnv(e.target.value)} />
          </label>
          <label className="field">
            Scopes (space-separated, optional)
            <input value={scopesText} onChange={(e) => setScopesText(e.target.value)} />
          </label>
        </>
      )}
      <div className="modal-actions">
        <button className="secondary" onClick={close}>
          Cancel
        </button>
        <button
          disabled={busy || !valid}
          onClick={() => {
            const scopes = parseScopes(scopesText);
            add({
              preset,
              label: label.trim(),
              backends: selected,
              expectedRevision: revision,
              confirm: true,
              mode: "oauth",
              ...(clientId.trim() ? { clientId: clientId.trim() } : {}),
              ...(clientSecretEnv.trim() ? { clientSecretEnv: clientSecretEnv.trim() } : {}),
              ...(scopes.length ? { scopes } : {}),
            });
          }}
        >
          Add service
        </button>
      </div>
    </Modal>
  );
}

export function McpGatewayOAuthPanel({
  host,
  connection,
  oauthStatus,
  disabled,
  onDone,
}: {
  host: HostStatus;
  connection: McpConnectionView;
  oauthStatus?: McpOAuthStatusView;
  disabled: boolean;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [note, setNote] = useState<string | null>(null);

  const signedIn = oauthStatus?.state === "signed_in";

  const start = async () => {
    setBusy(true);
    setNote(null);
    setCallbackUrl("");
    try {
      const started = unwrap(await window.nexus.call(host.serverId, "startMcpOAuth", connection.id));
      setAuthUrl(started.authorizationUrl);
    } catch (error) {
      setNote(error instanceof Error ? error.message : "Could not start sign-in.");
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setAuthUrl(null);
    setCallbackUrl("");
    try {
      await window.nexus.call(host.serverId, "cancelMcpOAuth", connection.id);
    } catch {
      // Best-effort cleanup.
    }
  };

  const finish = async () => {
    const pasted = callbackUrl.trim();
    if (!pasted) return;
    setBusy(true);
    setNote(null);
    try {
      unwrap(await window.nexus.call(host.serverId, "completeMcpOAuth", connection.id, pasted));
      setAuthUrl(null);
      setCallbackUrl("");
      setNote("Signed in. All bound backends can now use this connection.");
      onDone();
    } catch {
      setNote("Invalid or expired redirect URL. Paste the full address from your browser.");
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    if (!window.confirm(`Remove the stored OAuth token for "${connection.label}" from the Host Keychain?`)) return;
    setBusy(true);
    setNote(null);
    try {
      unwrap(await window.nexus.call(host.serverId, "signOutMcpOAuth", connection.id));
      setNote("Signed out.");
      onDone();
    } catch {
      setNote("Could not sign out.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <small className="meta">Status: {oauthStatus?.state ?? "unknown"}</small>
      <button
        className={signedIn ? "secondary" : "primary"}
        disabled={disabled || busy || !connection.enabled}
        onClick={() => void start()}
      >
        {busy ? "Working…" : signedIn ? "Reconnect (all backends)" : "Sign in (all backends)"}
      </button>
      {signedIn && (
        <button className="secondary" disabled={disabled || busy} onClick={() => void signOut()}>
          Sign out
        </button>
      )}
      {note && <small className="meta">{note}</small>}
      {authUrl && (
        <Modal title={`Sign in to ${connection.label}`} close={() => void cancel()} busy={busy}>
          <p className="meta">
            Approve access in your browser. It then opens a 127.0.0.1 page that may not load (expected): copy that page's full address and paste it below.
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <a href={authUrl} target="_blank" rel="noreferrer" className="secondary">
              Open sign-in page
            </a>
            <button
              type="button"
              className="secondary"
              onClick={() => void navigator.clipboard?.writeText(authUrl)}
            >
              Copy link
            </button>
          </div>
          <label className="field">
            Redirect URL from browser address bar
            <input
              value={callbackUrl}
              onChange={(e) => setCallbackUrl(e.target.value)}
              placeholder="http://127.0.0.1:.../callback?code=..."
              disabled={busy}
            />
          </label>
          <div className="modal-actions">
            <button className="secondary" disabled={busy} onClick={() => void cancel()}>
              Cancel
            </button>
            <button className="primary" disabled={busy || !callbackUrl.trim()} onClick={() => void finish()}>
              Finish sign-in
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

export function NativeMcpLoginButton({
  host,
  connection,
  revision,
  disabled,
  status,
  onDone,
}: {
  host: HostStatus;
  connection: McpConnectionView;
  revision: string;
  disabled: boolean;
  status?: NativeMcpBackendStatus[];
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  if (connection.auth !== "native") return null;

  const backend = (Object.keys(connection.bindings) as BackendKind[])[0];
  if (!backend) return null;
  if (!LOGIN_BACKENDS.has(backend)) {
    return <p className="meta">Native MCP login is not supported by {BACKEND_LABELS[backend].full} yet.</p>;
  }
  const serverStatus = status
    ?.find((entry) => entry.backend === backend)
    ?.servers.find((s) => s.id === connection.id)?.status;

  const runLogin = async () => {
    setBusy(true);
    setNote("Waiting for browser authorization on Host…");
    try {
      const started = unwrap(
        await window.nexus.call(host.serverId, "startNativeMcpLogin", connection.id, backend, revision, "host_browser"),
      );
      let current = started;
      for (let i = 0; i < 120 && current.state === "running"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        current = unwrap(await window.nexus.call(host.serverId, "getNativeMcpLogin", started.id));
      }
      setNote(
        current.state === "completed"
          ? "Native authorization completed on Host."
          : current.error === "native_login_active"
            ? "Authorization is already running on Host."
            : "Authorization did not complete on Host.",
      );
      onDone();
    } catch {
      setNote("Could not start native login on Host.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {serverStatus && (
        <small className="meta">
          Status ({BACKEND_LABELS[backend].short}): {serverStatus}
        </small>
      )}
      <button
        className="secondary"
        disabled={disabled || busy || !connection.enabled}
        onClick={() => void runLogin()}
      >
        {busy
          ? `Waiting for ${BACKEND_LABELS[backend].short} on Host…`
          : serverStatus === "connected"
            ? `Reconnect ${BACKEND_LABELS[backend].short} on Host`
            : `Sign in ${BACKEND_LABELS[backend].short} on Host`}
      </button>
      {note && <small className="meta">{note}</small>}
    </div>
  );
}

export function NativeMcpRemoveControl({
  connection,
  disabled,
  remove,
}: {
  connection: McpConnectionView;
  disabled: boolean;
  remove: () => void;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <button
        className="secondary"
        disabled={disabled || connection.enabled}
        onClick={() => {
          if (window.confirm(`Remove "${connection.label}" from Nexus-managed MCP? Any stored gateway token is removed.`)) {
            remove();
          }
        }}
      >
        Remove connection
      </button>
      {connection.enabled && <small className="meta">Disable the connection before removal.</small>}
    </div>
  );
}
