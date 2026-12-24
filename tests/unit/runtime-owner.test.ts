import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {describe,it,expect} from "vitest";
import {acquireRuntimeOwner} from "../../src/storage/runtime-owner.js";
describe("gateway database ownership",()=>{
  it("excludes another owner and releases ownership when closed",()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"nexus-db-owner-"));
    const db=path.join(dir,"nexus.sqlite3");
    const owner=acquireRuntimeOwner(db);
    try{
      expect(()=>acquireRuntimeOwner(db)).toThrow("runtime_database_already_owned");
      expect(fs.existsSync(db)).toBe(false);
      owner.close();
      const next=acquireRuntimeOwner(db);next.close();
    }finally{owner.close();fs.rmSync(dir,{recursive:true,force:true});}
  });
});
