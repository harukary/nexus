import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeftRight, RefreshCw, ShieldAlert, ShieldCheck, Undo2 } from "lucide-react";
import {
  botAgo,
  botMessagingExpiresIn,
  botMessagingReplaceRoutes,
  classifyBotMessagingError,
  diffBotMessagingDocuments,
  isBotMessageChangeRevertible,
  type BotMessageProposal,
  type BotMessageRoute,
  type BotMessageRouteChange,
  type BotMessagingDiffConflict,
  type BotMessagingDocumentDiff,
  type BotMessagingSettings,
  type BotSummary
} from "@nexus/client/bots";
import { unwrap, type HostStatus } from "../shared/bridge";
import { hostKey } from "./Navigation";

const messagingKey = (host: HostStatus) => [...hostKey(host), "bots", "messaging"] as const;

function botLabel(bots: readonly BotSummary[], id: string): string {
  const bot = bots.find(item => item.id === id);
  return bot ? bot.name || `@${bot.slug}` : id;
}

function routeDetailSummary(route: Pick<BotMessageRoute, "enabled" | "kinds" | "allowReply" | "disabledBy">): string {
  if (!route.enabled) {
    return route.disabledBy === "operator" ? "Stopped (operator)" : "Stopped";
  }
  return `${route.kinds.join(", ")}${route.allowReply ? " · reply allowed" : " · no reply"}`;
}

function conflictMessage(conflict: BotMessagingDiffConflict, bots: readonly BotSummary[]): string {
  switch (conflict.kind) {
    case "global_disabled":
      return "Global messaging is stopped by operator protection.";
    case "operator_disabled":
      return `${botLabel(bots, conflict.from)} → ${botLabel(bots, conflict.to)} is stopped by operator protection.`;
    case "reply_locked":
      return `${botLabel(bots, conflict.from)} → ${botLabel(bots, conflict.to)} has replies locked off by operator.`;
  }
}

function diffSummaryLine(diff: BotMessagingDocumentDiff): string {
  const parts: string[] = [];
  if (diff.enabledChanged) parts.push(diff.afterEnabled ? "Messaging resumed" : "Messaging paused");
  if (diff.added.length) parts.push(`+${diff.added.length} added`);
  if (diff.changed.length) parts.push(`~${diff.changed.length} changed`);
  if (diff.removed.length) parts.push(`-${diff.removed.length} removed`);
  return parts.length ? parts.join(" · ") : "No route changes";
}

function actorLabel(actorType: BotMessageRouteChange["actorType"], actorBotId: string | null, bots: readonly BotSummary[]): string {
  if (actorType === "operator") return "Operator";
  if (actorType === "delete") return actorBotId ? `Bot deleted · ${botLabel(bots, actorBotId)}` : "Bot deleted";
  return actorBotId ? `Bot · ${botLabel(bots, actorBotId)}` : "Bot";
}

/** Optional badge count for pending proposals when this device has operator access. */
export function useBotMessagingProposalCount(host: HostStatus | undefined): number {
  const query = useQuery({
    queryKey: host ? [...messagingKey(host), "changes"] : ["bots", "messaging", "none"],
    enabled: Boolean(host && host.state === "connected"),
    retry: false,
    refetchInterval: q => (q.state.error ? false : 30_000),
    queryFn: () => window.nexus.call(host!.serverId, "listBotMessagingChanges").then(unwrap)
  });
  return query.data?.proposals.length ?? 0;
}

