#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {randomUUID} from "node:crypto";
import {buildGatewayEnv,loadNexusDotenv,parseArgs,requestJson,CliInputError} from "../lib/cli-common.mjs";
import {localGatewayReader,resolveThreadScope,ThreadScopeError} from "../lib/thread-scope.mjs";

export const usage = `Usage (run from a Bot's Home Thread):
  nexus bot overview
  nexus bot send --to <id-or-slug> [--kind info|question|handoff] [--subject <text>] (--message <text> | --stdin) [--request-id <id>]
  nexus bot reply --to-message <id> (--message <text> | --stdin) [--request-id <id>]
  nexus bot message-status --id <id>
  nexus bot routes list
  nexus bot routes allow --from <bot> --to <bot> --kinds <csv> [--allow-reply] --expected-revision <n> [--dry-run] [--request-id <id>]
  nexus bot routes deny --from <bot> --to <bot> --expected-revision <n> [--dry-run] [--request-id <id>]
  nexus bot routes replace --stdin --expected-revision <n> [--dry-run] [--request-id <id>]
  nexus bot history [--query <text> | --before <message-id> | --message-id <id>] [--limit <1-50>]
  nexus bot models --backend <name>
  nexus bot create --name <name> --slug <slug> [--projects <id,...>] [--agents-md <text>] [--request-id <id>]
  nexus bot dispatch --thread-id <id> (--prompt <text> | --prompt-file <path> | --stdin) [--request-id <id>]
  nexus bot dispatch --project-id <id> --title <title> (--prompt <text> | --prompt-file <path> | --stdin) --backend <name> --model <model> [--reasoning-effort <effort>] [--request-id <id>]
  nexus bot organize --thread-id <id> --rename <title> | --archive | --resume
  nexus bot automation list [--summary]
  nexus bot automation create --name <name> (--prompt <text> | --prompt-file <path> | --stdin) (--every <seconds> | --at <iso-or-ms> | --hourly <min> | --daily <HH:MM> | --weekly <0-6>@<HH:MM>) [--tz <iana>] [--watch <command> | --watch-file <path> [--decision <prompt> | --decision-file <path>]] [--delete-after-run] [--summary]
  nexus bot automation update --id <automation-id> [--name <name>] [--prompt <text> | --prompt-file <path> | --stdin] [--every ... | --at ... | --hourly ... | --daily ... | --weekly ...] [--tz <iana>] [--delete-after-run]
  nexus bot automation pause|resume|delete --id <automation-id>
  nexus bot notify --message <text> (--topic-key <key> | --thread-id <id>) [--request-id <id>]
  nexus bot ask --text <text> (--options <json-array> | --option <text> [--option <text>...]) (--topic-key <key> | --thread-id <id>) [--scope once|rule_candidate]
  nexus bot ask --withdraw <notice-id>
  nexus bot profile [--bot <id-or-slug>] --name <name> [--icon <icon>]
All accept --pretty.
New work can set --reasoning-effort to a value listed by bot models. Reused work keeps its settings.
Bot Automations run in this Bot's Home via the canonical Automation engine (up to 10; --every must be 1800s or more).
history covers this Bot's chat before Home resets. Without a selector it lists recent exchanges with the user.
ask --text is at most 200 characters and each option at most 60. Put details in your reply.
notify and ask need a stable topic (--thread-id defaults it to thread:<id>). An unread report on a topic is updated in place,
a waiting question blocks further notices on it, and a topic the user closes is refused for 7 days.
ask --withdraw closes your own open notice once it is settled in the chat or no longer needed.
--watch wakes you only when that command's output changes. --decision also asks the Host's Decision Model whether
that change is worth waking you; without a registered API key the change check alone decides. Both are set on create.
Prefer --prompt-file, --watch-file, --decision-file or --stdin for long or shell-sensitive text (quotes, $(), ?).
While your reports go unread, clock-only repeats rest.
Reuse --request-id only to retry the same input after an uncertain response.
All Bots share flat permissions: create or rename other Bots only on explicit user request, never from autonomous wakes.
overview includes only lightweight metadata for other Bots; never directly access another Bot's memory, chat, or data.`;

