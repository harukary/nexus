import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { BACKEND_KINDS } from "../../../backends/contract.js";
import type { BackendKind } from "../../../backends/port.js";
import {
  loadNexusConfig,
  nexusConfigSchema,
  resolveSkillEnabled,
  resolveDeviceProjectRoots,
  skillModeSchema,
  writeNexusConfig,
} from "../../../config/product-config.js";
import { listSharedSkillPackages, type SharedSkillPackage } from "../../../context/skill-files.js";
import { inspectSkillPublication } from "../../../context/skill-publication.js";
import { assertUserSkillNameAvailable, skillCreationToken, validateSkillFileMutation, type SkillCatalogRoot } from "../../../context/skill-package-management.js";
import { buildRegisteredProjectRoots, WorkspaceReadError } from "../../../projects/workspace-reader.js";
import { applyExternalSkills, ExternalSkillError, previewExternalSkills, readInstalledSkill, skillSelectionSchema, skillSourceSchema, uninstallExternalSkill } from "../../../context/external-skills.js";
import { getRequestActor } from "../device-auth.js";
import { ProjectPathError } from "../../../projects/project-directory.js";
import { registerSkillPackageRoutes } from "./skill-package-routes.js";
import { registerFileReadRoutes } from "./workspace-files-routes.js";
import { featureForSkill } from "../../../config/feature-registry.js";
import {
  listSharedMcp,
  readSharedMcpRegistry,
  sharedMcpRevision,
  SharedMcpWriteError,
  setMcpBindingEnabled,
  writeSharedMcpRegistry,
  type McpHomes,
  type SharedMcpRegistry,
} from "../../../context/shared-mcp.js";
import {assertNativeMcpActivation, readNativeMcpInventory, planNativeMcpUpdate, NativeMcpError, CODEX_APPS_DEFAULT_ID, CLAUDE_CONNECTORS_ID, type NativeAppRegistration} from "../../../context/native-mcp.js";
import {MCP_NATIVE_PRESETS,addPresetNativeConnections,addPresetOAuthConnection} from "../../../context/mcp-presets.js";
import {removeDisabledMcpConnection} from "../../../context/shared-mcp.js";
import {NativeMcpLoginError,type NativeMcpLoginService} from "../../../context/native-mcp-login.js";
import {McpGatewayOAuthError,type McpGatewayOAuthService} from "../../../context/mcp-gateway-oauth.js";
import type { EventBus } from "../../../core/event-bus.js";
import type { SqliteStore } from "../../../storage/sqlite.js";
import type { SkillCatalog } from "../../../context/skill-usage-analytics.js";

const skillUpdateSchema = z.object({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  mode: skillModeSchema,
}).strict();

const externalRevision = z.string().regex(/^[a-f0-9]{64}$/);
const externalApplySchema = z.object({
  source:skillSourceSchema, commit:z.string().regex(/^[a-f0-9]{40,64}$/).nullable(),
  selections:z.array(skillSelectionSchema).min(1).max(100), expectedRevision:externalRevision,
  updateName:z.string().min(1).max(128).optional(), confirm:z.literal(true),
}).strict();
const externalRemoveSchema=z.object({name:z.string().min(1).max(128),expectedRevision:externalRevision,confirm:z.literal(true)}).strict();

