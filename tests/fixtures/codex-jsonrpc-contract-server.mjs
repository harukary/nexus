import readline from "node:readline";

const expectedRaw = process.env.EXPECTED_TURN_START_OVERRIDES ?? "{}";
const expectedMessage = process.env.EXPECTED_TURN_START_MESSAGE ?? "";
const emitUsageLimit = process.env.CODEX_CONTRACT_USAGE_LIMIT === "1";
const usageLimitMessage =
  process.env.CODEX_USAGE_LIMIT_MESSAGE ??
  "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.";
let expected;
try {
  expected = JSON.parse(expectedRaw);
} catch (_error) {
  expected = {};
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

function write(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function reject(id, message) {
  write({
    id,
    error: {
      code: -32602,
      message
    }
  });
}

function emitAssistantOutput() {
  write({
    method: "item/completed",
    params: {
      threadId: "thread-codex-contract-1",
      turnId: "turn-codex-contract-1",
      item: {
        id: "reasoning-1",
        type: "reasoning",
        summary: ["Codex checked the contract fixture."]
      }
    }
  });
  for (const delta of ["Codex adapter ", "output complete."]) {
    write({method:"item/agentMessage/delta",params:{
      threadId:"thread-codex-contract-1",turnId:"turn-codex-contract-1",itemId:"message-1",delta
    }});
  }
  write({
    method: "item/completed",
    params: {
      thread_id: "thread-codex-contract-1",
      turnId: "turn-codex-contract-1",
      item: {
        id: "message-1",
        type: "agentMessage",
        text: "Codex adapter output complete.",
        mediaUrls: []
      }
    }
  });
}

function emitUsageLimitError() {
  write({
    method: "error",
    params: {
      error: {
        message: usageLimitMessage,
        codexErrorInfo: "usageLimitExceeded",
        additionalDetails: null
      },
      willRetry: false,
      threadId: "thread-codex-contract-1",
      turnId: "turn-codex-contract-1"
    }
  });
  write({
    method: "turn/completed",
    params: {
      threadId: "thread-codex-contract-1",
      turn: {
        id: "turn-codex-contract-1",
        status: "failed",
        error: {
          message: usageLimitMessage,
          codexErrorInfo: "usageLimitExceeded",
          additionalDetails: null
        }
      }
    }
  });
}

rl.on("line", (line) => {
  if (!line.trim()) return;

  let msg;
  try {
    msg = JSON.parse(line);
  } catch (_error) {
    return;
  }

  if (msg.method === "initialize") {
    write({ id: msg.id, result: { userAgent: "codex-jsonrpc-contract-server" } });
    return;
  }

  if (msg.method === "initialized") {
    return;
  }

  if (msg.method === "thread/start") {
    write({
      id: msg.id,
      result: {
        thread: {
          id: "thread-codex-contract-1"
        }
      }
    });
    return;
  }

  if (msg.method === "turn/start") {
    const p = msg.params ?? {};
    if (expectedMessage && p.input?.[0]?.text !== expectedMessage) {
      reject(msg.id, "message mismatch");
      return;
    }
    if (p.threadId !== expected.threadId) {
      reject(msg.id, "threadId mismatch");
      return;
    }
    if (p.model !== expected.model) {
      reject(msg.id, "model mismatch");
      return;
    }
    if (p.approvalPolicy !== expected.approvalPolicy) {
      reject(msg.id, "approvalPolicy mismatch");
      return;
    }
    if (p.effort !== expected.effort) {
      reject(msg.id, "effort mismatch");
      return;
    }
    if (p.cwd !== expected.cwd) {
      reject(msg.id, "cwd mismatch");
      return;
    }
    if (p.sandboxPolicy?.type !== expected.sandboxType) {
      reject(msg.id, "sandboxPolicy mismatch");
      return;
    }

    write({
      id: msg.id,
      result: {
        turn: {
          id: "turn-codex-contract-1"
        }
      }
    });
    if (emitUsageLimit) {
      emitUsageLimitError();
    } else {
      emitAssistantOutput();
      write({ method: "turn/completed", params: {
        threadId: "thread-codex-contract-1",
        turn: { id: "turn-codex-contract-1", status: "completed" }
      } });
    }
  }
});
