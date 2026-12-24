import readline from "node:readline";

const expectedRaw = process.env.EXPECTED_TURN_START_OVERRIDES ?? "{}";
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

rl.on("line", (line) => {
  if (!line.trim()) return;

  let msg;
  try {
    msg = JSON.parse(line);
  } catch (_error) {
    return;
  }

  if (msg.method === "initialize") {
    write({ id: msg.id, result: { userAgent: "mock-app-server-overrides" } });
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
          id: "thread-overrides-1"
        }
      }
    });
    return;
  }

  if (msg.method === "turn/start") {
    const p = msg.params ?? {};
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
    if (expected.skill && !p.input?.some((item) => item.type === "skill" && item.name === expected.skill.name && item.path === expected.skill.path)) {
      reject(msg.id, "native skill input mismatch");
      return;
    }

    write({
      id: msg.id,
      result: {
        turn: {
          id: "turn-overrides-1"
        }
      }
    });
    return;
  }
});
