import { createServer } from "node:http";

const expectedDirectory = process.env.EXPECTED_OPENCODE_DIRECTORY ?? "/tmp/project";
const expectedMessage = process.env.EXPECTED_OPENCODE_MESSAGE ?? "hello from adapter";
const expectedProviderId = process.env.EXPECTED_OPENCODE_PROVIDER_ID ?? "openai";
const expectedModelId = process.env.EXPECTED_OPENCODE_MODEL_ID ?? "gpt-5.1";
const expectedVariant = process.env.EXPECTED_OPENCODE_VARIANT ?? "high";
const sessionId = "ses_adapter_1";
const messageId = "msg_adapter_1";
let promptReceiptId = "message-adapter-user-1";
let assistantEmitted = false;
let assistantEmitTimer = null;
const openEventResponses = new Set();

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function sendJson(res, payload, statusCode = 200) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(payload));
}

function fail(res, message) {
  sendJson(res, { error: message }, 400);
}

function expectDirectory(res, actual) {
  if (actual !== expectedDirectory) {
    fail(res, `directory mismatch: expected=${expectedDirectory} actual=${actual}`);
    return false;
  }
  return true;
}

function expectAuth(req, res) {
  const password = process.env.OPENCODE_SERVER_PASSWORD ?? "";
  const expected = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const actual = req.headers.authorization ?? "";
  if (actual !== expected) {
    fail(res, "authorization mismatch");
    return false;
  }
  return true;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const directory = url.searchParams.get("location[directory]") ?? "";
  if (url.pathname.startsWith("/api/") && !expectAuth(req, res)) {
    return;
  }
  if (!url.pathname.startsWith("/api/")) {
    return sendJson(res, { error: "v2 api routes must be under /api" }, 404);
  }
  const pathname = url.pathname.slice("/api".length);

  if (pathname === "/event" && req.method === "GET") {
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream");
    res.setHeader("cache-control", "no-cache");
    res.write('data: {"id":"evt-heartbeat","type":"server.connected","data":{}}\n\n');
    res.write(": heartbeat\n\n");
    openEventResponses.add(res);
    if (!assistantEmitted && !assistantEmitTimer) {
      assistantEmitTimer = setTimeout(() => {
        assistantEmitTimer = null;
        emitAssistantOutput();
      }, 100);
    }
    req.on("close", () => {
      openEventResponses.delete(res);
    });
    return;
  }

  if (pathname === "/session" && req.method === "POST") {
    const body = JSON.parse(await readBody(req));
    if (body.location?.directory !== expectedDirectory) {
      return fail(res, `location.directory mismatch: ${JSON.stringify(body.location)}`);
    }
    if (Object.keys(body).some((key) => !["id", "agent", "model", "location", "metadata", "permissions", "parentID", "title"].includes(key))) {
      return fail(res, "unexpected session create field");
    }
    return sendJson(res, {
      data: {
        id: sessionId,
        location: { directory: expectedDirectory }
      }
    });
  }

  if (pathname === `/session/${sessionId}/model` && req.method === "POST") {
    const body = JSON.parse(await readBody(req));
    if (body.model?.providerID !== expectedProviderId || body.model?.id !== expectedModelId) {
      return fail(res, "model mismatch");
    }
    if (body.model?.variant !== expectedVariant) {
      return fail(res, "variant mismatch");
    }
    return sendJson(res, { data: { id: expectedModelId, providerID: expectedProviderId, variant: expectedVariant } });
  }

  if (pathname === `/session/${sessionId}/prompt` && req.method === "POST") {
    const body = JSON.parse(await readBody(req));
    if (body.text!==expectedMessage) {
      return fail(res, "message mismatch");
    }
    if (typeof body.id !== "string" || !body.id.startsWith("msg_")) {
      return fail(res, "prompt id mismatch");
    }
    promptReceiptId = body.id;
    return sendJson(res, {
      data: {
        id: body.id,
        sessionID: sessionId,
        type: "user",
        text: body.text
      }
    });
  }

  if (pathname === `/session/${sessionId}/message/${promptReceiptId}` && req.method === "GET") {
    return sendJson(res, { data: { id: promptReceiptId, type: "user", text: expectedMessage } });
  }

  if (pathname === `/session/${sessionId}/message` && req.method === "GET") {
    return sendJson(res, {
      data: [
        {
          id: messageId,
          type: "assistant",
          time: { created: 2, completed: 3 },
          content: [
            { type: "reasoning", text: "OpenCode checked the contract fixture." },
            { type: "text", text: "OpenCode adapter output complete." }
          ]
        },
        {
          id: promptReceiptId,
          type: "user",
          time: { created: 1 },
          text: expectedMessage
        }
      ],
      cursor: { previous: null, next: null }
    });
  }

  if (pathname === "/session/active" && req.method === "GET") {
    return sendJson(res, { data: {} });
  }

  if (pathname === "/model" && req.method === "GET") {
    if (!expectDirectory(res, directory)) {
      return;
    }
    return sendJson(res, {
      data: [
        {
          id: expectedModelId,
          modelID: expectedModelId,
          providerID: expectedProviderId,
          name: "OpenCode Test Model",
          variants: [{ id: expectedVariant }]
        }
      ]
    });
  }

  if (pathname === "/model/default" && req.method === "GET") {
    if (!expectDirectory(res, directory)) {
      return;
    }
    return sendJson(res, { data: { providerID: expectedProviderId, id: expectedModelId } });
  }

  if (pathname === "/provider" && req.method === "GET") {
    if (!expectDirectory(res, directory)) {
      return;
    }
    return sendJson(res, { data: [] });
  }

  if (pathname === "/integration" && req.method === "GET") {
    if (!expectDirectory(res, directory)) {
      return;
    }
    return sendJson(res, {
      data: [
        {
          id: expectedProviderId,
          name: "OpenAI",
          methods: [{ type: "key" }],
          connections: []
        }
      ]
    });
  }

  return sendJson(res, { error: "not_found" }, 404);
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") {
    process.exit(1);
  }
  process.stdout.write(`server listening on http://127.0.0.1:${address.port}\n`);
});

