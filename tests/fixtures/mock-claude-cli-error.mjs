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
  const resumeIndex = args.indexOf("--resume");
  const sessionId = resumeIndex >= 0 && args[resumeIndex + 1] ? args[resumeIndex + 1] : "missing-session";
  process.stderr.write(`No conversation found with session ID: ${sessionId}\n`);
  process.stdout.write(
    JSON.stringify({
      type: "result",
      session_id: sessionId,
      is_error: true
    }) + "\n"
  );
  process.exit(1);
});
