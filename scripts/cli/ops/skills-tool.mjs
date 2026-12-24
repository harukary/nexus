#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { buildGatewayEnv, fail, loadNexusDotenv, parseArgs, requestJson } from "../lib/cli-common.mjs";

function usage() {
  console.log(`Usage:
  nexusctl skills list [--cwd <path>] [--force-reload true|false] [--full] [--pretty]
  nexusctl skills reload [--cwd <path>] [--full] [--pretty]
  nexusctl skills audit [--cwd <path>] [--strict true|false] [--full] [--pretty]
  nexusctl skills set <name> <auto|manual|disabled> [--expected-revision REV] [--pretty]
  nexusctl skills enable|disable <name> [--expected-revision REV] [--pretty]
  nexusctl skills install <repository|local-path> [--path <subdirectory>] [--skill <name[,name...]>|--all] [--pretty]
  nexusctl skills update <name> [--preview] [--pretty]
  nexusctl skills uninstall <name> --confirm true [--pretty]

Meaning:
  list    Read the backend runtime Skill list. Runtime scope and source origin are separate fields.
  reload  Publish Context and report backend-specific runtime verification. --backend selects the backend.
  audit   Validate common/private/project structure, common/private content, Context parity, backend load errors, origins, unmanaged Skills, and repo-local shadowing.

Defaults:
  --cwd defaults to the current working directory

Environment:
  GATEWAY_AUTH_TOKEN (required)
  NEXUS_BASE_URL (default: http://127.0.0.1:${process.env.GATEWAY_PORT ?? "18889"})
`);
}

function flagEnabled(flags, name) {
  return String(flags[name] ?? "").trim().toLowerCase() === "true";
}

function printJson(value, flags, compactValue = value) {
  const full = flagEnabled(flags, "full") || flagEnabled(flags, "json");
  console.log(JSON.stringify(full ? value : compactValue, null, flagEnabled(flags, "pretty") ? 2 : 0));
}

function compactSkill(skill) {
  const compact = {};
  for (const key of ["name", "scope", "origin", "path"]) {
    if (skill?.[key] !== undefined && skill?.[key] !== null && skill[key] !== "") compact[key] = skill[key];
  }
  return compact;
}

function compactRuntime(runtime) {
  const unmanaged = runtime.unmanaged.map((skill) => skill.name);
  const shadows = runtime.shadows.map((shadow) => ({ name: shadow.name, origins: shadow.origins }));
  return {
    originCounts: runtime.originCounts,
    scopeCounts: runtime.scopeCounts,
    unmanagedCount: unmanaged.length,
    ...(unmanaged.length > 0 ? { unmanaged: unmanaged.slice(0, 100) } : {}),
    ...(unmanaged.length > 100 ? { unmanagedTruncated: true } : {}),
    shadowCount: shadows.length,
    ...(shadows.length > 0 ? { shadows: shadows.slice(0, 100) } : {}),
    ...(shadows.length > 100 ? { shadowsTruncated: true } : {})
  };
}

function compactPublish(publish) {
  if (!publish || typeof publish !== "object" || Array.isArray(publish)) return publish;
  const compact = {};
  if (publish.composition && typeof publish.composition === "object") {
    const composition = publish.composition;
    const disabledSkills = Array.isArray(composition.disabledSkills) ? composition.disabledSkills : [];
    compact.composition = {
      commonSkills: composition.commonSkills,
      userSkills: composition.userSkills,
      commonPromptsFiles: composition.commonPromptsFiles,
      userPromptsFiles: composition.userPromptsFiles,
      disabledSkills: disabledSkills.slice(0, 20),
      ...(disabledSkills.length > 20 ? { disabledSkillCount: disabledSkills.length, disabledSkillsTruncated: true } : {})
    };
  }
  if (publish.originManifest && typeof publish.originManifest === "object") {
    compact.originManifest = {
      commonSkills: publish.originManifest.commonSkills,
      privateUserSkills: publish.originManifest.privateUserSkills,
      commonPrompts: publish.originManifest.commonPrompts,
      privateUserPrompts: publish.originManifest.privateUserPrompts
    };
  }
  for (const key of ["codex", "claude", "opencode"]) {
    const client = publish[key];
    if (client && typeof client === "object") {
      compact[key] = client;
    }
  }
  if (Array.isArray(publish.removedLegacySurfaces)) {
    compact.removedLegacySurfaceCount = publish.removedLegacySurfaces.length;
  }
  return Object.keys(compact).length > 0 ? compact : publish;
}