function shutdown() {
  for (const res of openEventResponses) {
    res.end("");
  }
  server.close(() => process.exit(0));
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

function emitAssistantOutput() {
  if (assistantEmitted) {
    return;
  }
  assistantEmitted = true;
  const assistantEvent = (type, data) => ({
    id: `evt-${type}`,
    type,
    data
  });
  const frames = [
    assistantEvent("session.created", {
      sessionID: sessionId,
      location: { directory: expectedDirectory }
    }),
    assistantEvent("session.inbox.enqueued", {
      sessionID: sessionId,
      inboxID: messageId
    }),
    assistantEvent("session.execution.started", {
      sessionID: sessionId
    }),
    assistantEvent("session.reasoning.started", {
      sessionID: sessionId,
      assistantMessageID: messageId,
      ordinal: 0
    }),
    assistantEvent("session.reasoning.delta", {
      sessionID: sessionId,
      assistantMessageID: messageId,
      ordinal: 0,
      delta: "OpenCode checked "
    }),
    assistantEvent("session.reasoning.delta", {
      sessionID: sessionId,
      assistantMessageID: messageId,
      ordinal: 0,
      delta: "the contract fixture."
    }),
    assistantEvent("session.reasoning.ended", {
      sessionID: sessionId,
      assistantMessageID: messageId,
      ordinal: 0,
      text: "OpenCode checked the contract fixture."
    }),
    assistantEvent("session.text.started", {
      sessionID: sessionId,
      assistantMessageID: messageId,
      ordinal: 0
    }),
    assistantEvent("session.text.delta", {
      sessionID: sessionId,
      assistantMessageID: messageId,
      ordinal: 0,
      delta: "OpenCode adapter "
    }),
    assistantEvent("session.text.delta", {
      sessionID: sessionId,
      assistantMessageID: messageId,
      ordinal: 0,
      delta: "output complete."
    }),
    assistantEvent("session.text.ended", {
      sessionID: sessionId,
      assistantMessageID: messageId,
      ordinal: 0,
      text: "OpenCode adapter output complete."
    }),
    assistantEvent("session.execution.succeeded", {
      sessionID: sessionId
    })
  ];
  for (const res of openEventResponses) {
    for (const frame of frames) {
      res.write(`data: ${JSON.stringify(frame)}\n\n`);
    }
  }
}
