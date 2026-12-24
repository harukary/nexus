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
    write({ id: msg.id, result: { userAgent: "mock-app-server" } });
    return;
  }

  if (msg.method === "initialized") {
    return;
  }

  if (msg.method === "thread/start") {
    write({
      id: msg.id,
      result: {
        approvalPolicy: process.env.FIXTURE_TASK_POLICY_DIRECT === "1" ? "never" : "on-request",
        cwd: "/tmp/repo",
        model: "openai-codex/gpt-5.3-codex-spark",
        modelProvider: "openai",
        sandbox: { type: process.env.FIXTURE_TASK_POLICY_DIRECT === "1" ? "dangerFullAccess" : "workspaceWrite" },
        thread: {
          id: "thread-1",
          preview: "",
          modelProvider: "openai",
          createdAt: 1,
          updatedAt: 1,
          cwd: "/tmp/repo",
          cliVersion: "0.101.0",
          source: "appServer",
          turns: []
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
          id: msg.params?.threadId ?? "thread-1"
        }
      }
    });
    return;
  }

  if (msg.method === "thread/read") {
    if (msg.params?.threadId === "thread-active") {
      write({
        id: msg.id,
        result: {
          thread: {
            id: "thread-active",
            turns: [
              {
                id: "turn-active-1",
                status: "inProgress"
              }
            ]
          }
        }
      });
      return;
    }
    write({
      id: msg.id,
      result: {
        thread: {
          id: msg.params?.threadId ?? "thread-1",
          turns: []
        }
      }
    });
    return;
  }

  if (msg.method === "turn/interrupt") {
    write({ id: msg.id, result: {} });
    write({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: "interrupted" } } });
    return;
  }

  if (msg.method === "turn/steer") {
    write({
      id: msg.id,
      result: {
        turnId: msg.params?.expectedTurnId ?? "turn-steered-1"
      }
    });
    return;
  }

  if (msg.method === "turn/start") {
    const messageText = msg.params?.input?.[0]?.text ?? "";
    write({
      id: msg.id,
      result: {
        turn: {
          id: "turn-1",
          status: "inProgress",
          items: []
        }
      }
    });
    if (messageText === "needs notification approval") {
      write({
        method: "item/fileChange/requestApproval",
        params: {
          requestId: "srv-approval-2",
          threadId: "thread-1",
          itemId: "item-2",
          reason: "requires approval via notification"
        }
      });
      return;
    }
    if (messageText === "needs sparse notification approval") {
      write({
        method: "item/fileChange/requestApproval",
        params: {
          requestId: "srv-approval-3",
          itemId: "item-3",
          reason: "requires sparse approval"
        }
      });
      return;
    }
    write({
      id: "srv-approval-1",
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "item-1",
        reason: "requires approval"
      }
    });
    return;
  }

  if (msg.method === "skills/list") {
    write({
      id: msg.id,
      result: {
        data: [
          {
            cwd: msg.params?.cwds?.[0] ?? ".",
            skills: [
              {
                name: "skill-creator",
                description: "Skill builder",
                path: "/tmp/skill.md",
                scope: "user",
                enabled: true
              }
            ],
            errors: []
          }
        ]
      }
    });
    return;
  }

  if (msg.method === "mcpServerStatus/list") {
    write({
      id: msg.id,
      result: {
        data: [
          {
            name: "shell-tool",
            tools: {},
            resources: [],
            resourceTemplates: [],
            authStatus: { kind: "connected" }
          }
        ],
        nextCursor: null
      }
    });
    return;
  }

  if (msg.method === "model/list") {
    write({
      id: msg.id,
      result: {
        data: [
          {
            id: "model-1",
            model: "openai-codex/gpt-5.3-codex-spark",
            upgrade: null,
            displayName: "GPT-5.3 Codex Spark",
            description: "Default coding model",
            supportedReasoningEfforts: [],
            defaultReasoningEffort: "medium",
            inputModalities: ["text"],
            supportsPersonality: true,
            isDefault: true
          }
        ],
        nextCursor: null
      }
    });
    return;
  }

  if (msg.method === "config/read") {
    write({
      id: msg.id,
      result: {
        config: { web_search: "live", model: "openai-codex/gpt-5.3-codex-spark" },
        origins: { web_search: { name: "user", version: "v1" } }
      }
    });
    return;
  }

  if (msg.method === "account/rateLimits/read") {
    write({
      id: msg.id,
      result: {
        rateLimits: {
          primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1800000000 },
          secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: null }
        },
        rateLimitsByLimitId: null
      }
    });
    return;
  }

  if (msg.method === "config/value/write") {
    write({
      id: msg.id,
      result: {
        status: "ok",
        version: "v1"
      }
    });
    return;
  }

  if (msg.id === "srv-approval-1" && msg.result?.decision) {
    write({
      method: "approval/ack",
      params: {
        accepted: true,
        requestId: msg.id,
        decision: msg.result.decision
      }
    });
  }
  if (msg.id === "srv-approval-2" && msg.result?.decision) {
    write({
      method: "approval/ack",
      params: {
        accepted: true,
        requestId: msg.id,
        decision: msg.result.decision
      }
    });
  }
  if (msg.id === "srv-approval-3" && msg.result?.decision) {
    write({
      method: "approval/ack",
      params: {
        accepted: true,
        requestId: msg.id,
        decision: msg.result.decision
      }
    });
  }
});
