import fs from "node:fs";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {assertSyncPathWithinRoot} from "./sync-tree.js";

/** A persistent private SQLite file, not a lockfile to unlink. SQLite's OS
 * locks are released when the owner exits, including abrupt termination. */
export function acquireHookLock(root:string,file:string):()=>void {
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  assertSyncPathWithinRoot(root,file);
  // Do not open/close another descriptor to an existing SQLite lock file:
  // POSIX record locks are process-scoped, and SQLite owns its descriptors.
  try {fs.writeFileSync(file,"",{flag:"wx",mode:0o600});}
  catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077)!==0||stat.uid!==process.getuid?.())
    throw new Error("Invalid Hook lock");
  const db=new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  } catch(error) {
    db.close();
    throw error;
  }
  return ()=>db.close();
}