function compactMessages(values, limit = 20) {
  const output = values.slice(0, limit).map((value) => {
    const text = String(value);
    return text.length <= 320 ? value : `${text.slice(0, 320)}…`;
  });
  return output.length === values.length ? output : { values: output, omitted: values.length - output.length };
}

const { dotenv, nexusHome } = loadNexusDotenv();
const env = buildGatewayEnv(dotenv);
const callerCwd = process.env.NEXUS_CALLER_CWD?.trim() || process.cwd();

async function request(method, endpoint, body, timeoutMs) {
  return requestJson({ method, endpoint, env, ...(body===undefined?{}:{body}), ...(timeoutMs===undefined?{}:{timeoutMs}) });
}

async function setMode(command,positional,flags){
  const mode=command==="set"?positional[2]:command==="enable"?"auto":"disabled";
  const name=positional[1];
  if(positional.length!==(command==="set"?3:2)||!name||!["auto","manual","disabled"].includes(mode)||
     Object.keys(flags).some(key=>!["expected-revision","pretty","full"].includes(key)))
    throw new Error("Select one managed shared Skill and mode; use nexusctl skills --help.");
  const observed=await request("GET","/api/context/shared");
  const matches=observed.skills.items.filter(item=>item.name===name);
  if(matches.length!==1||matches[0].problem)throw new Error("managed_skill_missing_or_ambiguous");
  const selected=matches[0];
  if(flags["expected-revision"]!==undefined&&flags["expected-revision"]!==observed.skills.revision)
    throw new Error("shared_context_revision_conflict");
  const response=await request("PATCH","/api/context/shared/skills/"+encodeURIComponent(selected.packageId),
    {expectedRevision:observed.skills.revision,mode},60000);
  const current=response.current.skills.items.find(item=>item.packageId===selected.packageId);
  const summary={name,packageId:selected.packageId,mode:current?.mode??null,
    revision:response.current.skills.revision,lifecycle:response.lifecycle};
  printJson(response,flags,summary);
  if(current?.mode!==mode||!response.lifecycle.saved||!response.lifecycle.published||
    Object.values(response.lifecycle.runtime).some(result=>result.status==="failed"))process.exitCode=1;
}