const allowed = {
  send: ["to","kind","subject","message","stdin","request-id"],
  reply: ["to-message","message","stdin","request-id"], "message-status": ["id"],
  routes: ["from","to","kinds","allow-reply","expected-revision","stdin","dry-run","request-id"],
  overview: [], history: ["query","before","message-id","limit"], models: ["backend"], create: ["name","slug","projects","agents-md","request-id"],
  dispatch: ["thread-id","project-id","title","prompt","prompt-file","stdin","backend","model","reasoning-effort","request-id"],
  organize: ["thread-id","rename","archive","resume"],
  automation: ["id","name","prompt","prompt-file","stdin","every","at","hourly","daily","weekly","tz","watch","watch-file","decision","decision-file","delete-after-run","summary"],
  notify: ["message","thread-id","topic-key","request-id"], ask: ["text","options","option","thread-id","topic-key","scope","withdraw"], profile: ["bot","name","icon"]
};
const booleans = ["allow-reply","dry-run","archive","resume","delete-after-run","pretty","stdin","summary"];
const invalid = message => { throw new CliInputError(message); };

function json(value, name) {
  try { return JSON.parse(value); } catch { return invalid("--" + name + " must be JSON"); }
}

function readTextFile(filePath, flag) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath === "true") invalid("--" + flag + " requires a file path");
  const resolved = path.resolve(process.env.NEXUS_CALLER_CWD ?? process.cwd(), filePath);
  try { return fs.readFileSync(resolved, "utf8"); }
  catch (error) { return invalid("--" + flag + " could not read file: " + (error instanceof Error ? error.message : String(error))); }
}

function resolvePrompt(flags, command, required) {
  const stdin = flags.stdin === "true";
  const count = [flags.prompt !== undefined, flags["prompt-file"] !== undefined, stdin].filter(Boolean).length;
  if (count > 1) invalid("Choose only one of --prompt, --prompt-file or --stdin");
  if (!count) {
    if (required) invalid("bot " + command + " requires --prompt, --prompt-file or --stdin");
    return undefined;
  }
  const value = flags.prompt !== undefined ? flags.prompt
    : flags["prompt-file"] !== undefined ? readTextFile(flags["prompt-file"], "prompt-file")
      : fs.readFileSync(0, "utf8");
  if (!value?.trim()) invalid("bot " + command + " requires a non-empty prompt");
  return value;
}

function resolveOptionalText(flags, directFlag, fileFlag, { trim = false } = {}) {
  const hasDirect = flags[directFlag] !== undefined;
  const hasFile = flags[fileFlag] !== undefined;
  if (hasDirect && hasFile) invalid("Choose only one of --" + directFlag + " or --" + fileFlag);
  if (!hasDirect && !hasFile) return undefined;
  const raw = hasDirect ? flags[directFlag] : readTextFile(flags[fileFlag], fileFlag);
  if (!raw?.trim()) invalid("bot automation requires a non-empty --" + (hasDirect ? directFlag : fileFlag));
  return trim ? raw.trim() : raw;
}

export function summarizeBotAutomation(item) {
  if (!item || typeof item !== "object") return item;
  return {
    id: item.id,
    name: item.name,
    enabled: item.enabled,
    ...(item.disabledBy ? { disabledBy: item.disabledBy } : {}),
    trigger: item.trigger?.kind === "event"
      ? { kind: "event", event: item.trigger.event }
      : item.trigger?.schedule,
    ...(item.watch ? { watch: item.watch } : {}),
    ...(item.decision ? { decision: item.decision } : {}),
    ...(item.running ? { running: true } : {}),
    ...(item.nextRunAtMs != null ? { nextRunAtMs: item.nextRunAtMs } : {}),
    ...(item.lastStatus ? { lastStatus: item.lastStatus } : {}),
    ...(item.lastError ? { lastError: item.lastError } : {})
  };
}

export function summarizeBotAutomationResponse(result) {
  if (Array.isArray(result?.automations)) {
    return { ...result, automations: result.automations.map(summarizeBotAutomation) };
  }
  if (result?.automation) {
    return { ...result, automation: summarizeBotAutomation(result.automation) };
  }
  return result;
}

