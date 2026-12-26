import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { applyTestMigrations } from "../helpers/migrations.js";

const ws = "default";
const stores: SqliteStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup(): SqliteStore {
  const store = new SqliteStore(":memory:");
  stores.push(store);
  applyTestMigrations(store);
  for (const id of ["plain", "work", "approval", "question", "unconfirmed"]) store.conversations.ensure(ws, id);
  for (const id of ["work", "approval", "question", "unconfirmed"]) store.conversations.assignBot(ws, id, { id: "bot", role: "work" });
  // Routine work: a completed turn with unread output.
  for (const id of ["plain", "work", "approval"]) {
    store.migrate(`INSERT INTO conversation_turns(workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status)
      VALUES ('default','${id}',0,'codex','s-${id}','t-${id}','completed');
      INSERT INTO conversation_messages(workspace_id,conversation_id,generation,item_key,direction,kind,phase,draft_text)
      VALUES ('default','${id}',0,'out','outbound','assistant','final','done')`);
  }
  store.migrate(`INSERT INTO pending_approvals(request_key,workspace_id,thread_id,turn_id,backend_kind,method,payload_json,status,created_at,status_updated_at)
    VALUES ('a','default','s-approval','t-approval','codex','method','{}','pending',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
    INSERT INTO conversation_question_progress(workspace_id,conversation_id,request_id,backend_kind,backend_session_id,status,generation,created_at)
    VALUES ('default','question','q','codex','s-question','open',0,CURRENT_TIMESTAMP);
    INSERT INTO conversation_send_requests(workspace_id,conversation_id,actor_id,request_id,request_hash,status)
    VALUES ('default','unconfirmed','user','r','h','uncertain')`);
  return store;
}

const sorted = (rows: Array<{ conversationId: string }>) => rows.map(row => row.conversationId).sort();

describe("Bot Thread visibility", () => {
  it("hides Bot Threads from the conversation list unless requested", () => {
    const repo = setup().conversations;
    expect(sorted(repo.listFiltered({ workspaceId: ws, limit: 20 }).items)).toEqual(["plain"]);
    expect(sorted(repo.listFiltered({ workspaceId: ws, limit: 20, botFilter: "bots_only" }).items))
      .toEqual(["approval", "question", "unconfirmed", "work"]);
    expect(repo.listFiltered({ workspaceId: ws, limit: 20, botFilter: "all" }).items).toHaveLength(5);
    expect(repo.listFiltered({ workspaceId: ws, limit: 20, botId: "bot" }).items).toHaveLength(4);
  });

  it("browses work Threads with their Bot, without the Bot's own chat or unread marks", () => {
    const store = setup();
    store.conversations.ensure(ws, "home");
    store.conversations.assignBot(ws, "home", { id: "bot", role: "home" });
    const rows = store.conversations.listNavigation({ workspaceId: ws, limit: 20 }).conversations;
    expect(sorted(rows)).toEqual(["approval", "plain", "question", "unconfirmed", "work"]);
    const row = (id: string) => rows.find(item => item.conversationId === id);
    expect(row("plain")).toMatchObject({ botId: null, activityBucket: "unread" });
    expect(row("work")).toMatchObject({ botId: "bot", activityBucket: null });
    expect(row("approval")).toMatchObject({ botId: "bot", activityBucket: "needs_attention" });
    store.migrate("UPDATE conversation_turns SET status='running' WHERE conversation_id='work'");
    expect(store.conversations.listNavigation({ workspaceId: ws, limit: 20 }).conversations.find(item => item.conversationId === "work"))
      .toMatchObject({ activityBucket: "running" });
  });

  it("keeps only Bot Threads that need attention in Activity", () => {
    const repo = setup().conversations;
    const activity = repo.listActivityConversations(ws, 20);
    expect(sorted(activity.needsAttention)).toEqual(["approval", "question", "unconfirmed"]);
    expect(sorted(activity.unread)).toEqual(["plain"]);
    expect(activity.running).toEqual([]);
    expect(sorted(repo.listNavigation({ workspaceId: ws, limit: 20, activity: true }).conversations))
      .toEqual(["approval", "plain", "question", "unconfirmed"]);
  });

  it("does not push routine work-thread completions", () => {
    const store = setup();
    store.cloudOutbox.configure("scope");
    for (const [id, status] of [["plain", "completed"], ["work", "completed"], ["approval", "failed"]] as const) {
      store.migrate(`UPDATE conversation_turns SET status='running' WHERE conversation_id='${id}';
        UPDATE conversation_turns SET status='${status}' WHERE conversation_id='${id}'`);
    }
    const events: string[] = [];
    for (let event = store.cloudOutbox.next("scope", Date.now()); event; event = store.cloudOutbox.next("scope", Date.now())) {
      events.push(`${event.targetId}:${event.eventType}`);
      store.cloudOutbox.remove("scope", event.seq);
    }
    expect(events).toEqual(["plain:turn.completed", "approval:turn.failed"]);
  });
});