const externalEndpoint="/api/context/shared/skills/external";
async function externalCommand(command,positional,flags){
  if(positional.length!==2)throw new Error("Select exactly one source or installed Skill.");
  const input=positional[1];
  const allowed=command==="install"?["path","skill","all","local","pretty","full","json"]:command==="update"?["preview","pretty","full","json"]:["confirm","pretty","full","json"];
  if(Object.keys(flags).some(key=>!allowed.includes(key)))throw new Error("Unknown external Skill option.");
  const catalog=await request("GET","/api/context/shared");
  if(command==="uninstall"){
    if(!flagEnabled(flags,"confirm"))throw new Error("Use --confirm true to uninstall an installed Skill.");
    const outcome=await request("POST",externalEndpoint+"/uninstall",{name:input,expectedRevision:catalog.skills.revision,confirm:true},120000);
    printJson(outcome,flags,{names:outcome.names,context:outcome.context});
    if(!outcome.context.published||Object.values(outcome.context.runtime).some(value=>value.status==="failed"))process.exitCode=1;
    return;
  }
  const existing=command==="update"?catalog.skills.items.find(item=>item.name===input&&item.installed):null;
  if(command==="update"&&!existing)throw new Error("installed_skill_not_found");
  let source;
  if(existing)source=existing.installed.source;
  else{
    const local=flagEnabled(flags,"local")||input.startsWith("/")||input.startsWith(".")||input.startsWith("~")||existsSync(path.resolve(callerCwd,input));
    source={kind:local?"local":"git",location:local&&!input.startsWith("~")?path.resolve(callerCwd,input):input,directory:flags.path??""};
  }
  const preview=await request("POST",externalEndpoint+"/preview",source,120000);
  if(command==="install"&&!flags.skill&&!flagEnabled(flags,"all")){
    printJson(preview,flags);
    return;
  }
  if(command==="install"&&flags.skill&&flagEnabled(flags,"all"))throw new Error("Use --skill or --all, not both.");
  const requested=existing?[existing.name]:flags.skill?String(flags.skill).split(",").map(s=>s.trim()):preview.items.map(item=>item.name);
  if(!requested.length||new Set(requested).size!==requested.length)throw new Error("skill_selection_invalid");
  if(command==="install"&&flagEnabled(flags,"all")&&preview.rejected.length)throw new Error("Some packages were rejected; choose valid Skills explicitly.");
  const selections=requested.map(name=>{
    const items=preview.items.filter(item=>item.name===name&&(!existing||item.path===existing.installed.path));
    if(items.length!==1)throw new Error("skill_missing_or_ambiguous: "+name);
    const {name:skillName,path:packagePath,digest}=items[0];
    return {name:skillName,path:packagePath,digest};
  });
  const changes=existing?{before:existing.installed,after:{source:preview.source,commit:preview.commit,digest:selections[0].digest,path:selections[0].path}}:null;
  if(command==="update"&&flagEnabled(flags,"preview")){
    printJson(changes,flags);
    return;
  }
  const outcome=await request("POST",externalEndpoint+"/apply",{source:preview.source,commit:preview.commit,selections,
    expectedRevision:catalog.skills.revision,...(existing?{updateName:existing.name}:{}),confirm:true},120000);
  printJson({...outcome,changes},flags,{names:outcome.names,context:outcome.context,changes});
  if(!outcome.context.published||Object.values(outcome.context.runtime).some(value=>value.status==="failed"))process.exitCode=1;
}

function parseBoolean(value, fallback = false) {
  if (value === undefined) return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  fail(`Expected true or false, received: ${value}`);
}

function repoDir() {
  const value = process.env.NEXUS_REPO_DIR?.trim();
  if (!value) fail("NEXUS_REPO_DIR is required");
  return value;
}

function runStructuralAudit({ root, profile, strict }) {
  const scriptPath = path.join(repoDir(), "scripts", "audit-shared-skills.py");
  if (!existsSync(scriptPath)) fail(`skills audit script not found: ${scriptPath}`);
  const args = [scriptPath, "--root", root, "--profile", profile, "--json"];
  if (strict) args.push("--strict");
  const result = spawnSync("python3", args, { encoding: "utf8" });
  if (result.error) fail(`skills audit failed to start: ${result.error.message}`);
  try {
    return JSON.parse(result.stdout);
  } catch {
    fail(`skills audit returned invalid JSON: ${result.stderr || result.stdout}`);
  }
}

function runContentAudit({ commonRoot, userRoot, strict }) {
  const scriptPath = path.join(repoDir(), "scripts", "audit-skill-content.py");
  if (!existsSync(scriptPath)) fail(`Skill content audit script not found: ${scriptPath}`);
  const args = [scriptPath, "--common-root", commonRoot, "--user-root", userRoot, "--json"];
  if (strict) args.push("--strict");
  const result = spawnSync("python3", args, { encoding: "utf8" });
  if (result.error) fail(`Skill content audit failed to start: ${result.error.message}`);
  try {
    return JSON.parse(result.stdout);
  } catch {
    fail(`Skill content audit returned invalid JSON: ${result.stderr || result.stdout}`);
  }
}

function runContextCheck(full = false) {
  const result = spawnSync("pnpm", ["exec", "tsx", "scripts/check-shared-context-sync.ts", ...(full ? ["--full"] : [])], {
    cwd: repoDir(),
    encoding: "utf8",
    env: process.env,
  });
  return {
    ok: result.status === 0,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(),
  };
}

function runtimeErrorText(error) {
  return typeof error === "string" ? error : JSON.stringify(error);
}

