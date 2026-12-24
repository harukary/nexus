import readline from "node:readline";

const expected = process.env.EXPECTED_DEV_INSTRUCTIONS ?? "";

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
    write({ id: msg.id, result: { userAgent: "mock-app-server-developer-instructions" } });
    return;
  }

  if (msg.method === "initialized") {
    return;
  }

  if (msg.method === "thread/start") {
    if (msg.params?.developerInstructions !== expected) {
      write({
        id: msg.id,
        error: {
          code: -32602,
          message: "developerInstructions mismatch"
        }
      });
      return;
    }

    write({
      id: msg.id,
      result: {
        thread: {
          id: "thread-dev-1"
        }
      }
    });
    return;
  }

  if (msg.method === "thread/resume") {
    if (msg.params?.developerInstructions !== expected) {
      write({
        id: msg.id,
        error: {
          code: -32602,
          message: "developerInstructions mismatch"
        }
      });
      return;
    }

    write({
      id: msg.id,
      result: {
        thread: {
          id: "thread-dev-1"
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
          id: "turn-dev-1"
        }
      }
    });
  }
});
