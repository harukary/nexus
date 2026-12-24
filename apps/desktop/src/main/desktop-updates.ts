import { app, autoUpdater, dialog, Menu, MenuItem, net } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isNewerRelease } from "./update-version";

// Only the signed stable package includes this marker in its signed Resources.
// Never derive an update URL from a connected host, renderer, or user config.
const feed="https://github.com/harukary/nexus/releases/latest/download/Nexus-Desktop-darwin-arm64-releases.json";

export function configureDesktopUpdates(){
  if(process.platform!=="darwin")return;
  const menu=Menu.getApplicationMenu();
  const appMenu=menu?.items[0]?.submenu;
  if(!menu||!appMenu)return;

  let enabled=app.isPackaged&&process.arch==="arm64"&&existsSync(join(process.resourcesPath,"nexus-desktop-stable-release"));
  let checking=false,manual=false,downloaded=false,prompting=false;
  const info=(message:string)=>void dialog.showMessageBox({type:"info",title:"Nexus Desktop",message}).catch(()=>{});
  const prompt=async()=>{
    if(prompting)return;
    prompting=true;
    try{
      const result=await dialog.showMessageBox({
        type:"info",title:"Nexus Desktop update",message:"A Desktop update is ready.",
        detail:"Restart Desktop to install it, or install on the next launch. Running host tasks will continue.",
        buttons:["Restart Desktop","Later"],defaultId:1,cancelId:1
      });
      if(result.response===0)autoUpdater.quitAndInstall();
    }catch{info("The update could not be installed. You can replace Desktop using the signed release package.");}
    finally{prompting=false;}
  };
  const failure=()=>{
    const notify=manual;checking=false;manual=false;
    if(notify)info("Unable to check for or download an update. Try again later.");
  };
  const upToDate=()=>{
    const notify=manual;checking=false;manual=false;
    if(notify)info("Nexus Desktop is up to date.");
  };
  const download=async()=>{
    const response=await net.fetch(feed,{cache:"no-store",signal:AbortSignal.timeout(30000)});
    if(!response.ok)throw new Error("update_feed_unavailable");
    if(isNewerRelease(await response.json(),app.getVersion()))autoUpdater.checkForUpdates();
    else upToDate();
  };
  const check=(requested:boolean)=>{
    if(!enabled){if(requested)info("Automatic updates are available only in the signed stable macOS release.");return;}
    if(downloaded){if(requested)void prompt();return;}
    if(checking){if(requested)manual=true;return;}
    checking=true;manual=requested;
    void download().catch(failure);
  };
  if(enabled){
    autoUpdater.on("error",failure);
    autoUpdater.on("update-not-available",upToDate);
    autoUpdater.on("update-downloaded",()=>{
      checking=false;manual=false;downloaded=true;
      void prompt();
    });
    try{autoUpdater.setFeedURL({url:feed,serverType:"json"});}
    catch{enabled=false;}
  }
  appMenu.insert(1,new MenuItem({id:"desktop-check-updates",label:"Check for Updates…",click:()=>check(true)}));
  Menu.setApplicationMenu(menu);
  if(enabled){
    const initial=setTimeout(()=>check(false),15000);
    const interval=setInterval(()=>check(false),6*60*60*1000);
    app.once("before-quit",()=>{clearTimeout(initial);clearInterval(interval);});
  }
}
