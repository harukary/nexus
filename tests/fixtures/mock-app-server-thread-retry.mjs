import readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

let threadCount = 0;
let turnCount = 0;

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
    write({ id: msg.id, result: { userAgent: "mock-app-server-thread-retry" } });
    return;
  }

  if (msg.method === "initialized") {
    return;
  }

  if (msg.method === "thread/start") {
    threadCount += 1;
    write({
      id: msg.id,
      result: {
        thread: {
          id: `thread-${threadCount}`
        }
      }
    });
    return;
  }

  if (msg.method === "turn/start") {
    turnCount += 1;
    if (turnCount === 1) {
      write({
        id: msg.id,
        error: {
          code: -32600,
          message: "thread not found: thread-1"
        }
      });
      return;
    }
    write({
      id: msg.id,
      result: {
        turn: {
          id: "turn-recovered"
        }
      }
    });
    return;
  }

  if (msg.method === "thread/resume") {
    write({
      id: msg.id,
      result: {
        thread: {
          id: "thread-1"
        }
      }
    });
  }
});