function parseScheduleFlags(flags) {
  const kinds = ["every","at","hourly","daily","weekly"].filter(key => flags[key] !== undefined);
  if (!kinds.length) return undefined;
  if (kinds.length > 1) invalid("Choose only one of --every, --at, --hourly, --daily or --weekly");
  const tz = flags.tz?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  if (flags.every !== undefined) {
    if (!/^\d+$/.test(flags.every)) invalid("--every requires seconds");
    return {kind: "every", everySec: Number(flags.every)};
  }
  if (flags.at !== undefined) {
    const ms = /^\d+$/.test(flags.at) ? Number(flags.at) : Date.parse(flags.at);
    if (!Number.isFinite(ms) || ms <= 0) invalid("--at requires an ISO timestamp or epoch milliseconds");
    return {kind: "at", atMs: Math.trunc(ms)};
  }
  if (flags.hourly !== undefined) {
    if (!/^\d+$/.test(flags.hourly) || Number(flags.hourly) > 59) invalid("--hourly requires minute 0-59");
    return {kind: "hourly", minute: Number(flags.hourly), timeZone: tz};
  }
  if (flags.daily !== undefined) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(flags.daily);
    const hour = Number(match?.[1]), minute = Number(match?.[2]);
    if (!match || hour > 23 || minute > 59) invalid("--daily requires HH:MM (24-hour)");
    return {kind: "daily", hour, minute, timeZone: tz};
  }
  const match = /^([0-6])@(\d{1,2}):(\d{2})$/.exec(flags.weekly);
  const weekday = Number(match?.[1]), hour = Number(match?.[2]), minute = Number(match?.[3]);
  if (!match || hour > 23 || minute > 59) invalid("--weekly requires <0-6>@HH:MM (0=Sun)");
  return {kind: "weekly", weekday, hour, minute, timeZone: tz};
}