const mcpUpdateSchema = z.object({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  enabled: z.boolean(),
  coexistenceRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();

import type {SharedContextRuntimeState} from "../../../context/publication.js";

type SharedContextLifecycle = {
  saved: boolean;
  published: boolean;
  runtime: Partial<Record<BackendKind, SharedContextRuntimeState>>;
};

function revision(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function skillRevision(config: ReturnType<typeof nexusConfigSchema.parse>, items: SharedSkillPackage[]): string {
  return revision({
    defaultMode: config.skills.defaultMode,
    items: items.map(item=>[item.packageId,item.name,item.problem,config.skills.overrides[item.name]??null,item.installed??null]),
    features: config.features,
  });
}

/** Read-only view for usage analytics; the revision matches the one Skill mode updates expect. */
export function loadSharedSkillCatalog(deps: { nexusHome: string; commonRoot: string; userRoot: string; codexHome: string }): SkillCatalog {
  const config = loadNexusConfig({ nexusHome: deps.nexusHome }).config ?? nexusConfigSchema.parse({});
  const items = listSharedSkillPackages(deps).map(skill => ({
    ...skill,
    installed: skill.origin === "user" && skill.sourcePath === skill.name ? readInstalledSkill(deps.userRoot, skill.name) : null
  }));
  return {
    revision: skillRevision(config, items),
    entries: items.map(skill => ({
      name: skill.name,
      packageId: skill.packageId,
      scope: skill.origin,
      mode: resolveSkillEnabled(config, skill.name).mode,
      mutable: !skill.problem && !featureForSkill(skill.name),
      directory: skill.root.canonicalPath
    }))
  };
}

function lifecycleFailure(saved: boolean): SharedContextLifecycle {
  return { saved, published: false, runtime: {} };
}

export function registerSharedContextManagementRoutes(
  secured: FastifyInstance,
  deps: {
    nexusHome: string;
    commonRoot: string;
    userRoot: string;
    homes: McpHomes;
    antigravityHome?: string;
    store: SqliteStore;
    eventBus: EventBus;
    listConfiguredBackends: () => BackendKind[];
    listInstalledMcpApps?:()=>Promise<NativeAppRegistration[]>;
    codexConfig?:{
      readConfig:()=>Promise<{config:Record<string,unknown>}>;
      writeConfigValue:(input:{keyPath:string;value:unknown;mergeStrategy?:"replace"|"upsert"})=>Promise<unknown>;
    };
    publish: (input: { trigger: string; skillName?: string }) => unknown;
    reloadSkillCatalogs: (backends: BackendKind[]) => Promise<Partial<Record<BackendKind, SharedContextRuntimeState>>>;
    reloadMcpCatalogs: (backends: BackendKind[]) => Promise<Partial<Record<BackendKind, SharedContextRuntimeState>>>;
    nativeMcpLogin?: NativeMcpLoginService;
    mcpGatewayOAuth?: McpGatewayOAuthService;
  },
): void {
  const catalog = (): SkillCatalogRoot | null => {
    const root = buildRegisteredProjectRoots({primaryRoot:path.dirname(deps.userRoot), secondaryRoots:[]})[0];
    return root ? {root, directory:path.basename(deps.userRoot)+"/skills"} : null;
  };
  const managedSkills = () => listSharedSkillPackages({...deps,codexHome:deps.homes.codex}).map(skill => {
    const source = catalog();
    const installed=skill.origin==="user"&&skill.sourcePath===skill.name?readInstalledSkill(deps.userRoot,skill.name):null;
    return skill.origin === "user" && source ? {
      ...skill, installed, root: {...skill.root, access:installed?"read_only" as const:"read_write" as const, writeAnchor:source.root.canonicalPath}
    } : {...skill,installed};
  });
  const configuredBackends = () => [...new Set(deps.listConfiguredBackends())].filter(
    (backend): backend is BackendKind => BACKEND_KINDS.includes(backend),
  );
  // Persist only the allowlisted registration metadata (id, name, enabled)
  // under runtime/ so Host restarts do not collapse the Codex app list.
  const codexAppsCachePath=path.join(deps.nexusHome,"runtime","codex-apps-cache.json");
  const cachedCodexAppsSchema=z.array(z.object({id:z.string().min(1).max(256),name:z.string().max(256).nullable(),enabled:z.boolean()})).max(500);
  const loadCodexAppsCache=():NativeAppRegistration[]|undefined=>{
    try{
      if(!fs.existsSync(codexAppsCachePath))return undefined;
      const parsed=cachedCodexAppsSchema.safeParse(JSON.parse(fs.readFileSync(codexAppsCachePath,"utf8")));
      return parsed.success?parsed.data:undefined;
    }catch{return undefined;}
  };
  const saveCodexAppsCache=(apps:NativeAppRegistration[])=>{
    try{
      fs.mkdirSync(path.dirname(codexAppsCachePath),{recursive:true});
      const tmp=codexAppsCachePath+"."+process.pid+".tmp";
      fs.writeFileSync(tmp,JSON.stringify(apps),{mode:0o600});
      fs.renameSync(tmp,codexAppsCachePath);
    }catch{/* Best effort cache only; config.toml remains authoritative. */}
  };
  let codexApps:NativeAppRegistration[]|undefined=configuredBackends().includes("codex")?loadCodexAppsCache():undefined;
  let codexAppsStale=Boolean(codexApps);
  let appRefresh:Promise<void>|undefined;
  function refreshNativeApps():Promise<void>{
    if(appRefresh)return appRefresh;
    if(!configuredBackends().includes("codex")){
      codexApps=undefined;codexAppsStale=false;return Promise.resolve();
    }
    if(!deps.listInstalledMcpApps)return Promise.resolve();
    const read=deps.listInstalledMcpApps;
    appRefresh=Promise.resolve().then(read).then(apps=>{
      const safe=cachedCodexAppsSchema.safeParse(apps);
      if(!safe.success)throw new Error("Invalid cached Codex app snapshot");
      codexApps=safe.data;codexAppsStale=false;
      saveCodexAppsCache(safe.data);
    }).catch(()=>{
      codexAppsStale=true; // Keep potential overlap; never infer removal from failure.
    }).finally(()=>{appRefresh=undefined;});
    return appRefresh;
  }
  const nativeRoots=()=>({userRoot:deps.userRoot,homes:deps.homes,...(deps.antigravityHome?{antigravityHome:deps.antigravityHome}:{}),configuredBackends:configuredBackends(),...(codexApps?{codexApps,codexAppsStale}:{}),...(deps.codexConfig?{codexConfigEditable:true}:{})});
  const readConfig = () => {
    const loaded = loadNexusConfig({ nexusHome: deps.nexusHome });
    return { loaded, config: loaded.config ?? nexusConfigSchema.parse({}) };
  };
  const readView = () => {
    const { config } = readConfig();
    const items = managedSkills();
    const backends = configuredBackends();
    const registry = readSharedMcpRegistry(deps.userRoot);
    const servers = listSharedMcp({
      userRoot: deps.userRoot,nexusHome:deps.nexusHome,
      homes: deps.homes,
      ...(deps.antigravityHome ? { antigravityHome: deps.antigravityHome } : {}),
      antigravityEnabled: config.backends.antigravity.enabled,
      registry,
    });
    return {
      configuredBackends: backends,
      constraints: {
        runningSessionsMayRetainContext: true,
        restartPerformed: false,
        mcpCredentialOwnership: "connection",
      },
      skills: {
        revision: skillRevision(config, items),
        creationToken: skillCreationToken(catalog()),
        items: items.map(({ name, description, origin, packageId, sourcePath, problem, installed }) => ({
          name,
          description,
          origin,
          packageId,
          sourcePath,
          problem,
          installed,
          mode: resolveSkillEnabled(config, name).mode,
          blockedByFeature: resolveSkillEnabled(config, name).reason.startsWith("disabled_by_feature:") ? featureForSkill(name)?.id ?? null : null,
          applicableBackends: backends,
        })),
      },
      mcp: {
        revision: sharedMcpRevision(registry),
        backendMcpEnabled: registry.backendMcpEnabled,
        items: servers,
        presets: MCP_NATIVE_PRESETS,
        native:readNativeMcpInventory(nativeRoots(),registry),
      },
    };
  };
  const record = (eventType: string, payload: Record<string, unknown>) => {
    deps.store.addEventLog({
      workspaceId: "default",
      source: "ui",
      eventType,
      payloadJson: JSON.stringify(payload),
    });
    deps.eventBus.publish({ type: "logs_changed", payload: { source: "ui", action: eventType.replaceAll(".", "_") } });
  };

  secured.get("/api/context/shared", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    try {
      if((request.query as {mcpRuntime?:string}|undefined)?.mcpRuntime==="true")await refreshNativeApps();
      return readView();
    } catch {
      return reply.code(503).send({ error: "shared_context_settings_unavailable" });
    }
  });

  // Source saves and generated publication are independent outcomes. A general file
  // operation may move a directory to Trash; never attempt a lossy automatic rollback.
  const publishSkills = async (name?:string) => {
    let published=false;
    let runtime:SharedContextLifecycle["runtime"]={};
    try {
      deps.publish({trigger:"skill_package_changed",...(name ? {skillName:name} : {})});
      published=true;
      try { runtime=await deps.reloadSkillCatalogs(configuredBackends()); }
      catch {
        for(const backend of configuredBackends())runtime[backend]={status:"failed",detail:"Catalog reload could not be confirmed."};
      }
    } catch {/* Keep canonical source; a publish-only retry can repair generated files. */}
    try { record("shared_context.skill_package_publication",{name:name??null,published,runtime}); } catch {/* diagnostic only */}
    return {context:{published,runtime}};
  };
  const externalRoots={commonRoot:deps.commonRoot,userRoot:deps.userRoot,codexHome:deps.homes.codex};
  const externalPolicy=(request:import("fastify").FastifyRequest)=>{
    const config=readConfig().config;
    return {localRoots:getRequestActor(request)?.kind==="device"?resolveDeviceProjectRoots(config):null,
      remoteHosts:config.security.projectRemoteHosts};
  };
  const checkExternalRevision=(expected:string)=>{
    if(skillRevision(readConfig().config,managedSkills())!==expected)throw new ExternalSkillError("shared_context_revision_conflict",409);
  };
  const externalFailure=(reply:import("fastify").FastifyReply,error:unknown)=>{
    if(error instanceof ExternalSkillError)return reply.code(error.statusCode).send({error:error.code});
    if(error instanceof ProjectPathError)return reply.code(403).send({error:error.code});
    if(error instanceof WorkspaceReadError)return reply.code(error.code==="destination_exists"?409:400).send({error:error.code});
    return reply.code(503).send({error:"external_skill_source_unavailable"});
  };
  secured.post("/api/context/shared/skills/external/preview",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const body=skillSourceSchema.safeParse(request.body);
    if(!body.success)return reply.code(400).send({error:"invalid_skill_source"});
    try{return await previewExternalSkills(body.data,externalPolicy(request));}
    catch(error){return externalFailure(reply,error);}
  });
  secured.post("/api/context/shared/skills/external/apply",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const body=externalApplySchema.safeParse(request.body);
    if(!body.success)return reply.code(400).send({error:"invalid_skill_import"});
    try{
      const {expectedRevision,updateName,source,commit,selections}=body.data;
      checkExternalRevision(expectedRevision);
      const update=updateName?readInstalledSkill(deps.userRoot,updateName):null;
      if(updateName&&(!update||selections.length!==1||selections[0]?.name!==updateName))throw new ExternalSkillError("installed_skill_not_found",404);
      const names=await applyExternalSkills({source,commit,selections,...(update?{update}:{})},externalRoots,externalPolicy(request),()=>checkExternalRevision(expectedRevision));
      const outcome=await publishSkills();
      return {names,...outcome,current:readView()};
    }catch(error){return externalFailure(reply,error);}
  });
  secured.post("/api/context/shared/skills/external/uninstall",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const body=externalRemoveSchema.safeParse(request.body);
    if(!body.success)return reply.code(400).send({error:"invalid_skill_uninstall"});
    try{
      checkExternalRevision(body.data.expectedRevision);
      const installed=readInstalledSkill(deps.userRoot,body.data.name);
      if(!installed)throw new ExternalSkillError("installed_skill_not_found",404);
      uninstallExternalSkill(externalRoots,body.data.name,installed);
      const outcome=await publishSkills();
      return {names:[body.data.name],...outcome,current:readView()};
    }catch(error){return externalFailure(reply,error);}
  });
  const getSkill=(request:import("fastify").FastifyRequest)=>{
    const {name}=request.params as {name:string};
    return managedSkills().find(item=>item.packageId===name)??null;
  };
  registerSkillPackageRoutes(secured,"/api/context/shared/skills",{
    catalog, skill:getSkill,
    validateCreation:input=>assertUserSkillNameAvailable({commonRoot:deps.commonRoot,userRoot:deps.userRoot,codexHome:deps.homes.codex},input.name),
    onChanged:publishSkills,
    inspect:skill=>({
      publication:inspectSkillPublication({
        ...deps,skill,config:readConfig().config,backends:configuredBackends()
      })
    })
  });
  secured.post("/api/context/shared/skills/publish",async(_request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    return publishSkills();
  });
  registerFileReadRoutes(secured, "/api/context/shared/skills/:name/files", request => {
    const skill=getSkill(request);
    return skill ? [skill.root] : null;
  }, "skill_not_found", true, {
    before:(root,operation)=>validateSkillFileMutation(root.label,operation),
    after:root=>publishSkills(root.label)
  });

  secured.patch("/api/context/shared/skills/:name", async (request, reply) => {
    const name = z.string().min(1).max(128).parse((request.params as { name?: unknown }).name);
    const parsed = skillUpdateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues });
    const items = managedSkills();
    const skill = items.find(item => item.packageId === name);
    if (!skill) return reply.code(404).send({ error: "managed_skill_not_found" });
    if (skill.problem) return reply.code(409).send({error:"skill_identity_conflict"});
    const { loaded, config } = readConfig();
    const currentRevision = skillRevision(config, items);
    if (parsed.data.expectedRevision !== currentRevision) {
      return reply.code(409).send({ error: "shared_context_revision_conflict", currentRevision });
    }
    // Skill mode changes must not implicitly enable host-wide runtime features.
    if (parsed.data.mode !== "disabled" && resolveSkillEnabled(config, skill.name).reason.startsWith("disabled_by_feature:")) {
      return reply.code(409).send({error:"skill_disabled_by_host_feature"});
    }
    const next = structuredClone(config);
    next.skills.overrides[skill.name] = parsed.data.mode;
    writeNexusConfig(loaded.path, nexusConfigSchema.parse(next));
    try {
      deps.publish({ trigger: "mobile_skill_mode_update", skillName: skill.name });
    } catch {
      record("shared_context.mobile_update_failed", { kind: "skill", name:skill.name, stage: "publication" });
      return reply.code(503).send({
        error: "shared_context_publication_failed",
        lifecycle: lifecycleFailure(true),
        current: readView(),
      });
    }
    const runtime = await deps.reloadSkillCatalogs(configuredBackends());
    record("shared_context.mobile_updated", { kind: "skill", name:skill.name, mode: parsed.data.mode, runtime });
    return { lifecycle: { saved: true, published: true, runtime }, current: readView() };
  });

  async function updateMcp(request: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply, target:{id?:string;backend?:BackendKind}) {
    const parsed=mcpUpdateSchema.safeParse(request.body);
    if(!parsed.success)return reply.code(400).send({error:parsed.error.issues});
    if(parsed.data.enabled)await refreshNativeApps();
    const registry=readSharedMcpRegistry(deps.userRoot);
    const before=structuredClone(registry);
    const currentRevision=sharedMcpRevision(registry);
    if(parsed.data.expectedRevision!==currentRevision)return reply.code(409).send({error:"shared_context_revision_conflict",currentRevision});
    const enabled=parsed.data.enabled;
    let affected:BackendKind[];
    if(target.id!==undefined){
      const connection=registry.connections[target.id];
      if(!connection)return reply.code(404).send({error:"shared_mcp_connection_not_found"});
      if(target.backend){
        if(!connection.bindings[target.backend])return reply.code(404).send({error:"shared_mcp_binding_not_found"});
        registry.connections[target.id]=setMcpBindingEnabled(connection,target.backend,enabled);
        affected=[target.backend];
      }else{
        registry.connections[target.id]={...connection,enabled};
        affected=BACKEND_KINDS.filter(backend=>!!connection.bindings[backend]);
      }
    }else{
      const backend=target.backend!;
      registry.backendMcpEnabled[backend]=enabled;
      affected=[backend];
    }
    try {
      if(enabled)assertNativeMcpActivation(nativeRoots(),before,registry,{coexistenceRevision:parsed.data.coexistenceRevision});
      writeSharedMcpRegistry(deps.userRoot,registry,parsed.data.expectedRevision);
    } catch(error) {
      if(error instanceof NativeMcpError)return reply.code(409).send({error:error.code,native:error.current});
      if(error instanceof SharedMcpWriteError)return reply.code(409).send({error:error.code,...(error.currentRevision?{currentRevision:error.currentRevision}:{})});
      throw error;
    }
    try {deps.publish({trigger:"mcp_management_update"});}
    catch {
      record("shared_context.mobile_update_failed",{kind:"mcp",...target,stage:"publication"});
      return reply.code(503).send({error:"shared_context_publication_failed",lifecycle:lifecycleFailure(true),current:readView()});
    }
    const runtime=await deps.reloadMcpCatalogs(configuredBackends().filter(backend=>affected.includes(backend)));
    record("shared_context.mobile_updated",{kind:"mcp",...target,enabled,runtime});
    return {lifecycle:{saved:true,published:true,runtime},current:readView()};
  }
  secured.patch("/api/mcp/native/:id",async(request,reply)=>{
    const params=z.object({id:z.string().regex(/^native_[a-f0-9]{32}$/)}).safeParse(request.params);
    const parsed=mcpUpdateSchema.safeParse(request.body);
    if(!params.success||!parsed.success)return reply.code(400).send({error:"invalid_native_mcp_update"});
    if(parsed.data.enabled)await refreshNativeApps();
    const registry=readSharedMcpRegistry(deps.userRoot);
    let plan:ReturnType<typeof planNativeMcpUpdate>;
    try{
      plan=planNativeMcpUpdate(nativeRoots(),registry,{id:params.data.id,expectedRevision:parsed.data.expectedRevision,enabled:parsed.data.enabled,...(parsed.data.coexistenceRevision?{coexistenceRevision:parsed.data.coexistenceRevision}:{})});
      if(plan.kind==="json_file")plan.apply();
      else if(plan.kind==="codex_config"){
        if(!deps.codexConfig)throw new NativeMcpError("native_mcp_control_unsupported",readNativeMcpInventory(nativeRoots(),registry));
        await deps.codexConfig.writeConfigValue({keyPath:plan.keyPath,value:parsed.data.enabled,mergeStrategy:"upsert"});
        const readback=await deps.codexConfig.readConfig();
        const section=readback.config[plan.section];
        const entry=section&&typeof section==="object"&&!Array.isArray(section)?(section as Record<string,unknown>)[plan.entryKey]:undefined;
        const confirmed=entry&&typeof entry==="object"&&!Array.isArray(entry)?(entry as Record<string,unknown>).enabled:undefined;
        if(confirmed!==parsed.data.enabled)return reply.code(503).send({error:"native_mcp_update_unconfirmed",current:readView()});
        if(plan.source==="app"&&plan.entryKey!=="_default")await refreshNativeApps();
      }
    }catch(error){
      if(error instanceof NativeMcpError)return reply.code(error.code==="native_mcp_route_not_found"?404:409).send({error:error.code,native:error.current});
      return reply.code(503).send({error:"native_mcp_update_unconfirmed"});
    }
    const current=readView();
    if(params.data.id===CODEX_APPS_DEFAULT_ID){
      if(current.mcp.native.codexAppsPolicy?.defaultEnabled!==parsed.data.enabled)
        return reply.code(503).send({error:"native_mcp_update_unconfirmed",current});
    }else if(params.data.id===CLAUDE_CONNECTORS_ID){
      if(current.mcp.native.claudeConnectorsPolicy?.connectorsEnabled!==parsed.data.enabled)
        return reply.code(503).send({error:"native_mcp_update_unconfirmed",current});
    }else{
      const observed=current.mcp.native.items.find(item=>item.id===params.data.id);
      if(observed?.enabled!==(parsed.data.enabled?"enabled":"disabled"))
        return reply.code(503).send({error:"native_mcp_update_unconfirmed",current});
    }
    const runtime={[plan.backend]:{status:"future_sessions" as const,detail:"Native configuration saved and verified. Existing sessions may retain their tools."}};
    record("shared_context.native_mcp_updated",{id:params.data.id,backend:plan.backend,enabled:parsed.data.enabled});
    return {lifecycle:{saved:true,published:true,runtime},current};
  });
  const idSchema=z.string().regex(/^mcp_[a-f0-9]{32}$/);
  const backendSchema=z.enum(BACKEND_KINDS);
  const createPreset=z.object({
    preset:z.string().min(1).max(64),
    label:z.string().trim().min(1).max(100).regex(/^[^\u0000-\u001f\u007f]+$/u),
    backends:z.array(backendSchema).min(1).max(BACKEND_KINDS.length).refine(xs=>new Set(xs).size===xs.length),
    expectedRevision:externalRevision,confirm:z.literal(true),
    mode:z.enum(["oauth","native"]).optional(),
    clientId:z.string().trim().min(1).max(2048).optional(),
    clientSecretEnv:z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
    scopes:z.array(z.string().trim().min(1).max(256).regex(/^[^\s\u0000-\u001f\u007f]+$/)).max(32).optional(),
  }).strict();
  const removeDefinition=z.object({expectedRevision:externalRevision,confirm:z.literal(true)}).strict();
  const nativeLoginRequest=z.object({
    connectionId:idSchema,
    backend:backendSchema,
    expectedRevision:externalRevision,
    mode:z.enum(["host_browser","relay"]).optional(),
  }).strict();
  const nativeCallbackRequest=z.object({
    callbackUrl:z.string().min(1).max(4096),
  }).strict();
  const oauthCallbackRequest=z.object({
    callbackUrl:z.string().min(1).max(16384),
  }).strict();
  function definitionError(error:unknown,reply:import("fastify").FastifyReply){
    if(error instanceof NativeMcpError)return reply.code(409).send({error:error.code,native:error.current});
    if(error instanceof SharedMcpWriteError)return reply.code(409).send({error:error.code,...(error.currentRevision?{currentRevision:error.currentRevision}:{})});
    if(error instanceof NativeMcpLoginError)return reply.code(error.status).send({error:error.code});
    if(error instanceof McpGatewayOAuthError)return reply.code(error.status).send({error:error.code,message:error.message});
    if(error instanceof Error&&(error.message==="mcp_native_backend_required"||error.message==="mcp_backend_required"))return reply.code(400).send({error:error.message});
    if(error instanceof Error&&error.message==="mcp_preset_not_found")return reply.code(404).send({error:error.message});
    return reply.code(503).send({error:"shared_mcp_configuration_unavailable"});
  }
  async function finishDefinitionChange(reply:import("fastify").FastifyReply,ids:string[],affected:BackendKind[],action:"created"|"removed"){
    try{deps.publish({trigger:"mcp_definition_"+action});}
    catch{return reply.code(503).send({error:"shared_context_publication_failed",connectionIds:ids,connectionId:ids[0]??null,lifecycle:lifecycleFailure(true),current:readView()});}
    const runtime=await deps.reloadMcpCatalogs(configuredBackends().filter(backend=>affected.includes(backend)));
    record("shared_context.mcp_definition_"+action,{ids,runtime});
    return {connectionIds:ids,connectionId:ids[0]??null,lifecycle:{saved:true,published:true,runtime},current:readView()};
  }
  secured.post("/api/mcp/connections/from-preset",{bodyLimit:8192},async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const input=createPreset.safeParse(request.body);
    if(!input.success)return reply.code(400).send({error:"invalid_mcp_preset"});
    if(!MCP_NATIVE_PRESETS.some(preset=>preset.id===input.data.preset))return reply.code(404).send({error:"mcp_preset_not_found"});
    if(input.data.backends.some(backend=>!configuredBackends().includes(backend)))return reply.code(409).send({error:"mcp_backend_unavailable"});
    const checkActivation = (before:SharedMcpRegistry, after:SharedMcpRegistry) =>
      assertNativeMcpActivation(nativeRoots(),before,after,{namesOnly:true});
    let ids:string[];
    try{
      ids=input.data.mode==="native"
        ?addPresetNativeConnections(deps.userRoot,input.data,checkActivation)
        :addPresetOAuthConnection(deps.userRoot,{
          preset:input.data.preset,
          label:input.data.label,
          backends:input.data.backends,
          expectedRevision:input.data.expectedRevision,
          ...(input.data.clientId?{clientId:input.data.clientId}:{}),
          ...(input.data.clientSecretEnv?{clientSecretEnv:input.data.clientSecretEnv}:{}),
          ...(input.data.scopes?{scopes:input.data.scopes}:{}),
        },checkActivation);
    }
    catch(error){return definitionError(error,reply);}
    return finishDefinitionChange(reply,ids,input.data.backends,"created");
  });
  secured.post("/api/mcp/connections/:id/remove",{bodyLimit:2048},async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const params=z.object({id:idSchema}).safeParse(request.params),input=removeDefinition.safeParse(request.body);
    if(!params.success||!input.success)return reply.code(400).send({error:"invalid_mcp_removal"});
    const registry=readSharedMcpRegistry(deps.userRoot),currentRevision=sharedMcpRevision(registry);
    if(input.data.expectedRevision!==currentRevision)return reply.code(409).send({error:"shared_context_revision_conflict",currentRevision});
    const id=params.data.id,connection=registry.connections[id];
    if(!connection)return reply.code(404).send({error:"shared_mcp_connection_not_found"});
    if(connection.enabled)return reply.code(409).send({error:"mcp_disable_required"});
    try{removeDisabledMcpConnection(deps.userRoot,id,input.data.expectedRevision);}
    catch(error){return definitionError(error,reply);}
    if(connection.target.kind==="http"&&connection.target.auth.kind==="oauth"&&deps.mcpGatewayOAuth){
      await deps.mcpGatewayOAuth.signOut(id).catch(()=>undefined);
    }
    return finishDefinitionChange(reply,[id],BACKEND_KINDS.filter(backend=>!!connection.bindings[backend]),"removed");
  });
  secured.get("/api/mcp/oauth/status",async(_request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.mcpGatewayOAuth)return reply.code(503).send({error:"mcp_oauth_unavailable"});
    return {items:await deps.mcpGatewayOAuth.listStatuses()};
  });
  secured.get("/api/mcp/oauth/:id/status",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.mcpGatewayOAuth)return reply.code(503).send({error:"mcp_oauth_unavailable"});
    const params=z.object({id:idSchema}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"invalid_mcp_connection"});
    try{return await deps.mcpGatewayOAuth.getStatus(params.data.id);}
    catch(error){return definitionError(error,reply);}
  });
  secured.post("/api/mcp/oauth/:id/start",{bodyLimit:512},async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.mcpGatewayOAuth)return reply.code(503).send({error:"mcp_oauth_unavailable"});
    const params=z.object({id:idSchema}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"invalid_mcp_connection"});
    try{return await deps.mcpGatewayOAuth.start(params.data.id);}
    catch(error){return definitionError(error,reply);}
  });
  secured.post("/api/mcp/oauth/:id/complete",{bodyLimit:20480},async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.mcpGatewayOAuth)return reply.code(503).send({error:"mcp_oauth_unavailable"});
    const params=z.object({id:idSchema}).safeParse(request.params);
    const input=oauthCallbackRequest.safeParse(request.body);
    if(!params.success||!input.success)return reply.code(400).send({error:"invalid_callback_url"});
    try{return await deps.mcpGatewayOAuth.complete(params.data.id,input.data.callbackUrl);}
    catch(error){return definitionError(error,reply);}
  });
  secured.post("/api/mcp/oauth/:id/cancel",{bodyLimit:512},async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.mcpGatewayOAuth)return reply.code(503).send({error:"mcp_oauth_unavailable"});
    const params=z.object({id:idSchema}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"invalid_mcp_connection"});
    return deps.mcpGatewayOAuth.cancel(params.data.id);
  });
  secured.post("/api/mcp/oauth/:id/sign-out",{bodyLimit:512},async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.mcpGatewayOAuth)return reply.code(503).send({error:"mcp_oauth_unavailable"});
    const params=z.object({id:idSchema}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"invalid_mcp_connection"});
    try{return await deps.mcpGatewayOAuth.signOut(params.data.id);}
    catch(error){return definitionError(error,reply);}
  });
  secured.post("/api/mcp/native/login",{bodyLimit:2048},async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.nativeMcpLogin)return reply.code(503).send({error:"native_login_unavailable"});
    const input=nativeLoginRequest.safeParse(request.body);
    if(!input.success)return reply.code(400).send({error:"invalid_native_login_request"});
    try{return deps.nativeMcpLogin.startLogin({connectionId:input.data.connectionId,backend:input.data.backend,expectedRevision:input.data.expectedRevision,...(input.data.mode?{mode:input.data.mode}:{})});}
    catch(error){return definitionError(error,reply);}
  });
  secured.get("/api/mcp/native/login/:id",async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.nativeMcpLogin)return reply.code(503).send({error:"native_login_unavailable"});
    const params=z.object({id:z.string().uuid()}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"invalid_native_login_id"});
    try{return deps.nativeMcpLogin.getLogin(params.data.id);}
    catch(error){return definitionError(error,reply);}
  });
  secured.post("/api/mcp/native/login/:id/callback",{bodyLimit:8192},async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.nativeMcpLogin)return reply.code(503).send({error:"native_login_unavailable"});
    const params=z.object({id:z.string().uuid()}).safeParse(request.params);
    const input=nativeCallbackRequest.safeParse(request.body);
    if(!params.success||!input.success)return reply.code(400).send({error:"invalid_callback_url"});
    try{return deps.nativeMcpLogin.submitCallback(params.data.id,input.data.callbackUrl);}
    catch(error){return definitionError(error,reply);}
  });
  secured.post("/api/mcp/native/login/:id/cancel",{bodyLimit:512},async(request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.nativeMcpLogin)return reply.code(503).send({error:"native_login_unavailable"});
    const params=z.object({id:z.string().uuid()}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"invalid_native_login_id"});
    try{return deps.nativeMcpLogin.cancelLogin(params.data.id);}
    catch(error){return definitionError(error,reply);}
  });
  secured.post("/api/mcp/workspace/setup",{bodyLimit:512},async(request,reply)=>{
    const input=z.union([
      z.object({backend:z.literal("codex"),confirm:z.literal(true),action:z.enum(["when_idle","cancel"]).optional()}).strict(),
      z.object({backend:z.literal("antigravity"),confirm:z.literal(true)}).strict()
    ]).safeParse(request.body);
    if(!input.success||!configuredBackends().includes(input.data.backend))return reply.code(400).send({error:"invalid_workspace_setup"});
    if(!deps.nativeMcpLogin)return reply.code(503).send({error:"setup_unavailable"});
    try {
      if(input.data.backend==="codex"&&input.data.action==="cancel"){
        deps.nativeMcpLogin.cancelAppsSetup();
        return {cancelled:true};
      }
      return await deps.nativeMcpLogin.setupWorkspace(input.data.backend,input.data.backend==="codex"&&input.data.action==="when_idle");
    } catch {return reply.code(409).send({error:"workspace_setup_unconfirmed"});}
  });
  secured.get("/api/mcp/native/status",async(_request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    if(!deps.nativeMcpLogin)return reply.code(503).send({error:"native_login_unavailable"});
    return {backends:await deps.nativeMcpLogin.checkStatus(configuredBackends())};
  });
  secured.patch("/api/mcp/connections/:id",async(request,reply)=>{
    const params=z.object({id:idSchema}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"invalid_mcp_connection"});
    return updateMcp(request,reply,params.data);
  });
  secured.patch("/api/mcp/connections/:id/bindings/:backend",async(request,reply)=>{
    const params=z.object({id:idSchema,backend:backendSchema}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"invalid_mcp_binding"});
    return updateMcp(request,reply,params.data);
  });
  secured.patch("/api/mcp/backends/:backend",async(request,reply)=>{
    const params=z.object({backend:backendSchema}).safeParse(request.params);
    if(!params.success)return reply.code(400).send({error:"invalid_mcp_backend"});
    return updateMcp(request,reply,params.data);
  });
}
