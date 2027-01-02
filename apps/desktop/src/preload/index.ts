import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge, StreamNotice, ThreadLocation } from "../shared/bridge";

const bridge: DesktopBridge = {
  listHosts: () => ipcRenderer.invoke("hosts:list"),
  configureNotifications:(enabled,includeTitle)=>ipcRenderer.invoke("notification:configure",enabled,includeTitle),
  connectStatus:()=>ipcRenderer.invoke("connect:status"),
  connectSignIn:()=>ipcRenderer.invoke("connect:sign-in"),
  connectSignOut:()=>ipcRenderer.invoke("connect:sign-out"),
  connectInbox:(filter,before)=>ipcRenderer.invoke("connect:inbox",filter,before),
  connectRead:id=>ipcRenderer.invoke("connect:read",id),
  connectReadAll:throughId=>ipcRenderer.invoke("connect:read-all",throughId),
  setBadge:count=>ipcRenderer.invoke("app:badge",count),
  onCommand:listener=>{
    const callback=(_event:Electron.IpcRendererEvent,command:Parameters<typeof listener>[0])=>listener(command);
    ipcRenderer.on("app:command",callback);
    return ()=>ipcRenderer.removeListener("app:command",callback);
  },
  onPageLink:listener=>{
    const callback=(_event:unknown,link:Parameters<typeof listener>[0])=>listener(link);
    ipcRenderer.on("page:link",callback);
    return ()=>ipcRenderer.removeListener("page:link",callback);
  },
  onNotificationThread:listener=>{
    const callback=(_event:Electron.IpcRendererEvent,target:ThreadLocation)=>listener(target);
    ipcRenderer.on("notification:thread",callback);
    return ()=>ipcRenderer.removeListener("notification:thread",callback);
  },
  pairHost: (payload, name) => ipcRenderer.invoke("hosts:pair", payload, name),
  pairLocal: (useDetected=false) => ipcRenderer.invoke("hosts:pair-local",useDetected),
  localSetupInfo:()=>ipcRenderer.invoke("hosts:local-setup"),
  localRequirements:()=>ipcRenderer.invoke("hosts:local-requirements"),
  installLocalHost:()=>ipcRenderer.invoke("hosts:install-local"),
  checkHost: id => ipcRenderer.invoke("hosts:check", id),
  pendingSend: (id, thread) => ipcRenderer.invoke("thread:pending-send", id, thread),
  forgetPending: (id, thread, requestId) => ipcRenderer.invoke("thread:forget-pending", id, thread, requestId),
  attachFile: (id,thread) => ipcRenderer.invoke("thread:attach-file",id,thread),
  attachBytes:(target,fileName,bytes)=>ipcRenderer.invoke("thread:attach-bytes",target,fileName,bytes),
  fetchArtifact:(id,deviceId,artifactId)=>ipcRenderer.invoke("thread:fetch-artifact",id,deviceId,artifactId),
  saveArtifact:(id,deviceId,artifactId,fileName)=>ipcRenderer.invoke("thread:save-artifact",id,deviceId,artifactId,fileName),
  uploadWorkspaceFile: (id,scope,directory,token) => ipcRenderer.invoke("workspace:upload",id,scope,directory,token),
  namePreview:(url,name)=>ipcRenderer.invoke("preview:name",url,name),
  localWorkspaceFile:(id,scope,path,action)=>ipcRenderer.invoke("workspace:local",id,scope,path,action),
  saveWorkspaceFile:(id,scope,path)=>ipcRenderer.invoke("workspace:save",id,scope,path),
  disconnect: id => ipcRenderer.invoke("hosts:disconnect", id),
  openProviderLogin:(id,operationId)=>ipcRenderer.invoke("provider:open-login",id,operationId),
  openExternal:url=>ipcRenderer.invoke("external:open",url),
  copyText:text=>ipcRenderer.invoke("clipboard:copy",text),
  call: (id, operation, ...args) => ipcRenderer.invoke("api:call", id, operation, args),
  subscribe: (id, thread, subscription, after) => ipcRenderer.invoke("thread:subscribe", id, thread, subscription, after),
  unsubscribe: subscription => ipcRenderer.invoke("thread:unsubscribe", subscription),
  onStream: listener => {
    const callback = (_event: Electron.IpcRendererEvent, notice: StreamNotice) => listener(notice);
    ipcRenderer.on("thread:notice", callback);
    return () => ipcRenderer.removeListener("thread:notice", callback);
  }
};
contextBridge.exposeInMainWorld("nexus", bridge);