function ProposalCard({
  proposal,
  settings,
  bots,
  busy,
  onApprove
}: {
  proposal: BotMessageProposal;
  settings: BotMessagingSettings;
  bots: readonly BotSummary[];
  busy: boolean;
  onApprove: (proposal: BotMessageProposal) => void;
}) {
  const now = Date.now();
  const expired = proposal.expiresAt <= now;
  const stale = proposal.expectedRevision !== settings.revision;
  const diff = diffBotMessagingDocuments(settings, proposal.after);
  const blocked = busy || expired || stale || diff.conflicts.length > 0;
  return (
    <article className="ui-card bots-card bot-msg-proposal">
      <header>
        <strong>Proposal from {botLabel(bots, proposal.botId)}</strong>
        <span className="meta">
          Base rev {proposal.expectedRevision} · {botMessagingExpiresIn(proposal.expiresAt, false, now)}
        </span>
      </header>
      <div className="bot-msg-diff">
        {diff.enabledChanged && (
          <div className="bot-msg-diff-line is-changed">
            ~ Global messaging: {diff.beforeEnabled ? "Enabled" : "Paused"} → {diff.afterEnabled ? "Enabled" : "Paused"}
          </div>
        )}
        {diff.added.map(route => (
          <div className="bot-msg-diff-line is-added" key={`add:${route.from}:${route.to}`}>
            + {botLabel(bots, route.from)} → {botLabel(bots, route.to)} ({routeDetailSummary(route)})
          </div>
        ))}
        {diff.changed.map(({ before, after }) => (
          <div className="bot-msg-diff-line is-changed" key={`chg:${after.from}:${after.to}`}>
            ~ {botLabel(bots, after.from)} → {botLabel(bots, after.to)}: {routeDetailSummary(before)} → {routeDetailSummary(after)}
          </div>
        ))}
        {diff.removed.map(route => (
          <div className="bot-msg-diff-line is-removed" key={`rem:${route.from}:${route.to}`}>
            - {botLabel(bots, route.from)} → {botLabel(bots, route.to)}
          </div>
        ))}
        {diff.conflicts.map((conflict, index) => (
          <div className="bot-msg-diff-line is-conflict" key={index} role="alert">
            <ShieldAlert size={13} aria-hidden="true" /> {conflictMessage(conflict, bots)}
          </div>
        ))}
        {!diff.enabledChanged && !diff.added.length && !diff.changed.length && !diff.removed.length && (
          <p className="meta">No effective changes in this proposal.</p>
        )}
      </div>
      <div className="bots-card-actions">
        <span className="meta">
          {stale
            ? "Revision changed on host. Reload to review."
            : expired
              ? "Proposal expired."
              : "Host applies this diff directly when approved."}
        </span>
        <button className="primary" disabled={blocked} onClick={() => onApprove(proposal)}>
          Approve
        </button>
      </div>
    </article>
  );
}

