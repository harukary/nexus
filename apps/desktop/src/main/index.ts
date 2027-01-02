import { localFile } from "./localFiles";
import { attachContextMenu } from "./context-menu";
import { buildAppMenu } from "./app-menu";
import { connectMessage, DesktopConnect } from "./connect";
import { readWindowState, writeWindowState } from "./window-state";
import { app, BrowserWindow, clipboard, dialog, ipcMain, net, Notification, protocol, safeStorage, screen, session, shell } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { execFile } from "node:child_process";
import { access, open, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { constants } from "node:fs";
import { promisify } from "node:util";
import { basename, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { NexusApiError } from "@nexus/client/client";
import { ConversationSseClient } from "@nexus/client/sse";
import { CredentialStorageError, HostRegistry } from "./hosts";
import { SendReceipts } from "./send-receipts";
import { activityTransitions, type ActivityBaseline } from "./activity-notifications";
import { configureDesktopUpdates } from "./desktop-updates";
import { invokeOperation, workspaceSource } from "./operations";
import type { WorkspaceScope } from "../shared/bridge";
import type { BridgeResult, StreamNotice } from "../shared/bridge";

const APP_URL = "nexus://app/index.html";
const run = promisify(execFile);
protocol.registerSchemesAsPrivileged([{ scheme: "nexus", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
app.setName("Nexus Desktop");
let window: BrowserWindow | null = null;
let registry: HostRegistry;
let connect: DesktopConnect;
let receipts: SendReceipts;
type StreamEntry = { id: string; serverId: string; client: ConversationSseClient | null; epoch: number };
const streams = new Map<string, StreamEntry>();
let nextStreamEpoch = 0;
const MAX_STREAMS = 4;
let notificationTimer:ReturnType<typeof setInterval>|null=null;
let notificationEpoch=0;
let notificationBusy=false;
let notificationTitles=false;
const activityBaselines=new Map<string,ActivityBaseline>();
const activeNotifications=new Set<Notification>();
const hostKey=(serverId:string,deviceId:string)=>JSON.stringify([serverId,deviceId]);
function stopNotifications(){
  notificationEpoch++;
  if(notificationTimer)clearInterval(notificationTimer);
  notificationTimer=null;activityBaselines.clear();
  for(const notice of activeNotifications)notice.close();
  activeNotifications.clear();
}
async function pollNotifications(){
  if(notificationBusy||!notificationTimer||!window)return;
  notificationBusy=true;
  const epoch=notificationEpoch;
  try{
    const hosts=registry.list().filter(h=>h.state==="connected");
    const keys=new Set(hosts.map(h=>hostKey(h.serverId,h.deviceId)));
    for(const key of activityBaselines.keys())if(!keys.has(key))activityBaselines.delete(key);
    await Promise.all(hosts.map(async host=>{
      const key=hostKey(host.serverId,host.deviceId);
      const current=await registry.session(host.serverId).catch(()=>null);
      if(!current||current.profile.deviceId!==host.deviceId){activityBaselines.delete(key);return;}
      try{
        const page=await current.client.listNavigation({activity:true});
        if(epoch!==notificationEpoch||!window||!registry.list().some(h=>h.serverId===host.serverId&&h.deviceId===host.deviceId&&h.state==="connected"))return;
        const {next,notices}=activityTransitions(activityBaselines.get(key),page.conversations,page.activityCursor);
        activityBaselines.set(key,next);
        // The current workspace already shows foreground changes. OS notices never
        // carry conversation content, project names or paths; a Thread title only
        // appears after the user turns that on.
        if(window.isFocused())return;
        for(const event of notices.slice(0,5)){
          const name=notificationTitles?page.conversations.find(row=>row.conversationId===event.threadId)?.title?.replace(/\s+/g," ").slice(0,80):undefined;
          const notice=new Notification({title:name||"Nexus",body:event.kind==="attention"?"A thread needs your attention.":"A thread finished.",silent:true});
          const cleanup=()=>activeNotifications.delete(notice);
          notice.once("close",cleanup);notice.once("failed",cleanup);
          notice.once("click",()=>{
            cleanup();
            if(epoch!==notificationEpoch||!window||window.isDestroyed()||!registry.list().some(h=>h.serverId===host.serverId&&h.deviceId===host.deviceId&&h.state==="connected"))return;
            if(window.isMinimized())window.restore();
            window.show();window.focus();
            window.webContents.send("notification:thread",{serverId:host.serverId,deviceId:host.deviceId,threadId:event.threadId});
          });
          if(activeNotifications.size>=10){const oldest=activeNotifications.values().next().value;if(oldest){activeNotifications.delete(oldest);oldest.close();}}
          activeNotifications.add(notice);
          notice.show();
        }
      }catch(error){if(epoch===notificationEpoch)activityBaselines.delete(key);registry.observeFailure(current,error);}
    }));
  }finally{notificationBusy=false;}
}
function configureNotifications(enabled:unknown,includeTitle:unknown=false){
  if(typeof enabled!=="boolean"||typeof includeTitle!=="boolean")throw new Error("Invalid notification preference.");
  notificationTitles=includeTitle;
  if(!enabled){stopNotifications();return {enabled:false,supported:Notification.isSupported()};}
  if(!Notification.isSupported())return {enabled:false,supported:false};
  if(!notificationTimer){notificationTimer=setInterval(()=>void pollNotifications(),15000);void pollNotifications();}
  return {enabled:true,supported:true};
}

function closeStream(subscriptionId?: string) {
  if (subscriptionId !== undefined) {
    const entry = streams.get(subscriptionId);
    if (!entry) return;
    streams.delete(subscriptionId);
    entry.client?.close();
    return;
  }
  nextStreamEpoch++;
  for (const entry of streams.values()) entry.client?.close();
  streams.clear();
}
function closeHostStreams(serverId: string) {
  for (const [subId, entry] of streams) {
    if (entry.serverId === serverId) {
      streams.delete(subId);
      entry.client?.close();
    }
  }
}
function id(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) throw new Error("Invalid identifier.");
  return value;
}
function trusted(event: IpcMainInvokeEvent) {
  return Boolean(window && !window.isDestroyed() && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && event.senderFrame.url === APP_URL);
}
function handle<T>(channel: string, fn: (...args: any[]) => T | Promise<T>) {
  ipcMain.handle(channel, async (event, ...args): Promise<BridgeResult<T>> => {
    if (!trusted(event)) return { ok: false, kind: "forbidden", message: "Untrusted application frame." };
    try { return { ok: true, value: await fn(...args) }; }
    catch (error) {
      if (error instanceof CredentialStorageError) return { ok: false, kind: "credential_storage_unavailable", message: error.message };
      const kind = error instanceof NexusApiError ? error.kind : "validation";
      if (error instanceof NexusApiError && error.code === "approval_expired") {
        return { ok: false, kind: "approval_expired", message: "This approval request has expired." };
      }
      // Avoid exposing response bodies, credentials, command output or private paths.
      const message = error instanceof NexusApiError ? ({
        unauthenticated: "Host credential was rejected. Reconnect the host.",
        forbidden: "Operation is not permitted by this host.",
        network: "Unable to reach the host.",
        tls: "Secure connection verification failed.",
        conflict: "State changed on the host. Refresh and try again.",
        uncertain: "Delivery is uncertain. Check the original operation before retrying.",
        not_found: "The host could not find this resource.",
        limit: "The request exceeded the host limit.",
        validation: "The host rejected the supplied values.",
        unsupported: "This operation is not supported by the host."
      } as Record<string,string>)[kind] ?? "The host rejected the request." : "The operation could not be completed. Check the input or host connection.";
      const code = error instanceof NexusApiError && error.code && /^[a-z][a-z0-9_]{1,63}$/.test(error.code) ? error.code : undefined;
      return { ok: false, kind, message, ...(code ? { code } : {}) };
    }
  });
}
async function detectedLocalCli():Promise<string|null>{
  const home=homedir();
  const candidates=[...(process.env.NEXUS_HOME&&process.env.NEXUS_HOME.startsWith("/")?[join(process.env.NEXUS_HOME,"bin","nexusctl")]:[]),
    join(home,".nexus","bin","nexusctl"),join(home,".local","bin","nexusctl"),"/opt/homebrew/bin/nexusctl","/usr/local/bin/nexusctl"];
  for(const candidate of candidates){
    try{await access(candidate,constants.X_OK);if((await stat(candidate)).isFile())return candidate;}catch{/* not present */}
  }
  return null;
}
function localSetupScript(){
  return app.isPackaged?join(process.resourcesPath,"desktop-local-install.sh"):resolve(__dirname,"../../../scripts/desktop-local-install.sh");
}
async function localSetupInfo(){
  const detected=await detectedLocalCli();
  let installerAvailable=false;
  try{installerAvailable=process.platform==="darwin"&&(await stat(localSetupScript())).isFile();}catch{/* no installer */}
  return {detected:!!detected,installerAvailable};
}
async function localPair(useDetected:unknown=false) {
  if(typeof useDetected!=="boolean")throw new Error("Invalid pairing choice.");
  if (!window) return null;
  const detected=await detectedLocalCli();
  let cli=useDetected?detected:null;
  if(!cli){
    const pick = await dialog.showOpenDialog(window, { title: "Select the trusted Nexus CLI", properties: ["openFile"], ...(detected?{defaultPath:detected}:{}), message: "Select the nexusctl executable from your existing installation." });
    if (pick.canceled || pick.filePaths.length !== 1) return null;
    cli = pick.filePaths[0];
  }
  if (basename(cli) !== "nexusctl") throw new Error("Select the Nexus CLI.");
  await access(cli,constants.X_OK);
  if(!(await stat(cli)).isFile())throw new Error("Select an executable file.");
  const answer = await dialog.showMessageBox(window, { type: "question", title: "Connect local Nexus", message: "Use the selected Nexus installation to create a one-time device credential?", detail: cli, buttons: ["Connect", "Cancel"], defaultId: 1, cancelId: 1 });
  if (answer.response !== 0) return null;
  const { stdout } = await run(cli, ["pair", "--local", "true", "--json", "true"], {
    timeout: 30000, maxBuffer: 32 * 1024,
    env: { ...process.env, PATH: [process.env.PATH, join(homedir(),".local","bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(":") }
  });
  const response = JSON.parse(stdout);
  if (typeof response.qrPayload !== "string") throw new Error("Local pairing response invalid.");
  return registry.pair(response.qrPayload, "Local Nexus");
}
async function chooseUpload(title:string,message:string,limit:number,allowEmpty=false){
  if(!window)return null;
  const pick=await dialog.showOpenDialog(window,{title,message,buttonLabel:"Upload",properties:["openFile"]});
  if(pick.canceled||pick.filePaths.length!==1)return null;
  const path=pick.filePaths[0],file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const before=await file.stat();
    if(!before.isFile()||(!allowEmpty&&before.size===0)||before.size>limit)throw new Error("File size is outside the supported range.");
    const buffer=Buffer.alloc(before.size);
    let offset=0;
    while(offset<buffer.length){
      const {bytesRead}=await file.read(buffer,offset,buffer.length-offset,offset);
      if(!bytesRead)throw new Error("File changed while reading.");
      offset+=bytesRead;
    }
    const after=await file.stat();
    if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)throw new Error("File changed while reading.");
    return {name:basename(path),contentBase64:buffer.toString("base64")};
  }finally{await file.close();}
}
import {externalHttpUrl} from "./external-link";
import {parsePageViewerLink} from "@nexus/client/htmlPreview";
import {checkRequirements,requiredNodeRequirement,runInstall,setupPath,versionProbe} from "./local-setup";
import {attachmentInput} from "./attachment-input";
function registerIpc() {
  handle("hosts:list", () => registry.list());
  handle("external:open",async(raw)=>{await shell.openExternal(externalHttpUrl(raw));});
  handle("clipboard:copy",(raw)=>{if(typeof raw!=="string"||raw.length>2000000)throw new Error("Invalid clipboard text.");clipboard.writeText(raw);});
  handle("notification:configure",configureNotifications);
  handle("app:badge",count=>{
    if(typeof count!=="number"||!Number.isSafeInteger(count)||count<0)throw new Error("Invalid badge count.");
    app.dock?.setBadge(count?count>99?"99+":String(count):"");
  });
  // Cloud failures carry their own safe wording instead of the host-oriented default.
  const cloud=(channel:string,fn:(...args:any[])=>Promise<unknown>)=>handle(channel,async(...args)=>{
    try{return {value:await fn(...args)};}catch(error){return {error:connectMessage(error)};}
  });
  const notificationId=(value:unknown)=>{if(typeof value!=="number"||!Number.isSafeInteger(value)||value<1)throw new Error("Invalid notification.");return value;};
  cloud("connect:status",()=>connect.status());
  cloud("connect:sign-in",()=>connect.signIn());
  cloud("connect:sign-out",()=>connect.signOut());
  cloud("connect:inbox",(filter,before)=>connect.inbox(filter==="unread"?"unread":"all",before===null?null:notificationId(before)));
  cloud("connect:read",id=>connect.markRead(notificationId(id)));
  cloud("connect:read-all",id=>connect.markAllRead(notificationId(id)));
  handle("hosts:pair", (payload, name) => registry.pair(payload, name));
  handle("hosts:pair-local", localPair);
  handle("hosts:local-setup",localSetupInfo);
  handle("hosts:local-requirements",async()=>{
    const PATH=await setupPath();
    return checkRequirements(await requiredNodeRequirement(),versionProbe(PATH));
  });
  let installing=false;
  handle("hosts:install-local",async()=>{
    if(process.platform!=="darwin"||await detectedLocalCli())throw new Error("An existing installation must be connected instead.");
    const script=localSetupScript();
    if(!(await stat(script)).isFile())throw new Error("Local installer unavailable.");
    if(!window||installing)return false;
    installing=true;
    try{
      const answer=await dialog.showMessageBox(window,{type:"question",title:"Set up this Mac",message:"Install the latest Nexus Host and start it for your user account?",detail:"Installs into "+join(homedir(),".nexus")+" and starts a background service that runs your agents.",buttons:["Install","Cancel"],defaultId:0,cancelId:1});
      if(answer.response!==0)return false;
      await runInstall(script,await setupPath());
      return true;
    }finally{installing=false;}
  });
  handle("hosts:check", (serverId) => registry.check(id(serverId)));
  handle("provider:open-login",async(serverId,operationId)=>{
    const host=await registry.session(id(serverId));
    const op=await host.client.getProviderOperation(id(operationId));
    if(op.state!=="running"||op.action!=="login"||!op.authUrl)throw new Error("No active authorization link.");
    const url=new URL(op.authUrl);
    if(url.protocol!=="https:"||url.username||url.password)throw new Error("Unsupported authorization URL.");
    if(!window)return;
    const result=await dialog.showMessageBox(window,{type:"question",title:"Open provider login",message:"Open "+url.host+" in your browser?",detail:"Sign in to "+op.backend+" for "+host.profile.name+".",buttons:["Open browser","Cancel"],defaultId:0,cancelId:1});
    if(result.response!==0)return;
    const current=await registry.session(host.profile.serverId);
    if(current.profile.deviceId!==host.profile.deviceId)throw new Error("Host connection changed.");
    await shell.openExternal(url.href);
  });
  handle("hosts:disconnect", async (serverId) => {
    const key = id(serverId);
    closeHostStreams(key);
    await registry.disconnect(key);
  });
  handle("thread:pending-send", async (serverId, threadId) => {
    const key = id(serverId);
    await registry.session(key);
    return receipts.pending(key, id(threadId));
  });
  handle("thread:attach-file",async(serverId,threadId)=>{
    const host=await registry.session(id(serverId)),thread=id(threadId);
    if(!window||!host.info.capabilities.artifacts)return null;
    const snapshot=await host.client.getSnapshot(thread);
    if(snapshot.conversation.archivedAt)throw new Error("Thread is archived.");
    const selected=await chooseUpload("Attach a file to "+host.profile.name,"Upload to "+host.profile.origin,25*1024*1024);
    if(!selected)return null;
    const current=await registry.session(host.profile.serverId);
    if(current.profile.deviceId!==host.profile.deviceId)throw new Error("Host connection changed.");
    const result=await current.client.uploadArtifact(thread,{fileName:selected.name.slice(0,255),contentBase64:selected.contentBase64});
    if(result.conversationId!==thread||!result.artifactId)throw new NexusApiError("uncertain","Invalid attachment response");
    return result;
  });
  handle("thread:attach-bytes",async(target,fileName,bytes)=>{
    if(!target||typeof target!=="object")throw new Error("Invalid attachment target.");
    const serverId=id(target.serverId),deviceId=id(target.deviceId),thread=id(target.threadId);
    const input=attachmentInput(fileName,bytes);
    const host=await registry.session(serverId);
    if(host.profile.deviceId!==deviceId||!host.info.capabilities.artifacts)throw new Error("Attachment target is unavailable.");
    const snapshot=await host.client.getSnapshot(thread);
    if(snapshot.conversation.conversationId!==thread||snapshot.conversation.archivedAt)throw new Error("Thread is unavailable or archived.");
    const current=await registry.session(serverId);
    if(current.profile.deviceId!==deviceId)throw new Error("Host connection changed.");
    const result=await current.client.uploadArtifact(thread,input);
    if(result.conversationId!==thread||!result.artifactId)throw new NexusApiError("uncertain","Invalid attachment response");
    return result;
  });
  handle("thread:fetch-artifact",async(serverId,deviceId,artifactId)=>{
    const key=id(serverId),device=id(deviceId),artId=id(artifactId);
    const host=await registry.session(key);
    if(host.profile.deviceId!==device)throw new Error("Host connection changed.");
    const binary=await host.client.fetchAuthenticatedBinary(host.client.getArtifactContentUrl(artId),{maxBytes:25*1024*1024});
    return {bytes:binary.bytes,mimeType:binary.mimeType,sizeBytes:binary.sizeBytes};
  });
  handle("thread:save-artifact",async(serverId,deviceId,artifactId,fileName)=>{
    const key=id(serverId),device=id(deviceId),artId=id(artifactId);
    if(!window)return {saved:false};
    const host=await registry.session(key);
    if(host.profile.deviceId!==device)throw new Error("Host connection changed.");
    const safeName=typeof fileName==="string"?basename(fileName.replace(/\\/g,"/")).replace(/[\x00-\x1f\x7f]/g,"_").slice(0,255)||"artifact":"artifact";
    const chosen=await dialog.showSaveDialog(window,{defaultPath:safeName});
    if(chosen.canceled||!chosen.filePath)return {saved:false};
    const current=await registry.session(key);
    if(current.profile.deviceId!==device)throw new Error("Host connection changed.");
    const binary=await current.client.fetchAuthenticatedBinary(current.client.getArtifactContentUrl(artId),{maxBytes:25*1024*1024});
    await writeFile(chosen.filePath,binary.bytes,{mode:0o600});
    return {saved:true};
  });
  const workspacePath=(path:unknown)=>{
    if(typeof path!=="string"||!path||path.length>1024||path.startsWith("/")||path.includes("\\")||path.split("/").includes("..")||/[\x00-\x1f\x7f]/.test(path))throw new Error("Invalid file path.");
    return path;
  };
  // The built-in PDF viewer would otherwise suggest the blob's random id as the file name.
  const previewNames=new Map<string,string>();
  handle("preview:name",async(url,name)=>{
    if(typeof url!=="string"||!url.startsWith("blob:")||typeof name!=="string"||!name||name.length>255||/[/\\\x00-\x1f\x7f]/.test(name))throw new Error("Invalid preview name.");
    previewNames.set(url,name);
  });
  session.defaultSession.on("will-download",(_event,item)=>{
    const name=previewNames.get(item.getURL().split("#")[0]!);
    if(name)item.setSaveDialogOptions({defaultPath:join(app.getPath("downloads"),name)});
  });
  handle("workspace:local",async(serverId,scope:WorkspaceScope,value,action)=>{
    const path=workspacePath(value);
    if(action!=="check"&&action!=="open"&&action!=="reveal")throw new Error("Invalid file action.");
    const host=await registry.session(id(serverId));
    const source=await workspaceSource(host.client,scope);
    const file=await localFile(host.client,host.profile.origin,source,scope.kind==="thread"?scope.threadId:null,path);
    if(!file)return {available:false,openable:false};
    if(action==="reveal")shell.showItemInFolder(file.path);
    if(action==="open"){
      if(!file.openable)throw new Error("Open this file type from Finder.");
      const failure=await shell.openPath(file.path);
      if(failure)throw new Error(failure);
    }
    return {available:true,openable:file.openable};
  });
  handle("workspace:save",async(serverId,scope:WorkspaceScope,value)=>{
    if(!window)return {saved:false};
    const path=workspacePath(value);
    const host=await registry.session(id(serverId));
    const chosen=await dialog.showSaveDialog(window,{defaultPath:basename(path)});
    if(chosen.canceled||!chosen.filePath)return {saved:false};
    const current=await registry.session(host.profile.serverId);
    if(current.profile.deviceId!==host.profile.deviceId)throw new Error("Host connection changed.");
    const source=await workspaceSource(current.client,scope);
    const binary=await current.client.fetchAuthenticatedBinary(current.client.getFileDownloadUrl(source,path),{maxBytes:25*1024*1024});
    await writeFile(chosen.filePath,binary.bytes,{mode:0o600});
    return {saved:true};
  });
  handle("workspace:upload",async(serverId,scope:WorkspaceScope,directory,rootToken)=>{
    const host=await registry.session(id(serverId));
    if(typeof directory!=="string"||directory.length>1024||directory.startsWith("/")||directory.includes("\\")||directory.split("/").includes("..")||/[\x00-\x1f\x7f]/.test(directory))throw new Error("Invalid directory.");
    if(typeof rootToken!=="string"||!/^[a-f0-9]{64}$/.test(rootToken))throw new Error("Invalid root token.");
    const source=await workspaceSource(host.client,scope);
    const listing=await host.client.listFiles(source,directory);
    if(!listing.write||listing.write.rootToken!==rootToken)throw new Error("File scope changed.");
    const selected=await chooseUpload("Upload to "+host.profile.name,"Destination: "+host.profile.origin+" / "+(listing.path||"/"),Math.min(5*1024*1024,listing.write.maxUploadBytes),true);
    if(!selected)return null;
    if(!selected.name||/[\\/\x00-\x1f\x7f]/.test(selected.name))throw new Error("Invalid file name.");
    const current=await registry.session(host.profile.serverId);
    if(current.profile.deviceId!==host.profile.deviceId)throw new Error("Host connection changed.");
    const verified=await workspaceSource(current.client,scope);
    if(JSON.stringify(verified)!==JSON.stringify(source))throw new Error("File scope changed.");
    return current.client.mutateFile(verified,rootToken,{action:"upload",path:listing.path?listing.path+"/"+selected.name:selected.name,contentBase64:selected.contentBase64});
  });
  handle("thread:forget-pending", async(serverId,threadId,requestId)=>{
    const key=id(serverId),thread=id(threadId),request=id(requestId);
    await registry.session(key);
    return receipts.exclusive(key,thread,async()=>{
      const pending=await receipts.pending(key,thread);
      if(!pending||pending.requestId!==request)return false;
      if(!window)return false;
      const result=await dialog.showMessageBox(window,{
        type:"warning",title:"Clear unresolved request?",
        message:"The host may already have accepted this operation.",
        detail:"Check the original operation on the host first (history, queue, branches or project operations). Clearing only removes the local receipt; it does not cancel server work. A new submission could create a duplicate.",
        buttons:["Keep request","Clear local receipt"],defaultId:0,cancelId:0
      });
      if(result.response!==1)return false;
      await receipts.finish(key,thread,pending);
      return true;
    });
  });
  handle("api:call", async (serverId, method, args) => {
    const key = id(serverId);
    const host = await registry.session(key);
    try{return await invokeOperation(host.client, key, host.profile.deviceId, receipts, method, args);}
    catch(error){registry.observeFailure(host,error);throw error;}
  });
  handle("thread:subscribe", async (serverId, threadId, subscriptionId, after) => {
    const key = id(serverId), thread = id(threadId), subscription = id(subscriptionId);
    if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid stream cursor.");
    closeStream(subscription);
    if (streams.size >= MAX_STREAMS) {
      const oldest = streams.keys().next().value;
      if (oldest !== undefined) closeStream(oldest);
    }
    const epoch = ++nextStreamEpoch;
    const entry: StreamEntry = { id: subscription, serverId: key, client: null, epoch };
    streams.set(subscription, entry);
    const host = await registry.session(key);
    if (streams.get(subscription)?.epoch !== epoch || !window) return;
    const contents = window.webContents;
    const notice = (value: StreamNotice) => {
      if (streams.get(subscription)?.epoch === epoch && !contents.isDestroyed()) contents.send("thread:notice", value);
    };
    const client = new ConversationSseClient({
      origin: host.profile.origin, token: host.token, conversationId: thread, initialSeq: after,
      onEvent: event => notice({ kind: "event", subscriptionId: subscription, serverId: key, threadId: thread, event }),
      onStateChange: state => notice({ kind: "state", subscriptionId: subscription, serverId: key, threadId: thread, state }),
      onUnauthorized: () => { closeHostStreams(key); void registry.check(key).catch(() => {}); },
      onSecurityError: () => { closeHostStreams(key); void registry.check(key).catch(() => {}); },
    });
    entry.client = client;
    client.start();
  });
  handle("thread:unsubscribe", (subscriptionId) => {
    closeStream(id(subscriptionId));
  });
}
function createWindow() {
  const stateFile = join(app.getPath("userData"), "window-state.json");
  const saved = readWindowState(stateFile, screen.getAllDisplays().map(display => display.workArea));
  window = new BrowserWindow({
    width: 1440, height: 900, ...saved?.bounds, minWidth: 960, minHeight: 620,
    title: "Nexus Desktop", titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 17 }, backgroundColor: "#f6f7f9",
    webPreferences: { preload: join(__dirname, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, plugins: true /* built-in PDF viewer */ }
  });
  if (saved?.maximized) window.maximize();
  const created = window;
  created.on("close", () => writeWindowState(stateFile, { bounds: created.getNormalBounds(), maximized: created.isMaximized() }));
  attachContextMenu(created);
  // No window is ever opened. A link clicked in a page is routed instead.
  window.webContents.setWindowOpenHandler(({url}) => {
    const link=parsePageViewerLink(url);
    if(link?.externalUrl)void Promise.resolve().then(()=>shell.openExternal(externalHttpUrl(link.externalUrl))).catch(()=>{});
    else if(link)created.webContents.send("page:link",link);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.on("closed", () => { closeStream(); stopNotifications(); window = null; });
  void window.loadURL(APP_URL);
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { window?.show(); window?.focus(); });
  void app.whenReady().then(async () => {
    registry = new HostRegistry(join(app.getPath("userData"), "hosts.json"), {
      available: async () => process.platform !== "linux" && await safeStorage.isAsyncEncryptionAvailable(),
      encrypt: text => safeStorage.encryptStringAsync(text),
      decrypt: async bytes => (await safeStorage.decryptStringAsync(bytes)).result
    });
    await registry.load();
    connect = new DesktopConnect({
      directory: app.getPath("userData"),
      storage: { encrypt: text => safeStorage.encryptStringAsync(text), decrypt: async bytes => (await safeStorage.decryptStringAsync(bytes)).result },
      openBrowser: url => shell.openExternal(url)
    });
    receipts = new SendReceipts(join(app.getPath("userData"), "pending-sends"));
    const root = resolve(__dirname, "renderer");
    protocol.handle("nexus", request => {
      const url = new URL(request.url);
      if (url.hostname !== "app" || request.method !== "GET" || url.search || url.hash) return new Response(null, { status: 404 });
      const filename = resolve(root, "." + decodeURIComponent(url.pathname));
      if (!filename.startsWith(root + sep)) return new Response(null, { status: 404 });
      return net.fetch(pathToFileURL(filename).href);
    });
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    registerIpc();
    createWindow();
    buildAppMenu(command => { window?.show(); window?.webContents.send("app:command", command); });
    configureDesktopUpdates();
  }).catch(() => { dialog.showErrorBox("Nexus Desktop", "Unable to initialize the local application. Existing credentials were not modified."); app.quit(); });
  app.on("activate", () => { if (!window && app.isReady() && registry) createWindow(); });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit",()=>{closeStream();stopNotifications();});
}
