import {describe,expect,it} from "vitest";
import type {EventLogEntry,RestartRuntimeStateEntry} from "../../src/storage/types.js";
import type {HostUpdate} from "../../src/storage/host-repository.js";
import {startupOperation,startupOutcome} from "../../src/runtime/restart-activity.js";

const requestId="11111111-1111-4111-8111-111111111111";
const another="22222222-2222-4222-8222-222222222222";
const state=(patch:Partial<RestartRuntimeStateEntry>={}):RestartRuntimeStateEntry=>({
  generation:1,state:"restarting",requestId,ownerPid:123,updatedAt:"2026-12-06 05:00:00",...patch
});
const schedule=(id=requestId):EventLogEntry=>({id:1,workspaceId:"default",source:"system",eventType:"system.restart_scheduled",payloadJson:JSON.stringify({requestId:id}),createdAt:"2026-12-06 05:00:00"});
const update=(patch:Partial<HostUpdate>={}):HostUpdate=>({operationId:requestId,sourceRevision:"a".repeat(40),targetRevision:"b".repeat(40),state:"completed",failureCode:null,startedAt:"2026-12-06T05:00:00Z",updatedAt:"2026-12-06T05:01:00Z",...patch});

describe("restart activity evidence",()=>{
  it("correlates a scheduled restart to startup readiness without guessing from nearby events",()=>{
    const operation=startupOperation(state(),schedule(),null)!;
    expect(operation).toEqual({requestId,operationKind:"restart",scheduled:true});
    expect(startupOutcome(operation,null)).toBe("completed");
    for(const record of [undefined,schedule(another),{...schedule(),payloadJson:"broken"}]){
      expect(startupOutcome(startupOperation(state(),record,null)!,null)).toBe("interrupted");
    }
    expect(startupOperation(state({state:"idle"}),schedule(),null)).toBeNull();
    expect(startupOperation(state({state:"failed"}),schedule(),null)).toBeNull();
    expect(startupOperation(state({requestId:"drain-in-progress"}),schedule(),null)).toBeNull();
    expect(startupOutcome(startupOperation(state({state:"draining"}),schedule(),null)!,null)).toBe("interrupted");
  });
  it("correlates an interrupted preparation without inventing a scheduled restart",()=>{
    const operation=startupOperation(state({state:"idle"}),undefined,update({state:"building"}))!;
    expect(operation).toEqual({requestId,operationKind:"update",scheduled:false});
    expect(startupOutcome(operation,update({state:"interrupted"}))).toBe("interrupted");
  });
  it("requires the exact completed host update receipt rather than successful process startup alone",()=>{
    const operation=startupOperation(state(),schedule(),update({state:"restarting"}))!;
    expect(operation.operationKind).toBe("update");
    expect(startupOutcome(operation,update())).toBe("completed");
    for(const receipt of [null,update({operationId:another}),update({state:"interrupted"}),update({state:"failed"})]){
      expect(startupOutcome(operation,receipt)).toBe("interrupted");
    }
  });
});
