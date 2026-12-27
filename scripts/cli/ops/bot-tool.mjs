#!/usr/bin/env node
import {pathToFileURL} from "node:url";
import {randomUUID} from "node:crypto";
import {buildGatewayEnv,loadNexusDotenv,parseArgs,requestJson,CliInputError} from "../lib/cli-common.mjs";
import {localGatewayReader,resolveThreadScope,ThreadScopeError} from "../lib/thread-scope.mjs";

export const usage = `Usage (run from a Bot's Home Thread):
  nexus bot overview
  nexus bot history [--query <text> | --before <message-id> | --message-id <id>] [--limit <1-50>]
  nexus bot models --backend <name>
  nexus bot create --name <name> --slug <slug> [--projects <id,...>] [--agents-md <text>] [--request-id <id>]   (Leader Bot only)
  nexus bot dispatch --thread-id <id> --prompt <text> [--request-id <id>]
  nexus bot dispatch --project-id <id> --title <title> --prompt <text> --backend <name> --model <model> [--request-id <id>]
  nexus bot organize --thread-id <id> --rename <title> | --archive | --resume
  nexus bot schedule list
  nexus bot schedule upsert --name <name> [--check-id <id>] [--every <seconds>] [--rule <json>] [--decision-rules <text>]
  nexus bot schedule pause|delete --check-id <id>
  nexus bot notify --message <text> [--request-id <id>]
  nexus bot ask --text <text> --options <json-array> [--thread-id <id>] [--scope once|rule_candidate]
  nexus bot ask --withdraw <ask-id>
  nexus bot profile --name <name> [--icon <icon>]
All accept --pretty. A check runs on a schedule when --every (1800 or more, up to 10 schedules) is set.
Rules: {"kind":"changed"|"always"}, {"kind":"exit_code","expected":0}, {"kind":"contains","text":""}, {"kind":"regex","pattern":""}.
history covers this Bot's chat before Home resets. Without a selector it lists recent exchanges with the user.
ask --text is at most 200 characters and each option at most 60. Put details in your reply.
ask --withdraw closes your own open question once it is answered in the chat or no longer needed.
Reuse --request-id only to retry the same input after an uncertain response.`;

const allowed = {
  overview: [], history: ["query","before","message-id","limit"], models: ["backend"], create: ["name","slug","projects","agents-md","request-id"],
  dispatch: ["thread-id","project-id","title","prompt","backend","model","request-id"],
  organize: ["thread-id","rename","archive","resume"],
  schedule: ["check-id","name","every","rule","decision-rules"],
  notify: ["message","request-id"], ask: ["text","options","thread-id","scope","withdraw"], profile: ["name","icon"]
};
const booleans = ["archive","resume","pretty"];
const invalid = message => { throw new CliInputError(message); };

function json(value, name) {
  try { return JSON.parse(value); } catch { return invalid("--" + name + " must be JSON"); }
}

/** Builds the request body without the caller identity. */
export function buildBotRequest(argv) {
  const {positional, flags} = parseArgs(argv);
  const [command, action] = positional;
  if (!Object.hasOwn(allowed, command)) invalid(usage);
  if (positional.length !== (command === "schedule" ? 2 : 1)) invalid(usage);
  for (const [key, value] of Object.entries(flags)) {
    if (key !== "pretty" && !allowed[command].includes(key)) invalid("Unknown flag: --" + key);
    if (booleans.includes(key) ? !["true","false"].includes(value) : value === "true") invalid("Invalid --" + key);
  }
  const need = (...keys) => { for (const key of keys) if (!flags[key]?.trim()) invalid("bot " + command + " requires --" + key); };
  const optional = (flag, key = flag) => flags[flag] === undefined ? {} : {[key]: flags[flag]};
  const requestId = () => flags["request-id"] ?? randomUUID();
  let body = {};
  if (command === "models") {
    need("backend");
    return {endpoint:"/api/conversations/models?backend="+encodeURIComponent(flags.backend),body,pretty:flags.pretty==="true"};
  }
  if (command === "history") {
    if (["query","before","message-id"].filter(key => flags[key] !== undefined).length > 1) invalid("Choose one of --query, --before or --message-id");
    for (const key of ["before","message-id","limit"]) if (flags[key] !== undefined && !/^[1-9]\d*$/.test(flags[key])) invalid("--" + key + " requires a positive integer");
    body = {...optional("query"), ...(flags.before ? {before: Number(flags.before)} : {}),
      ...(flags["message-id"] ? {messageId: Number(flags["message-id"])} : {}), ...(flags.limit ? {limit: Number(flags.limit)} : {})};
  } else if (command === "create") {
    need("name","slug");
    body = {requestId: requestId(), name: flags.name, slug: flags.slug, ...optional("agents-md","agentsMd"),
      ...(flags.projects === undefined ? {} : {projectIds: flags.projects.split(",").map(id => id.trim()).filter(Boolean)})};
  } else if (command === "dispatch") {
    need("prompt");
    if (flags["thread-id"]) {
      if (["project-id","title","backend","model"].some(key => flags[key] !== undefined))
        invalid("--thread-id cannot be combined with --project-id, --title, --backend or --model");
    } else need("project-id","title","backend","model");
    body = {requestId: requestId(), prompt: flags.prompt, ...optional("thread-id","threadId"), ...optional("project-id","projectId"),
      ...optional("title"), ...optional("backend"), ...optional("model")};
  } else if (command === "organize") {
    need("thread-id");
    const archive = flags.archive === "true", resume = flags.resume === "true";
    if ([flags.rename !== undefined, archive, resume].filter(Boolean).length !== 1) invalid("Choose one of --rename, --archive or --resume");
    body = {threadId: flags["thread-id"], ...optional("rename"), ...(archive ? {archive} : {}), ...(resume ? {resume} : {})};
  } else if (command === "schedule") {
    if (!["list","upsert","pause","delete"].includes(action)) invalid(usage);
    if (action !== "upsert" && ["name","every","rule","decision-rules"].some(key => flags[key] !== undefined))
      invalid("Only schedule upsert accepts a definition");
    if (action === "upsert") need("name");
    if (action === "pause" || action === "delete") need("check-id");
    if (action === "list" && flags["check-id"] !== undefined) invalid("schedule list accepts no --check-id");
    if (flags.every !== undefined && !/^\d+$/.test(flags.every)) invalid("--every requires seconds");
    body = {action, ...optional("check-id","checkId"), ...optional("name"), ...optional("decision-rules","decisionRules"),
      ...(flags.every === undefined ? {} : {everySec: Number(flags.every)}),
      ...(flags.rule === undefined ? {} : {rule: json(flags.rule, "rule")})};
  } else if (command === "notify") {
    need("message");
    body = {requestId: requestId(), message: flags.message};
  } else if (command === "ask" && flags.withdraw !== undefined) {
    need("withdraw");
    if (["text","options","thread-id","scope"].some(key => flags[key] !== undefined)) invalid("--withdraw cannot be combined with other flags");
    return {endpoint: "/api/bots/agent/ask-withdraw", body: {askId: flags.withdraw}, pretty: flags.pretty === "true"};
  } else if (command === "ask") {
    need("text","options");
    const options = json(flags.options, "options");
    if (!Array.isArray(options) || !options.length || options.some(item => typeof item !== "string" || !item.trim()))
      invalid("--options must be a non-empty JSON array of strings");
    if (flags.text.trim().length > 200) invalid("--text must be at most 200 characters. Ask in one or two short sentences and put the details in your reply");
    if (options.length > 10 || options.some(item => item.trim().length > 60)) invalid("--options takes at most 10 labels of 60 characters each");
    if (flags.scope !== undefined && !["once","rule_candidate"].includes(flags.scope)) invalid("--scope must be once or rule_candidate");
    body = {text: flags.text, options, ...optional("thread-id","threadId"), ...optional("scope")};
  } else if (command === "profile") {
    need("name");
    body = {name: flags.name, ...optional("icon")};
  }
  return {endpoint: "/api/bots/agent/" + command, body, pretty: flags.pretty === "true"};
}

