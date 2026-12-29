import type { DatabaseSync } from "node:sqlite";
import type { BackendKind } from "../backends/contract.js";
import { getNestedRecord, parseJsonObject, pickString } from "../core/payload.js";
import { skillAccesses, type SkillAccess } from "../core/skill-access.js";

/** Marker in usage_analytics_backfill_state; version 1 belongs to the token ledger. */
const BACKFILL_VERSION = 2;

export interface SkillEventInput {
  backend: BackendKind;
  workspaceId: string;
  conversationId?: string | null;
  payloadJson: string;
  createdAt?: string | null;
}

export interface SkillUsageRow {
  name: string;
  reference: string;
  backend: BackendKind | null;
  conversationId: string;
  usedAt: string;
}

/** Completed tool items only, so a started/completed pair counts once and failures do not count. */
function accessesFromPayload(payload: Record<string, unknown>): { itemId: string; accesses: SkillAccess[] } | null {
  const item = getNestedRecord(payload, "item");
  const itemId = item ? pickString(item, ["id"]) : null;
  if (!item || !itemId || item.status !== "completed") return null;
  const preview = getNestedRecord(item, "preview");
  let accesses: SkillAccess[] = [];
  if (preview) {
    accesses = Array.isArray(preview.skills)
      ? (preview.skills as SkillAccess[]).filter(skill => typeof skill?.name === "string")
      : skillAccesses(pickString(preview, ["name"]) ?? undefined, undefined, pickString(preview, ["target"]) ?? undefined);
  } else if (item.type === "commandExecution" && Array.isArray(item.commandActions)) {
    accesses = item.commandActions.flatMap(action => action?.type === "read" && typeof action.path === "string"
      ? skillAccesses("read", { path: action.path }) : []);
  }
  return accesses.length ? { itemId, accesses } : null;
}

export class UsageSkillRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly executeWithRetry: <T>(operation: () => T, label: string) => T
  ) {}

  record(input: SkillEventInput): void {
    // Cheap rejection keeps ordinary backend events off the JSON parser.
    if (!input.conversationId || !/skill/i.test(input.payloadJson)) return;
    this.executeWithRetry(() => this.insert(input), "recordUsageSkillEvent");
  }

  private insert(input: SkillEventInput): void {
    const payload = parseJsonObject(input.payloadJson);
    const found = payload ? accessesFromPayload(payload) : null;
    if (!found) return;
    const statement = this.db.prepare(
      `INSERT OR IGNORE INTO usage_skill_events
       (workspace_id, backend_kind, conversation_id, item_id, skill_name, reference_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', ?))`
    );
    for (const access of found.accesses) {
      statement.run(input.workspaceId, input.backend, input.conversationId!, found.itemId, access.name, access.reference ?? "", input.createdAt ?? new Date().toISOString());
    }
  }

  ensureBackfilled(): void {
    const done = () => this.db.prepare("SELECT 1 FROM usage_analytics_backfill_state WHERE version = ?").get(BACKFILL_VERSION);
    if (done()) return;
    this.executeWithRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (!done()) {
          let processed = 0;
          for (const backend of ["claude", "codex", "opencode", "antigravity"] as const) {
            const rows = this.db.prepare(
              `SELECT workspace_id AS workspaceId, conversation_id AS conversationId,
                      payload_json AS payloadJson, created_at AS createdAt
               FROM ${backend}_backend_events
               WHERE conversation_id IS NOT NULL AND payload_json LIKE '%skill%'`
            );
            for (const row of rows.iterate()) {
              this.insert({ ...(row as unknown as Omit<SkillEventInput, "backend">), backend });
              processed += 1;
            }
          }
          this.db.prepare("INSERT INTO usage_analytics_backfill_state (version, completed_at, processed_events) VALUES (?, ?, ?)")
            .run(BACKFILL_VERSION, new Date().toISOString(), processed);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }, "ensureUsageSkillBackfilled");
  }

  listReads(input: { workspaceId: string; from: string | null; to: string | null; backend?: BackendKind; projectId?: string }): SkillUsageRow[] {
    this.ensureBackfilled();
    return this.db.prepare(
      `SELECT skill_name AS name, reference_path AS reference, backend_kind AS backend,
              conversation_id AS conversationId, created_at AS usedAt
       FROM usage_skill_events e
       WHERE workspace_id = ? AND created_at >= COALESCE(?, '') AND created_at <= COALESCE(?, '9999-12-31T23:59:59.999Z')
         AND created_at GLOB '????-??-??T??:??:??.???Z'
         AND (? IS NULL OR e.backend_kind = ?)
         AND (? IS NULL OR EXISTS (SELECT 1 FROM conversation_project_bindings p
           WHERE p.workspace_id = e.workspace_id AND p.conversation_id = e.conversation_id AND p.project_id = ?))`
    ).all(input.workspaceId, input.from, input.to, input.backend ?? null, input.backend ?? null,
      input.projectId ?? null, input.projectId ?? null) as unknown as SkillUsageRow[];
  }

  /** `/skill` mentions the user attached to a sent message. */
  listExplicit(input: { workspaceId: string; from: string | null; to: string | null; backend?: BackendKind; projectId?: string }): SkillUsageRow[] {
    return this.db.prepare(
      `SELECT json_extract(j.value, '$.name') AS name, '' AS reference, m.backend_kind AS backend,
              m.conversation_id AS conversationId, strftime('%Y-%m-%dT%H:%M:%fZ', m.created_at) AS usedAt
       FROM conversation_messages m, json_each(m.invocations_json) j
       WHERE m.workspace_id = ? AND m.invocations_json IS NOT NULL AND m.direction = 'inbound'
         AND json_extract(j.value, '$.kind') = 'skill'
         AND julianday(m.created_at) IS NOT NULL
         AND (? IS NULL OR julianday(m.created_at) >= julianday(?))
         AND (? IS NULL OR julianday(m.created_at) <= julianday(?))
         AND (? IS NULL OR m.backend_kind = ?)
         AND (? IS NULL OR EXISTS (SELECT 1 FROM conversation_project_bindings p
           WHERE p.workspace_id = m.workspace_id AND p.conversation_id = m.conversation_id AND p.project_id = ?))`
    ).all(input.workspaceId, input.from, input.from, input.to, input.to, input.backend ?? null, input.backend ?? null,
      input.projectId ?? null, input.projectId ?? null) as unknown as SkillUsageRow[];
  }
}
