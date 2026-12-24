import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach,describe,expect,it} from "vitest";
import {isPinnedExecutable,releaseAgentBrowserVersion} from "../../scripts/cli/browser/browser-session.mjs";

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});
const pinned="node_modules/.pnpm/@agent-browser+cli-test-arch@1.0.0/node_modules/@agent-browser/cli-test-arch/bin/agent-browser";

describe("browser daemon executable identity",()=>{
  it("accepts the same pinned binary from another release of this installation only",()=>{
    const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"nexus-browser-release-")));roots.push(home);
    const binary=(release:string,relative=pinned)=>path.join(home,"runtime/releases",release,relative);
    const current=binary("new");
    fs.mkdirSync(path.dirname(current),{recursive:true});fs.writeFileSync(current,"binary");
    expect(isPinnedExecutable(current,current,home)).toBe(true);
    expect(isPinnedExecutable(binary("old"),current,home)).toBe(true);
    expect(isPinnedExecutable(binary("old",pinned.replace("1.0.0","0.9.0")),current,home)).toBe(false);
    expect(isPinnedExecutable(path.join(home,"elsewhere",pinned),current,home)).toBe(false);
    expect(isPinnedExecutable(binary("old/nested"),current,home)).toBe(false);
    expect(releaseAgentBrowserVersion(binary("old",pinned.replace("1.0.0","0.9.0")),home)).toBe("0.9.0");
    expect(releaseAgentBrowserVersion(path.join(home,"elsewhere",pinned),home)).toBeNull();
    expect(releaseAgentBrowserVersion(binary("old","bin/agent-browser"),home)).toBeNull();
  });
});
