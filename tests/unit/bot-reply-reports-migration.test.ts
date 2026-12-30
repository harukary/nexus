import { describe, expect, it } from "vitest";
import { SqliteStore } from "../../src/storage/sqlite.js";
import { TEST_MIGRATIONS } from "../helpers/migrations.js";

describe("061_bot_reply_reports", () => {
  it("keeps existing Bots and messages, unpinned, unmuted and not silent", () => {
    const store = new SqliteStore(":memory:");
    try {
      const at = TEST_MIGRATIONS.findIndex(migration => migration.name.startsWith("061_"));
      store.applyMigrations(TEST_MIGRATIONS.slice(0, at));
      store.migrate(`INSERT INTO bots(id,workspace_id,slug,name,status,seen_at) VALUES('b','default','ops','Ops','active','2026-01-01 00:00:00.000');
        INSERT INTO conversations(workspace_id,conversation_id,bot_id,bot_role) VALUES('default','home','b','home');
        UPDATE bots SET home_conversation_id='home' WHERE id='b';
        INSERT INTO conversation_messages(workspace_id,conversation_id,generation,item_key,direction,kind,phase,draft_text)
          VALUES('default','home',0,'old','outbound','assistant','final','<no_reply/>')`);

      expect(store.applyMigrations([...TEST_MIGRATIONS]).applied).toContain(TEST_MIGRATIONS[at]!.name);

      expect(store.bots.getBot("default", "b")).toMatchObject({ pinnedAt: null, mutedAt: null, lastReadMessageId: null });
      // Older history is left as it was; only replies written from now on can be silent.
      expect(store.conversations.listMessages("default", "home", 10)[0]?.silent).toBeUndefined();
    } finally {
      store.close();
    }
  });
});
