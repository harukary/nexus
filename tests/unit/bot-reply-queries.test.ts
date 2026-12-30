import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestStore } from "../helpers/createTestStore.js";

describe("Bot Home reply queries", () => {
  let store: ReturnType<typeof createTestStore>;
  let db: DatabaseSync;

  beforeEach(() => {
    store = createTestStore();
    db = (store as unknown as { db: DatabaseSync }).db;
    db.exec(`INSERT INTO bots(id,workspace_id,slug,name,status,seen_at)
        VALUES('b','default','ops','Ops','active',datetime('now','-1 hour'));
      INSERT INTO conversations(workspace_id,conversation_id,bot_id,bot_role) VALUES
        ('default','old','b','home'),('default','home','b','home'),('default','work','b','work');
      UPDATE bots SET home_conversation_id='home' WHERE id='b'`);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
  });

  function reply(id: number, turn: string | null, home = "home", silent = false) {
    db.prepare(`INSERT INTO conversation_messages
      (id,workspace_id,conversation_id,generation,item_key,turn_id,direction,kind,phase,silent,draft_text)
      VALUES(?,'default',?,0,?,?,'outbound','assistant','final',?,?)`)
      .run(id, home, String(id), turn, Number(silent), silent ? "<no_reply/>" : "report");
  }

  it("counts the last final per Home and turn, including silent endings and ungrouped legacy messages", () => {
    reply(1, "same", "old");
    reply(2, "same", "old");
    reply(3, "same");
    reply(4, "quiet");
    reply(5, "quiet", "home", true);
    reply(6, null);
    reply(7, null);
    reply(8, "unrelated", "work");
    const bot = store.bots.setPreferences("default", "b", { pinned: true, muted: true });
    expect(store.bots.unreadReplies("b")).toEqual({ messageId: 2, count: 4 });
    store.bots.markSeen("default", "b");
    expect(store.bots.getBot("default", "b")).toMatchObject({
      pinnedAt: expect.any(String), mutedAt: expect.any(String), revision: bot.revision, lastReadMessageId: 7
    });
    expect(store.bots.unreadReplies("b")).toBeNull();
  });

  it("stops across all Homes before even the first non-final output of a running turn", () => {
    reply(1, "done", "old");
    reply(2, "live");
    reply(3, "live");
    reply(4, "later");
    db.exec(`UPDATE conversation_messages SET phase='intermediate' WHERE id=2;
      INSERT INTO conversation_turns(workspace_id,conversation_id,generation,backend_kind,backend_session_id,turn_id,status)
        VALUES('default','home',0,'codex','native','live','running')`);
    expect(store.bots.unreadReplies("b")).toEqual({ messageId: 1, count: 2 });
    store.bots.markSeen("default", "b", true);
    expect(store.bots.getBot("default", "b")?.lastReadMessageId).toBe(1);
    expect(store.bots.unreadReplies("b")).toEqual({ messageId: 4, count: 1 });
    db.exec("UPDATE conversation_turns SET status='completed'");
    expect(store.bots.unreadReplies("b")).toEqual({ messageId: 3, count: 2 });
  });

  it("uses human and visit times before the first read, then the greater of the human and read ids", () => {
    reply(1, "early");
    reply(3, "late");
    db.exec(`INSERT INTO conversation_messages(id,workspace_id,conversation_id,generation,item_key,turn_id,direction,kind,phase)
        VALUES(2,'default','old',0,'user','ask','inbound','user','final');
      INSERT INTO conversation_inputs(workspace_id,conversation_id,input_key,origin,backend_kind,backend_session_id,turn_id,message_id,created_at)
        VALUES('default','old','user','human','codex','native','ask',2,datetime('now','-30 minutes'));
      UPDATE conversation_messages SET updated_at=(SELECT created_at FROM conversation_inputs) WHERE id=1`);
    expect(store.bots.unreadReplies("b")).toEqual({ messageId: 3, count: 1 });
    db.exec("UPDATE bots SET seen_at=(SELECT updated_at FROM conversation_messages WHERE id=3)");
    expect(store.bots.unreadReplies("b")).toBeNull();
    db.exec("UPDATE bots SET last_read_message_id=0");
    expect(store.bots.unreadReplies("b")).toEqual({ messageId: 3, count: 1 });
    store.bots.markSeen("default", "b");
    expect(store.bots.unreadReplies("b")).toBeNull();
  });

  it("rests only for unread autonomous reports, excluding turns with human input", () => {
    reply(1, "mixed");
    reply(2, "one");
    reply(3, "two");
    reply(4, "manual");
    db.exec(`INSERT INTO conversation_send_requests(workspace_id,conversation_id,actor_id,request_id,request_hash,status,turn_id)
        SELECT 'default','home','bot-wake:b',turn_id,'hash','accepted',turn_id FROM conversation_messages WHERE id<>4;
      INSERT INTO conversation_inputs(workspace_id,conversation_id,input_key,origin,backend_kind,backend_session_id,turn_id,created_at)
        VALUES('default','home','user','human','codex','native','mixed',datetime('now','-1 minute'))`);
    expect(store.bots.unreadReplies("b")?.count).toBe(4);
    expect(store.bots.attention("b")).toMatchObject({ unseen: 2, quiet: false });
    reply(5, "three", "old");
    db.exec(`INSERT INTO conversation_send_requests(workspace_id,conversation_id,actor_id,request_id,request_hash,status,turn_id)
      VALUES('default','old','bot-wake:b','three','hash','accepted','three')`);
    expect(store.bots.attention("b")).toMatchObject({ unseen: 3, quiet: true });
    store.bots.markSeen("default", "b");
    expect(store.bots.attention("b")).toMatchObject({ unseen: 0, quiet: false });
  });

  it("seeks by Home for unread, attention and seen with 40,000 unrelated messages", () => {
    db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<40250)
      INSERT INTO conversation_messages(workspace_id,conversation_id,generation,item_key,turn_id,direction,kind,phase)
      SELECT 'default',CASE WHEN n<=250 THEN 'home' ELSE 'work' END,0,n,n,'outbound','assistant','final' FROM seq`);

    // Explain the actual repository statements, including the UPDATE, before timing them.
    const prepare = db.prepare.bind(db);
    const statements: string[] = [];
    const spy = vi.spyOn(db, "prepare").mockImplementation(sql => {
      statements.push(sql);
      const plan = prepare("EXPLAIN QUERY PLAN " + sql).all().map(row => String(row.detail));
      const messages = plan.filter(line => /^(SEARCH|SCAN) (m|r|l)\b/.test(line));
      expect(messages.some(line => line.includes("workspace_id=? AND conversation_id=?"))).toBe(true);
      for (const line of messages) {
        expect(line).toMatch(/^SEARCH .* (?:\(workspace_id=\? AND conversation_id=\?|INTEGER PRIMARY KEY)/);
      }
      return prepare(sql);
    });
    const operations = [
      () => store.bots.unreadReplies("b"),
      () => store.bots.attention("b"),
      () => store.bots.markSeen("default", "b")
    ];
    db.exec("SAVEPOINT plans");
    for (const operation of operations) operation();
    db.exec("ROLLBACK TO plans; RELEASE plans");
    spy.mockRestore();
    expect(statements).toHaveLength(3);
    for (const operation of operations) {
      const start = performance.now();
      operation();
      expect(performance.now() - start).toBeLessThan(50);
    }
    expect(store.bots.getBot("default", "b")?.lastReadMessageId).toBe(250);
  });
});
