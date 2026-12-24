import type { DatabaseSync } from "node:sqlite";

export type WorktreeOperationKey={workspaceId:string;actorId:string;projectId:string;requestId:string};
export type WorktreeOperationRecord={
  fingerprint:string;
  action:"create"|"remove";
  status:"running"|"succeeded"|"failed"|"interrupted";
  httpStatus:number|null;
  body:Record<string,unknown>|null;
};

export class WorktreeOperationRepository {
  constructor(private readonly db:DatabaseSync){}
  get(key:WorktreeOperationKey):WorktreeOperationRecord|null {
    const row=this.db.prepare(`
      SELECT fingerprint,action,status,http_status AS httpStatus,body_json AS bodyJson
      FROM worktree_operations WHERE workspace_id=? AND actor_id=? AND project_id=? AND request_id=?
    `).get(key.workspaceId,key.actorId,key.projectId,key.requestId) as
      (Omit<WorktreeOperationRecord,"body">&{bodyJson:string|null})|undefined;
    if(!row)return null;
    const {bodyJson,...record}=row;
    return {...record,body:bodyJson?JSON.parse(bodyJson):null};
  }

  reserve(key:WorktreeOperationKey,fingerprint:string,action:WorktreeOperationRecord["action"]) {
    // INSERT is the atomic claim; only its winner may execute Git.
    const inserted=this.db.prepare(`
      INSERT INTO worktree_operations(workspace_id,actor_id,project_id,request_id,fingerprint,action,status)
      VALUES(?,?,?,?,?,?,'running') ON CONFLICT DO NOTHING
    `).run(key.workspaceId,key.actorId,key.projectId,key.requestId,fingerprint,action);
    const record=this.get(key);
    if(!record)throw new Error("worktree_operation_receipt_missing");
    return {created:inserted.changes===1,record};
  }

  finish(key:WorktreeOperationKey,input:{status:Exclude<WorktreeOperationRecord["status"],"running">;httpStatus:number;body:Record<string,unknown>}) {
    const updated=this.db.prepare(`
      UPDATE worktree_operations SET status=?,http_status=?,body_json=?
      WHERE workspace_id=? AND actor_id=? AND project_id=? AND request_id=? AND status='running'
    `).run(input.status,input.httpStatus,JSON.stringify(input.body),key.workspaceId,key.actorId,key.projectId,key.requestId);
    if(updated.changes!==1)throw new Error("worktree_operation_not_running");
  }

  interruptRunning(workspaceId:string) {
    this.db.prepare(`
      UPDATE worktree_operations SET status='interrupted',http_status=409,body_json=?
      WHERE workspace_id=? AND status='running'
    `).run(JSON.stringify({error:"worktree_operation_interrupted"}),workspaceId);
  }

  hasRunning(workspaceId:string,projectId:string):boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM worktree_operations WHERE workspace_id=? AND project_id=? AND status='running'")
      .get(workspaceId,projectId));
  }
}