function summarizeRuntimeSkills(runtimeSkills) {
  const originCounts = {};
  const scopeCounts = {};
  const byName = new Map();
  for (const skill of runtimeSkills) {
    const origin = String(skill.origin ?? "unmanaged");
    const scope = String(skill.scope ?? "unknown");
    originCounts[origin] = (originCounts[origin] ?? 0) + 1;
    scopeCounts[scope] = (scopeCounts[scope] ?? 0) + 1;
    const entries = byName.get(skill.name) ?? [];
    entries.push(skill);
    byName.set(skill.name, entries);
  }
  const shadows = [];
  for (const [name, skills] of byName) {
    const origins = [...new Set(skills.map((skill) => String(skill.origin ?? "unmanaged")))].sort();
    if (origins.includes("project") && origins.some((origin) => origin !== "project")) {
      shadows.push({ name, origins, paths: skills.map((skill) => skill.path) });
    }
  }
  return {
    originCounts,
    scopeCounts,
    unmanaged: runtimeSkills.filter((skill) => (skill.origin ?? "unmanaged") === "unmanaged").map((skill) => ({ name: skill.name, path: skill.path })),
    shadows,
  };
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  const resolvedCwd = flags.cwd ? String(flags.cwd) : callerCwd;

  if (!command || command === "help" || command === "-h" || command === "--help") {
    usage();
    return;
  }
  if (["install","update","uninstall"].includes(command)) {
    await externalCommand(command,positional,flags);
    return;
  }
  if (["set","enable","disable"].includes(command)) {
    await setMode(command,positional,flags);
    return;
  }
  if (command !== "reload" && command !== "list" && command !== "audit") {
    fail(`Unknown command: ${command}`);
  }

  if (command === "audit") {
    const strict = parseBoolean(flags.strict, false);
    const params = new URLSearchParams({ cwd: resolvedCwd, forceReload: "true" });
    if (flags.backend) params.set("backend", String(flags.backend));
    const data = await request("GET", `/api/skills?${params.toString()}`);
    const entries = Array.isArray(data?.data) ? data.data : [];
    const runtimeSkills = entries.flatMap((entry) => (Array.isArray(entry?.skills) ? entry.skills : []));
    const runtimeErrors = entries.flatMap((entry) =>
      (Array.isArray(entry?.errors) ? entry.errors : []).map((error) => runtimeErrorText(error))
    );
    const roots = [];
    const commonRoot = path.join(repoDir(), "global", "skills");
    if (existsSync(commonRoot)) roots.push(runStructuralAudit({ root: commonRoot, profile: "shared", strict }));
    const userRoot = path.join(process.env.NEXUS_CONTEXT_HOME?.trim() || nexusHome, "user", "skills");
    if (existsSync(userRoot)) roots.push(runStructuralAudit({ root: userRoot, profile: "user", strict }));
    const projectRoot = path.join(resolvedCwd, ".agents", "skills");
    if (existsSync(projectRoot)) roots.push(runStructuralAudit({ root: projectRoot, profile: "project", strict }));
    const content = runContentAudit({ commonRoot, userRoot, strict });

    const contextCheck = runContextCheck(flagEnabled(flags, "full") || flagEnabled(flags, "json"));
    const runtime = summarizeRuntimeSkills(runtimeSkills);
    const warnings = [
      ...(!data?.runtimeConfirmed ? [`Runtime Skill loading is unverified for ${data?.backend ?? "selected backend"}: ${data?.reason ?? "unsupported"}`] : []),
      ...roots.flatMap((report) => report.warnings ?? []),
      ...(content.warnings ?? []),
      ...runtime.unmanaged.map((skill) => `unmanaged runtime Skill: ${skill.name} (${skill.path})`),
      ...runtime.shadows.map((shadow) => `repo-local Skill shadows another runtime origin: ${shadow.name} [${shadow.origins.join(", ")}]`),
    ];
    const errors = [
      ...runtimeErrors,
      ...roots.flatMap((report) => report.errors ?? []),
      ...(content.errors ?? []),
      ...(!contextCheck.ok ? [`Context parity failed: ${contextCheck.output}`] : []),
    ];
    const failed = errors.length > 0 || (strict && warnings.length > 0);
    const report = {
      status: failed ? "failed" : "audited",
      cwd: resolvedCwd,
      strict,
      roots,
      content,
      publish: data?.publish ?? null,
      contextCheck,
      runtime: {
        backend: data?.backend,
        runtimeConfirmed: data?.runtimeConfirmed === true,
        entryCount: entries.length,
        skillsCount: runtimeSkills.length,
        errorsCount: runtimeErrors.length,
        ...runtime,
      },
      errorsCount: errors.length,
      warningsCount: warnings.length,
      errors,
      warnings,
    };
    printJson(report, flags, {
      status: report.status,
      cwd: report.cwd,
      strict: report.strict,
      rootCount: roots.length,
      contextOk: contextCheck.ok,
      runtime: {
        backend: data?.backend,
        runtimeConfirmed: data?.runtimeConfirmed === true,
        entryCount: entries.length,
        skillsCount: runtimeSkills.length,
        errorsCount: runtimeErrors.length,
        ...compactRuntime(runtime)
      },
      errorsCount: report.errorsCount,
      warningsCount: report.warningsCount,
      ...(errors.length > 0 ? { errors: compactMessages(errors) } : {}),
      ...(warnings.length > 0 ? { warnings: compactMessages(warnings) } : {})
    });
    if (failed) process.exitCode = 1;
    return;
  }

  const params = new URLSearchParams();
  params.set("cwd", resolvedCwd);
  const forceReload = command === "reload" ? true : parseBoolean(flags["force-reload"], false);
  params.set("forceReload", forceReload ? "true" : "false");
  if (flags.backend) params.set("backend", String(flags.backend));
  const data = await request("GET", `/api/skills?${params.toString()}`);
  const entries = Array.isArray(data?.data) ? data.data : [];
  const runtimeSkills = entries.flatMap((entry) => (Array.isArray(entry?.skills) ? entry.skills : []));
  const errorsCount = entries.reduce((acc, entry) => acc + (Array.isArray(entry?.errors) ? entry.errors.length : 0), 0);
  const runtime = summarizeRuntimeSkills(runtimeSkills);
  const report = command === "reload"
    ? {
        status: data?.runtimeConfirmed ? "runtime_confirmed" : "unverified",
        backend: data?.backend,
        reason: data?.reason ?? null,
        cwd: resolvedCwd,
        publish: data?.publish ?? null,
        runtimeReloaded: data?.runtimeReloaded === true,
        entryCount: entries.length,
        skillsCount: runtimeSkills.length,
        errorsCount,
        ...runtime,
      }
    : {
        status: "listed",
        backend: data?.backend,
        runtimeConfirmed: data?.runtimeConfirmed === true,
        reason: data?.reason ?? null,
        cwd: resolvedCwd,
        forceReload,
        publish: data?.publish ?? null,
        runtimeReloaded: data?.runtimeReloaded === true,
        entryCount: entries.length,
        skillsCount: runtimeSkills.length,
        errorsCount,
        ...runtime,
        data: entries,
      };
  const compactReport = command === "reload"
    ? {
        status: report.status,
        backend: report.backend,
        reason: report.reason,
        cwd: report.cwd,
        runtimeReloaded: report.runtimeReloaded,
        entryCount: report.entryCount,
        skillsCount: report.skillsCount,
        errorsCount: report.errorsCount,
        publish: compactPublish(report.publish),
        ...compactRuntime(runtime),
      }
    : {
        status: report.status,
        cwd: report.cwd,
        backend: report.backend,
        runtimeConfirmed: report.runtimeConfirmed,
        reason: report.reason,
        forceReload: report.forceReload,
        runtimeReloaded: report.runtimeReloaded,
        entryCount: report.entryCount,
        skillsCount: report.skillsCount,
        errorsCount: report.errorsCount,
        ...compactRuntime(runtime),
        skills: runtimeSkills.slice(0, 200).map(compactSkill),
        ...(runtimeSkills.length > 200 ? { skillsTruncated: true } : {})
      };
  printJson(report, flags, compactReport);
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
