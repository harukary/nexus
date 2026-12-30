import { describe, expect, it } from "vitest";
import { inboxNotificationTitle, resolveInboxBotTarget } from "../src/renderer/Inbox";

describe("inboxNotificationTitle", () => {
  const bots = [{ id: "bot_1", homeConversationId: "conv_bot_home", previousHomeConversationIds: ["conv_bot_home_old"] }];

  it("uses Bot-specific titles when a thread notification belongs to a Bot (including archived Homes)", () => {
    expect(inboxNotificationTitle({ eventType: "turn.completed", targetId: "conv_bot_home" }, bots)).toBe("Update from Bot");
    expect(inboxNotificationTitle({ eventType: "question.requested", targetId: "conv_bot_home" }, bots)).toBe("Question from Bot");
    expect(inboxNotificationTitle({ eventType: "turn.completed", targetId: "conv_bot_home_old" }, bots)).toBe("Update from Bot");
    expect(inboxNotificationTitle({ eventType: "question.requested", targetId: "conv_bot_home_old" }, bots)).toBe("Question from Bot");
    expect(inboxNotificationTitle({ eventType: "turn.completed", targetId: "bot_1" }, bots)).toBe("Update from Bot");
    expect(resolveInboxBotTarget({ eventType: "turn.completed", targetId: "conv_bot_home_old" }, bots)?.id).toBe("bot_1");
    expect(resolveInboxBotTarget({ eventType: "turn.completed", targetId: "bot_1" }, bots)?.id).toBe("bot_1");
  });

  it("keeps standard titles for ordinary threads and non-thread events", () => {
    expect(inboxNotificationTitle({ eventType: "turn.completed", targetId: "conv_other" }, bots)).toBe("Turn finished");
    expect(inboxNotificationTitle({ eventType: "question.requested", targetId: "conv_other" }, bots)).toBe("Question for you");
    expect(inboxNotificationTitle({ eventType: "turn.failed", targetId: "conv_bot_home" }, bots)).toBe("Turn failed");
    expect(inboxNotificationTitle({ eventType: "task.completed", targetId: "conv_bot_home" }, bots)).toBe("Task finished");
    expect(resolveInboxBotTarget({ eventType: "task.completed", targetId: "conv_bot_home" }, bots)).toBeNull();
    expect(resolveInboxBotTarget({ eventType: "turn.completed", targetId: "conv_other" }, bots)).toBeNull();
  });
});
