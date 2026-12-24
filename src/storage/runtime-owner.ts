import fs from "node:fs";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";

// Hold a separate SQLite exclusive transaction for the entire gateway lifetime.
// The OS releases it on process death; never infer ownership from a stale PID
// or hold a transaction on the application DB itself.
export function acquireRuntimeOwner(databasePath:string):{close:()=>void}{
  if(databasePath===":memory:")return {close:()=>{}};
  const resolved=fs.existsSync(databasePath)?fs.realpathSync(databasePath):
    path.join(fs.realpathSync(path.dirname(databasePath)),path.basename(databasePath));
  const lockPath=resolved+".owner.sqlite3";
  try{fs.closeSync(fs.openSync(lockPath,"wx",0o600));}
  catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
  if(!fs.lstatSync(lockPath).isFile()||fs.realpathSync(lockPath)!==lockPath)throw Error("invalid_runtime_owner_lock");
  const owner=new DatabaseSync(lockPath);
  try{
    owner.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  }catch(error){owner.close();throw Error("runtime_database_already_owned",{cause:error});}
  let closed=false;
  return {close:()=>{if(closed)return;closed=true;owner.close();}};
}
