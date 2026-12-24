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
    write({ id: msg.id, result: { userAgent: "mock-app-server-request-permissions" } });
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
          id: "thread-permission-1"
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
          id: "turn-permission-1",
          status: "inProgress",
          items: []
        }
      }
    });
    write({
      id: "srv-permission-1",
      method: "item/requestPermissions/requestApproval",
      params: {
        workspaceId: "default",
        threadId: "thread-permission-1",
        turnId: "turn-permission-1",
        itemId: "item-permission-1",
        reason: "needs broader access",
        permission: "danger-full-access"
      }
    });
    return;
  }
});