export const hostUsage = `Usage:
  nexusctl bot emit <bot-id> --source-key <key> --payload <text|json> [--check-id <id>] [--pretty]
Reuse --source-key to retry: an evaluated event is never applied twice.`;

/** Host command: the Bot is named explicitly, no Thread identity is involved. */
export function buildBotEmitRequest(argv) {
  const {positional, flags} = parseArgs(argv);
  const [command, botId] = positional;
  if (command !== "emit" || positional.length !== 2) invalid(hostUsage);
  for (const [key, value] of Object.entries(flags)) {
    if (!["source-key","payload","check-id","pretty"].includes(key)) invalid("Unknown flag: --" + key);
    if (key !== "pretty" && value === "true") invalid("Invalid --" + key);
  }
  if (!flags["source-key"]?.trim() || !flags.payload) invalid("bot emit requires --source-key and --payload");
  let payload = flags.payload;
  try {
    const parsed = JSON.parse(payload);
    if (parsed && typeof parsed === "object") payload = parsed;
  } catch { /* Plain text. */ }
  return {endpoint: "/api/bots/" + encodeURIComponent(botId) + "/events", pretty: flags.pretty === "true",
    body: {sourceKey: flags["source-key"], payload, ...(flags["check-id"] ? {checkId: flags["check-id"]} : {})}};
}

async function host(argv) {
  if (!argv.length || argv.includes("--help") || argv[0] === "help") {
    console.log(hostUsage);
    return;
  }
  const {endpoint, body, pretty} = buildBotEmitRequest(argv);
  const env = buildGatewayEnv(loadNexusDotenv().dotenv, {localOnly: true});
  const result = await requestJson({method: "POST", endpoint, env, body, timeoutMs: 120_000});
  console.log(JSON.stringify(result, null, pretty ? 2 : undefined));
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "host") return host(argv.slice(1));
  if (!argv.length || argv.includes("--help") || argv[0] === "help") {
    console.log(usage);
    return;
  }
  const {endpoint, body, pretty} = buildBotRequest(argv);
  const env = buildGatewayEnv(loadNexusDotenv().dotenv, {localOnly: true});
  const scope = await resolveThreadScope({lookup: localGatewayReader(undefined, () => env), compact: true});
  if (argv[0] === "models") {
    await requestJson({method:"POST",endpoint:"/api/bots/agent/overview",env,body:{conversationId:scope.conversationId}});
    const catalog=await requestJson({method:"GET",endpoint,env});
    console.log(JSON.stringify({backend:catalog.backend,models:catalog.data.map(({model,isDefault})=>({model,isDefault}))},null,pretty?2:undefined));
    return;
  }
  if (body.requestId) console.error(JSON.stringify({requestId: body.requestId}));
  const result = await requestJson({method: "POST", endpoint, env,
    body: {conversationId: scope.conversationId, ...body}, timeoutMs: 120_000});
  console.log(JSON.stringify(result, null, pretty ? 2 : undefined));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch(error => {
    console.error(error instanceof ThreadScopeError ? JSON.stringify({error: "THREAD_" + error.code, message: error.message})
      : error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof CliInputError ? 2 : 1;
  });
}
