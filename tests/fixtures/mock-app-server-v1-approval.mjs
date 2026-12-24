import readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

function write(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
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
    write({ id: msg.id, result: { userAgent: "mock-app-server-v1-approval" } });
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
          id: "thread-v1-1"
        }
      }
    });
    return;
  }
  if (msg.method === "turn/start") {
    write({
      id: msg.id,
      result: {
        turn: {
          id: "turn-v1-1",
          status: "inProgress",
          items: []
        }
      }
    });
    write({
      id: "srv-v1-approval-1",
      method: "execCommandApproval",
      params: {
        conversationId: "thread-v1-1",
        callId: "call-v1-1",
        approvalId: "appr-v1-1",
        command: ["/bin/zsh", "-lc", "echo hello"],
        cwd: "/tmp/repo",
        reason: "requires approval",
        parsedCmd: []
      }
    });
    return;
  }

  if (msg.id === "srv-v1-approval-1" && msg.result?.decision) {
    write({ method: "approval/ack", params: { accepted: true } });
    return;
  }
});