/** Builds the request body without the caller identity. */
export function buildBotRequest(argv) {
  const {positional, flags} = parseArgs(argv, {booleans, multiple: ["option"]});
  const [command, action] = positional;
  if (!Object.hasOwn(allowed, command)) invalid(usage);
  if (positional.length !== (["automation","routes"].includes(command) ? 2 : 1)) invalid(usage);
  for (const [key, value] of Object.entries(flags)) {
    if (key !== "pretty" && !allowed[command].includes(key)) invalid("Unknown flag: --" + key);
    if (key === "option") continue;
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
  if (command === "routes") {
    if (!["list","allow","deny","replace"].includes(action)) invalid(usage);
    const keys = action === "replace" ? ["stdin"] : action === "allow" ? ["from","to","kinds","allow-reply"] : ["from","to"];
    if (Object.keys(flags).some(k => k !== "pretty" && (action === "list" ||
        ![...keys,"expected-revision","request-id","dry-run"].includes(k)))) invalid("Unexpected route flag");
    if (action !== "list") {
      if (!/^\d+$/.test(flags["expected-revision"])) invalid("Expected a revision number");
      if (action === "replace") {
        if (flags.stdin !== "true") invalid("replace requires --stdin");
        body = json(fs.readFileSync(0,"utf8"),"stdin");
        if (!Array.isArray(body?.routes) || Object.keys(body).some(k => !["routes","enabled","defaultAction"].includes(k)))
          invalid("Expected a routes document");
      } else {
        need("from","to");
        body = {from: flags.from, to: flags.to};
        if (action === "allow") {
          need("kinds");
          body.kinds = flags.kinds.split(",").map(s => s.trim());
          body.allowReply = flags["allow-reply"] === "true";
        }
      }
      Object.assign(body,{action,expectedRevision:Number(flags["expected-revision"]),requestId:requestId(),dryRun:flags["dry-run"] === "true"});
    }
    return {endpoint: "/api/bots/agent/routes/" + (action === "list" ? "list" : "update"), body, pretty: flags.pretty === "true"};
  }
  if (command === "send" || command === "reply") {
    if ((flags.message !== undefined) === (flags.stdin === "true")) invalid("Choose --message or --stdin");
    const text = flags.message ?? fs.readFileSync(0,"utf8");
    if (!text.trim() || Buffer.byteLength(text) > 4096) invalid("Expected 1 to 4096 UTF-8 bytes");
    body = {text,requestId:requestId()};
    if (command === "send") {
      need("to");
      body.kind = flags.kind ?? "info";
      if (!["info","question","handoff"].includes(body.kind)) invalid("Unknown kind");
      if (body.kind !== "info" || flags.subject !== undefined) need("subject");
      if ([...flags.subject ?? ""].length > 120) invalid("Subject exceeds 120 characters");
      Object.assign(body,{to:flags.to,...optional("subject")});
    } else {
      need("to-message");
      body.inReplyTo = flags["to-message"];
    }
  } else if (command === "message-status") {
    need("id");
    body.messageId = flags.id;
  } else if (command === "history") {
    if (["query","before","message-id"].filter(key => flags[key] !== undefined).length > 1) invalid("Choose one of --query, --before or --message-id");
    for (const key of ["before","message-id","limit"]) if (flags[key] !== undefined && !/^[1-9]\d*$/.test(flags[key])) invalid("--" + key + " requires a positive integer");
    body = {...optional("query"), ...(flags.before ? {before: Number(flags.before)} : {}),
      ...(flags["message-id"] ? {messageId: Number(flags["message-id"])} : {}), ...(flags.limit ? {limit: Number(flags.limit)} : {})};
  } else if (command === "create") {
    need("name","slug");
    body = {requestId: requestId(), name: flags.name, slug: flags.slug, ...optional("agents-md","agentsMd"),
      ...(flags.projects === undefined ? {} : {projectIds: flags.projects.split(",").map(id => id.trim()).filter(Boolean)})};
  } else if (command === "dispatch") {
    const prompt = resolvePrompt(flags, command, true);
    if (flags["thread-id"]) {
      if (["project-id","title","backend","model","reasoning-effort"].some(key => flags[key] !== undefined))
        invalid("--thread-id cannot be combined with --project-id, --title, --backend, --model or --reasoning-effort");
    } else {
      need("project-id","title","backend","model");
      if (flags["reasoning-effort"] !== undefined) need("reasoning-effort");
    }
    body = {requestId: requestId(), prompt, ...optional("thread-id","threadId"), ...optional("project-id","projectId"),
      ...optional("title"), ...optional("backend"), ...optional("model"), ...optional("reasoning-effort","reasoningEffort")};
  } else if (command === "organize") {
    need("thread-id");
    const archive = flags.archive === "true", resume = flags.resume === "true";
    if ([flags.rename !== undefined, archive, resume].filter(Boolean).length !== 1) invalid("Choose one of --rename, --archive or --resume");
    body = {threadId: flags["thread-id"], ...optional("rename"), ...(archive ? {archive} : {}), ...(resume ? {resume} : {})};
  } else if (command === "automation") {
    if (!["list","create","update","pause","resume","delete"].includes(action)) invalid(usage);
    const editFlags = ["name","prompt","prompt-file","stdin","every","at","hourly","daily","weekly","tz","watch","watch-file","decision","decision-file","delete-after-run"];
    if (!["create","update"].includes(action) && editFlags.some(key => flags[key] !== undefined))
      invalid("Only automation create and update accept definition flags");
    if (action === "list" && flags.id !== undefined) invalid("automation list accepts no --id");
    if (action === "create") {
      if (flags.id !== undefined) invalid("automation create accepts no --id");
      need("name");
      const prompt = resolvePrompt(flags, command, true);
      const schedule = parseScheduleFlags(flags);
      if (!schedule) invalid("automation create requires a schedule (--every, --at, --hourly, --daily or --weekly)");
      const watch = resolveOptionalText(flags, "watch", "watch-file", {trim: true});
      const decision = resolveOptionalText(flags, "decision", "decision-file", {trim: true});
      if (decision !== undefined && watch === undefined) invalid("--decision requires --watch");
      body = {action, name: flags.name, prompt, schedule,
        ...(watch !== undefined ? {watch} : {}),
        ...(decision !== undefined ? {decision} : {}),
        ...(flags["delete-after-run"] !== undefined ? {deleteAfterRun: flags["delete-after-run"] === "true"} : {})};
    } else if (action === "update") {
      need("id");
      for (const key of ["watch","watch-file","decision","decision-file"])
        if (flags[key] !== undefined) invalid("--" + key + " is set on create; delete and create the Automation to change it");
      const prompt = resolvePrompt(flags, command, false);
      const schedule = parseScheduleFlags(flags);
      if (flags.name === undefined && prompt === undefined && !schedule && flags["delete-after-run"] === undefined)
        invalid("automation update requires at least one of --name, --prompt, schedule flags or --delete-after-run");
      body = {action, automationId: flags.id, ...optional("name"),
        ...(prompt !== undefined ? {prompt} : {}),
        ...(schedule ? {schedule} : {}),
        ...(flags["delete-after-run"] !== undefined ? {deleteAfterRun: flags["delete-after-run"] === "true"} : {})};
    } else if (action === "pause" || action === "resume" || action === "delete") {
      need("id");
      body = {action, automationId: flags.id};
    } else {
      body = {action};
    }
  } else if (command === "notify") {
    need("message");
    if (!flags["thread-id"] && !flags["topic-key"]) invalid("bot notify requires --topic-key or --thread-id");
    body = {requestId: requestId(), message: flags.message, ...optional("thread-id","threadId"), ...optional("topic-key","topicKey")};
  } else if (command === "ask" && flags.withdraw !== undefined) {
    need("withdraw");
    if (["text","options","option","thread-id","topic-key","scope"].some(key => flags[key] !== undefined)) invalid("--withdraw cannot be combined with other flags");
    return {endpoint: "/api/bots/agent/ask-withdraw", body: {askId: flags.withdraw}, pretty: flags.pretty === "true"};
  } else if (command === "ask") {
    need("text");
    if (!flags["thread-id"] && !flags["topic-key"]) invalid("bot ask requires --topic-key or --thread-id");
    const hasOptions = flags.options !== undefined;
    const hasOption = flags.option !== undefined;
    if (hasOptions === hasOption) invalid("bot ask requires either --options <json-array> or --option <text>");
    const options = hasOptions ? json(flags.options, "options") : flags.option;
    if (!Array.isArray(options) || !options.length || options.some(item => typeof item !== "string" || !item.trim()))
      invalid(hasOptions ? "--options must be a non-empty JSON array of strings" : "--option requires a non-empty value");
    if (flags.text.trim().length > 200) invalid("--text must be at most 200 characters. Ask in one or two short sentences and put the details in your reply");
    if (options.length > 10 || options.some(item => item.trim().length > 60)) invalid("--options takes at most 10 labels of 60 characters each");
    if (flags.scope !== undefined && !["once","rule_candidate"].includes(flags.scope)) invalid("--scope must be once or rule_candidate");
    body = {text: flags.text, options, ...optional("thread-id","threadId"), ...optional("topic-key","topicKey"), ...optional("scope")};
  } else if (command === "profile") {
    need("name");
    body = {name: flags.name, ...optional("bot","target"), ...optional("icon")};
  }
  return {endpoint: "/api/bots/agent/" + command, body, pretty: flags.pretty === "true", ...(flags.summary === "true" ? {summary: true} : {})};
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes("--help") || argv[0] === "help") {
    console.log(usage);
    return;
  }
  const {endpoint, body, pretty, summary} = buildBotRequest(argv);
  const env = buildGatewayEnv(loadNexusDotenv().dotenv, {localOnly: true});
  const scope = await resolveThreadScope({lookup: localGatewayReader(undefined, () => env), compact: true});
  if (argv[0] === "models") {
    await requestJson({method:"POST",endpoint:"/api/bots/agent/overview",env,body:{conversationId:scope.conversationId}});
    const catalog=await requestJson({method:"GET",endpoint,env});
    console.log(JSON.stringify({backend:catalog.backend,models:catalog.data.map(({model,isDefault,reasoningEfforts})=>({
      model,isDefault,reasoningEfforts:(reasoningEfforts ?? []).map(entry=>entry.reasoningEffort)
    }))},null,pretty?2:undefined));
    return;
  }
  if (body.requestId) console.error(JSON.stringify({requestId: body.requestId}));
  const result = await requestJson({method: "POST", endpoint, env,
    body: {conversationId: scope.conversationId, ...body}, timeoutMs: 120_000});
  const output = summary ? summarizeBotAutomationResponse(result) : result;
  console.log(JSON.stringify(output, null, pretty ? 2 : undefined));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch(error => {
    console.error(error instanceof ThreadScopeError ? JSON.stringify({error: "THREAD_" + error.code, message: error.message})
      : error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof CliInputError ? 2 : 1;
  });
}
