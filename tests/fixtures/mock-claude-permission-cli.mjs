// Mirrors the control protocol observed from Claude Code 2.1.354 with --permission-prompt-tool stdio.
import { createInterface } from "node:readline";

const sessionId = process.argv[process.argv.indexOf("--session-id") + 1];
const write = (value) => process.stdout.write(JSON.stringify(value) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "user") {
    write({ type: "system", subtype: "init", session_id: sessionId, permissionMode: "default" });
    write({ type: "control_request", request_id: "request-1", request: {
      subtype: "can_use_tool", tool_name: "Bash", input: { command: "touch a.txt" }, tool_use_id: "tool-1",
      permission_suggestions: [
        { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "touch a.txt" }], behavior: "allow", destination: "localSettings" },
        { type: "setMode", mode: "acceptEdits", destination: "session" }
      ] } });
  } else if (message.type === "control_response" && message.response.response.interrupt) {
    write({ type: "result", session_id: sessionId, is_error: true });
  } else if (message.type === "control_response") {
    const text = JSON.stringify(message.response.response);
    write({ type: "assistant", session_id: sessionId, message: { id: "answer", content: [{ type: "text", text }] } });
    write({ type: "result", session_id: sessionId, result: text });
  }
});