export function BotMessagingPanel({ host, bots }: { host: HostStatus; bots: BotSummary[] }) {
  const qc = useQueryClient();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ kind: ReturnType<typeof classifyBotMessagingError>; text: string } | null>(null);

  const routesQuery = useQuery({
    queryKey: [...messagingKey(host), "routes"],
    enabled: host.state === "connected",
    retry: false,
    refetchInterval: q => (q.state.error ? false : 15_000),
    queryFn: () => window.nexus.call(host.serverId, "getBotMessagingRoutes").then(unwrap)
  });

  const changesQuery = useQuery({
    queryKey: [...messagingKey(host), "changes"],
    enabled: host.state === "connected" && !routesQuery.isError,
    retry: false,
    refetchInterval: q => (q.state.error ? false : 15_000),
    queryFn: () => window.nexus.call(host.serverId, "listBotMessagingChanges").then(unwrap)
  });

  const reload = async () => {
    setError(null);
    await Promise.all([routesQuery.refetch(), changesQuery.refetch()]);
  };

  const runMutation = async (operation: () => Promise<unknown>) => {
    if (lock.current || host.state !== "connected") return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (err) {
      const kind = classifyBotMessagingError(err);
      const text =
        kind === "conflict"
          ? "Settings changed elsewhere (revision conflict). Reload and review before trying again."
          : kind === "protected"
            ? "This direction is protected by an operator restriction."
            : kind === "request_conflict"
              ? "Request ID conflicted with a different operation. Reload and try again."
              : kind === "operator_required"
                ? "Operator access is not enabled for this device."
                : kind === "unsupported"
                  ? "This host does not support Bot messaging routes."
                  : err instanceof Error
                    ? err.message
                    : String(err);
      setError({ kind, text });
    } finally {
      await qc.invalidateQueries({ queryKey: messagingKey(host) });
      void qc.invalidateQueries({ queryKey: [...hostKey(host), "bots"] });
      lock.current = false;
      setBusy(false);
    }
  };

  if (routesQuery.isLoading && !routesQuery.data) {
    return <p className="meta">Loading messaging routes…</p>;
  }

  if (routesQuery.isError && !routesQuery.data) {
    const access = classifyBotMessagingError(routesQuery.error);
    if (access === "unsupported") {
      return (
        <section className="ui-card bots-card" aria-label="Bot messaging unavailable">
          <header>
            <strong>Messaging routes unavailable on this host</strong>
          </header>
          <p className="meta">
            This host does not support Bot-to-Bot messaging routes yet. Update the host to manage routes and review proposals. Other Bot features continue to work normally.
          </p>
          <div className="inline-actions">
            <button className="secondary" onClick={() => void reload()}>Retry</button>
          </div>
        </section>
      );
    }
    if (access === "operator_required") {
      return (
        <section className="ui-card bots-card" aria-label="Operator access required">
          <header>
            <strong>Operator access required</strong>
          </header>
          <p className="meta">
            This device is not pinned as a messaging operator on this host. Add its device ID to{" "}
            <code>NEXUS_BOT_MESSAGING_OPERATOR_DEVICE_IDS</code> on the host and restart the host to manage routes or approve proposals.
          </p>
          <p className="meta">
            Device ID: <code>{host.deviceId}</code>
          </p>
          <div className="inline-actions">
            <button className="secondary" onClick={() => void reload()}>Retry</button>
          </div>
        </section>
      );
    }
    return (
      <section className="ui-card bots-card">
        <p className="error">Could not load messaging routes.</p>
        <div className="inline-actions">
          <button className="secondary" onClick={() => void reload()}>Retry</button>
        </div>
      </section>
    );
  }

  const settings = routesQuery.data!;
  const proposals = changesQuery.data?.proposals ?? [];
  const changes = changesQuery.data?.changes ?? [];
  const disabled = busy || host.state !== "connected";

  const toggleGlobal = () =>
    void runMutation(async () => {
      unwrap(
        await window.nexus.call(host.serverId, "updateBotMessagingRoutes", {
          action: "replace",
          requestId: crypto.randomUUID(),
          expectedRevision: settings.revision,
          enabled: !settings.enabled,
          defaultAction: "deny",
          routes: botMessagingReplaceRoutes(settings.routes)
        })
      );
    });

  const toggleRoute = (route: BotMessageRoute) =>
    void runMutation(async () => {
      if (route.enabled) {
        unwrap(
          await window.nexus.call(host.serverId, "updateBotMessagingRoutes", {
            action: "deny",
            requestId: crypto.randomUUID(),
            expectedRevision: settings.revision,
            from: route.from,
            to: route.to
          })
        );
      } else {
        unwrap(
          await window.nexus.call(host.serverId, "updateBotMessagingRoutes", {
            action: "allow",
            requestId: crypto.randomUUID(),
            expectedRevision: settings.revision,
            from: route.from,
            to: route.to,
            kinds: route.kinds,
            allowReply: route.allowReply
          })
        );
      }
    });

  const approveProposal = (proposal: BotMessageProposal) =>
    void runMutation(async () => {
      unwrap(
        await window.nexus.call(host.serverId, "approveBotMessageProposal", proposal.proposalId, {
          expectedRevision: settings.revision,
          requestId: crypto.randomUUID()
        })
      );
    });

  const revertChange = (change: BotMessageRouteChange) =>
    void runMutation(async () => {
      unwrap(
        await window.nexus.call(host.serverId, "revertBotMessageChange", change.changeId, {
          expectedRevision: settings.revision,
          requestId: crypto.randomUUID()
        })
      );
    });

  return (
    <div className="bot-msg-panel">
      <section className="ui-card bots-card" aria-label="Messaging status">
        <header>
          <div className="bot-msg-status-title">
            <ArrowLeftRight size={15} aria-hidden="true" />
            <strong>{settings.enabled ? "Messaging enabled" : "Messaging paused"}</strong>
            {!settings.enabled && settings.disabledBy === "operator" && (
              <span className="bot-msg-badge is-protected">
                <ShieldCheck size={12} aria-hidden="true" /> Protected · operator
              </span>
            )}
            {!settings.enabled && settings.disabledBy === "bot" && (
              <span className="bot-msg-badge">Paused · bot</span>
            )}
          </div>
          <div className="inline-actions">
            <button className="secondary" disabled={disabled} onClick={() => void reload()}>
              <RefreshCw size={13} aria-hidden="true" /> Reload
            </button>
            <button className={settings.enabled ? "danger-button" : "primary"} disabled={disabled} onClick={toggleGlobal}>
              {settings.enabled ? "Pause all" : "Resume all"}
            </button>
          </div>
        </header>
        <p className="meta">
          Revision {settings.revision} · Default action: <code>{settings.defaultAction}</code>
          {settings.updatedAt ? ` · Updated ${botAgo(settings.updatedAt)}` : ""}
          {settings.updatedBy ? ` by ${actorLabel(settings.updatedBy.type, settings.updatedBy.botId ?? null, bots)}` : ""}
        </p>
      </section>

      {error && (
        <div className="ui-banner bot-msg-error" role="alert">
          <span className="error">{error.text}</span>
          {error.kind === "conflict" && (
            <button className="secondary" disabled={busy} onClick={() => void reload()}>
              Reload
            </button>
          )}
        </div>
      )}

      <section className="bot-msg-section" aria-label="Pending proposals">
        <div className="bots-file-header">
          <h2>Pending proposals{proposals.length ? ` (${proposals.length})` : ""}</h2>
        </div>
        {proposals.length ? (
          <div className="bot-msg-list">
            {proposals.map(proposal => (
              <ProposalCard
                key={proposal.proposalId}
                proposal={proposal}
                settings={settings}
                bots={bots}
                busy={disabled}
                onApprove={approveProposal}
              />
            ))}
          </div>
        ) : (
          <p className="meta">
            No pending proposals. Ask a Bot in its Home chat to propose a route change.
          </p>
        )}
      </section>

      <section className="bot-msg-section" aria-label="Routes">
        <div className="bots-file-header">
          <h2>Routes ({settings.routes.length})</h2>
        </div>
        <div className="ui-card">
          {settings.routes.length ? (
            settings.routes.map(route => (
              <div className="ui-list-row bot-msg-route-row" key={`${route.from}:${route.to}`}>
                <div className="bot-msg-route-main">
                  <div className="bot-msg-route-direction">
                    <strong>{botLabel(bots, route.from)}</strong>
                    <span aria-hidden="true">→</span>
                    <strong>{botLabel(bots, route.to)}</strong>
                    {route.enabled ? (
                      <span className="bot-msg-badge is-active">Active</span>
                    ) : route.disabledBy === "operator" ? (
                      <span className="bot-msg-badge is-protected">
                        <ShieldCheck size={12} aria-hidden="true" /> Stopped · Protected (operator)
                      </span>
                    ) : (
                      <span className="bot-msg-badge">Stopped ({route.disabledBy ?? "bot"})</span>
                    )}
                  </div>
                  <div className="ui-list-row-meta">
                    Kinds: {route.kinds.join(", ")} · {route.allowReply ? "Reply allowed" : "No reply"}
                    {route.replyLocked && !route.allowReply ? " · Reply locked (operator)" : ""}
                  </div>
                </div>
                <div className="inline-actions">
                  <button
                    className={route.enabled ? "secondary" : "primary"}
                    disabled={disabled}
                    onClick={() => toggleRoute(route)}
                  >
                    {route.enabled ? "Stop" : "Resume"}
                  </button>
                </div>
              </div>
            ))
          ) : (
            <div className="ui-empty">No routes configured. Default action is deny.</div>
          )}
        </div>
      </section>

      <section className="bot-msg-section" aria-label="Change history">
        <div className="bots-file-header">
          <h2>Change history</h2>
        </div>
        {changesQuery.isError ? (
          <p className="error">Could not load change history.</p>
        ) : changes.length ? (
          <div className="ui-card">
            {changes.map(change => {
              const diff = diffBotMessagingDocuments(change.before, change.after);
              const canRevert = isBotMessageChangeRevertible(change, settings.revision);
              const isLatestDelete = change.newRevision === settings.revision && change.actorType === "delete";
              return (
                <div className="ui-list-row bot-msg-change-row" key={change.changeId}>
                  <div className="bot-msg-route-main">
                    <div>
                      <strong>
                        Rev {change.previousRevision} → {change.newRevision}
                      </strong>{" "}
                      · {actorLabel(change.actorType, change.actorBotId, bots)} ·{" "}
                      <span className="meta">{botAgo(change.createdAt)}</span>
                    </div>
                    <div className="ui-list-row-meta">{diffSummaryLine(diff)}</div>
                    {canRevert && (
                      <div className="ui-list-row-meta">
                        Revert restores rev {change.previousRevision} as new rev {settings.revision + 1}. Delivered messages are not recalled.
                      </div>
                    )}
                    {isLatestDelete && (
                      <div className="ui-list-row-meta">Bot deletion changes cannot be reverted.</div>
                    )}
                  </div>
                  {canRevert && (
                    <div className="inline-actions">
                      <button className="secondary" disabled={disabled} onClick={() => revertChange(change)}>
                        <Undo2 size={13} aria-hidden="true" /> Revert
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="ui-card">
            <div className="ui-empty">No route changes recorded yet.</div>
          </div>
        )}
      </section>
    </div>
  );
}
