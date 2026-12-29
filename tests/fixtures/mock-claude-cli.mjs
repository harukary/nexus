#!/usr/bin/env node

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mock-claude 0.0.0\n");
  process.exit(0);
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  if (input.trim() === "HARNESS_ENV") {
    input = JSON.stringify(Object.fromEntries(["NEXUS_CONVERSATION_ID", "NEXUS_WORKSPACE_ID", "NEXUS_BACKEND_KIND", "NEXUS_THREAD_ID", "CODEX_THREAD_ID", "OPENCODE_SESSION_ID"]
      .map((key) => [key, process.env[key] ?? null])));
  }
  const sessionIdIndex = args.indexOf("--session-id");
  const resumeIndex = args.indexOf("--resume");
  const sessionId =
    sessionIdIndex >= 0 && args[sessionIdIndex + 1]
      ? args[sessionIdIndex + 1]
      : resumeIndex >= 0 && args[resumeIndex + 1]
        ? args[resumeIndex + 1]
        : "mock-session";
  if (input.trim().startsWith("HARNESS_PERMISSIONS:")) {
    const events = JSON.parse(input.trim().slice("HARNESS_PERMISSIONS:".length));
    process.stdout.write(events.map(event => JSON.stringify({
      type: "system", subtype: "init", session_id: sessionId, ...event
    }) + "\n").join(""));
    // Keep the fixture alive until interrupted, as a native tool call would.
    setTimeout(() => process.exit(0), 10_000);
    return;
  }
  if (["AUTH_ERROR_WITH_MESSAGE", "AUTH_ERROR_WITHOUT_MESSAGE", "ASSISTANT_THEN_ERROR"].includes(input.trim())) {
    if (input.trim() !== "AUTH_ERROR_WITHOUT_MESSAGE") {
      process.stdout.write(JSON.stringify({ type: "assistant", session_id: sessionId,
        message: { role: "assistant", content: [{ type: "text", text: input.trim() === "ASSISTANT_THEN_ERROR" ? "Useful partial answer" : "Not logged in" }] }
      }) + "\n");
    }
    process.stdout.write(JSON.stringify({ type: "result", session_id: sessionId, is_error: true,
      result: input.trim() === "ASSISTANT_THEN_ERROR" ? "Tool failed" : "Not logged in" }) + "\n");
    process.exitCode = 1;
    return;
  }
  if (input.trim() === "COMPACT_BOUNDARY_TEST") {
    for (const uuid of ["first", "second"]) {
      process.stdout.write(JSON.stringify({type: "result", uuid, usage: {output_tokens: 42}}) + "\n");
    }
    process.stdout.write(JSON.stringify({
      type: "system", subtype: "compact_boundary", session_id: sessionId,
      compact_metadata: { trigger: "auto", pre_tokens: 80_000 }
    }) + "\n");
  }
  if (["claude e2e contract input","STREAM_THEN_ERROR"].includes(input.trim())) {
    const stream = (event, parent_tool_use_id) => process.stdout.write(JSON.stringify({
      type:"stream_event",session_id:sessionId,event,parent_tool_use_id
    }) + "\n");
    stream({type:"message_start",message:{id:"msg_stream",role:"assistant"}});
    stream({type:"content_block_start",index:0,content_block:{type:"text",text:""}});
    const text = input.trim() === "STREAM_THEN_ERROR" ? "Interrupted draft" : "mock claude response: claude e2e contract input";
    for (const delta of [text.slice(0,8),text.slice(8)]) stream({type:"content_block_delta",index:0,delta:{type:"text_delta",text:delta}});
    stream({type:"content_block_delta",index:0,delta:{type:"thinking_delta",thinking:"PRIVATE_THINKING"}});
    stream({type:"content_block_delta",index:0,delta:{type:"text_delta",text:"PRIVATE_CHILD"}},"agent-1");
    if (input.trim() === "STREAM_THEN_ERROR") {
      process.stdout.write(JSON.stringify({type:"result",session_id:sessionId,is_error:true,result:"Tool failed"})+"\n");
      process.exitCode=1;
      return;
    }
    stream({type:"message_stop"});
  }
  if (input.trim() === "claude e2e contract input") {
    const emit = (type, content, parent_tool_use_id) => process.stdout.write(JSON.stringify({
      type, session_id: sessionId, message: { role: type, content }, parent_tool_use_id
    }) + "\n");
    emit("assistant", [{type:"tool_use",id:"tool-1",name:"Bash",input:{command:"printf worklog-probe",unknown:"PRIVATE_COMMAND"}}]);
    emit("assistant", [{type:"tool_use",id:"agent-1",name:"Agent",input:{prompt:"PRIVATE_TASK"}}]);
    emit("assistant", [{type:"text",text:"PRIVATE_CHILD_TEXT"}],"agent-1");
    emit("user", [{type:"tool_result",tool_use_id:"tool-1",content:"worklog-probe"}]);
    emit("user", [{type:"tool_result",tool_use_id:"agent-1",is_error:true,content:"PRIVATE_FAILURE"}]);
  }
  process.stdout.write(
    JSON.stringify({
      type: "assistant",
      session_id: sessionId,
      message: {
        ...(input.trim() === "claude e2e contract input" ? {id:"msg_stream"} : {}),
        role: "assistant",
        content: [{ type: "text", text: `mock claude response: ${input.trim()}` }]
      }
    }) + "\n"
  );
  process.stdout.write(
    JSON.stringify({
      type: "result",
      session_id: sessionId,
      is_error: false,
      result: `mock claude response: ${input.trim()}`
    }) + "\n"
  );
});
