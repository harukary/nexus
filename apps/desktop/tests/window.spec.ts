import { _electron as electron, test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";

test("packaged renderer starts with a restricted bridge and a connection form", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nexus-desktop-qa-"));
  const instance = await electron.launch(process.env.NEXUS_DESKTOP_PACKAGED==="1"?{
    executablePath:resolve("out/Nexus Desktop-darwin-arm64/Nexus Desktop.app/Contents/MacOS/Nexus Desktop"),args:["--user-data-dir="+directory]
  }:{args:[resolve("."),"--user-data-dir="+directory]});
  try {
    const page = await instance.firstWindow();
    await expect(page.getByRole("heading", {name:"Your AI workspace"})).toBeVisible();
    const security = await page.evaluate(() => ({
      require: typeof (window as any).require,
      process: typeof (window as any).process,
      token: typeof (window.nexus as any).token,
      bridge: typeof window.nexus.listHosts
    }));
    expect(security).toEqual({require:"undefined",process:"undefined",token:"undefined",bridge:"function"});
    if(process.platform==="darwin"){
      const updater=await instance.evaluate(({Menu,autoUpdater})=>({
        menu:!!Menu.getApplicationMenu()?.items[0]?.submenu?.getMenuItemById("desktop-check-updates"),
        feed:autoUpdater.getFeedURL()
      }));
      expect(updater.menu).toBe(true);
      const stable=process.env.NEXUS_DESKTOP_PACKAGED==="1"&&existsSync(resolve("out/Nexus Desktop-darwin-arm64/Nexus Desktop.app/Contents/Resources/nexus-desktop-stable-release"));
      expect(updater.feed??"").toBe(stable?"https://github.com/harukary/nexus/releases/latest/download/Nexus-Desktop-darwin-arm64-releases.json":"");
    }
    await page.getByRole("button", {name:"Connect a host",exact:true}).click();
    await expect(page.getByRole("heading", {name:"Hosts",exact:true,level:1})).toBeVisible();
    await expect(page.getByRole("button", {name:"Connect local Nexus",exact:true})).toBeVisible();
    const setup=await page.evaluate(()=>window.nexus.localSetupInfo());
    expect(setup.ok).toBe(true);
    if(setup.ok){
      expect(setup.value.installerAvailable).toBe(process.platform==="darwin");
      expect(Object.keys(setup.value).sort()).toEqual(["detected","installerAvailable"]);
    }
    await expect(page.getByRole("button",{name:"Check installation",exact:true})).toBeVisible();
    for(const colorScheme of ["light","dark"] as const){
      await page.emulateMedia({colorScheme});
      const contrast=await page.evaluate(()=>{
        const style=getComputedStyle(document.documentElement);
        const luminance=(key:string)=>{
          let hex=style.getPropertyValue("--"+key).trim().slice(1);
          if(hex.length===3)hex=hex.split("").map(c=>c+c).join("");
          return [0,2,4].map(i=>parseInt(hex.slice(i,i+2),16)/255)
            .map(n=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4)
            .reduce((sum,n,i)=>sum+n*[.2126,.7152,.0722][i]!,0);
        };
        const ratio=(a:string,b:string)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
        const surfaces=["canvas","chrome","subtle","select"];
        return {text:Math.min(...["fg","muted","running","attention","error","success"].flatMap(fg=>surfaces.map(bg=>ratio(fg,bg)))),focus:Math.min(...surfaces.map(bg=>ratio("focus",bg))),control:Math.min(...surfaces.map(bg=>ratio("control-border",bg)))};
      });
      expect(contrast.text).toBeGreaterThanOrEqual(4.5);
      expect(contrast.focus).toBeGreaterThanOrEqual(3);
      expect(contrast.control).toBeGreaterThanOrEqual(3);
      await page.screenshot({path:"test-results/connections-"+colorScheme+".png"});
    }
  } finally {
    await instance.close();
    await rm(directory,{recursive:true,force:true});
  }
});
