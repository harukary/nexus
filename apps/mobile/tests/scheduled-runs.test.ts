import {describe,expect,it,vi} from "vitest";
import type {AutomationDefinition,ScheduledRun,TaskExecution} from "@nexus/client/types";
import {scheduledRunActive,scheduledRunStatus,executionDate,executionTitle,mergeExecutions} from "@nexus/client/scheduledRuns";
import {NexusApiClient} from "@nexus/client/client";
import {QueryClient} from "@tanstack/react-query";
import {automationDefinitionIssue,automationDefinitionLabel,automationRunPresentation,matchesAutomationFilter,manualRunSlot,submitManualRun} from "@nexus/client/automations";
const run:ScheduledRun={id:"run",seq:1,kind:"scheduled",jobId:"job",jobName:"Fixture",mode:"manual",targetKind:"new_each_run",
  scheduledForMs:null,startedAtMs:1,finishedAtMs:2,dispatchDurationMs:1,state:"accepted",reasonCode:null,conversationId:"conv",
  anchorMessageId:5,projectId:null,backendKind:"codex",turnId:"turn",turnStatus:"running",turnUpdatedAt:null,definitionAvailable:false};
describe("scheduled execution presentation",()=>{
  it("keeps only the same host, operator, definition and revision on a manual retry",async()=>{
    const cache=new QueryClient();
    const slot=manualRunSlot("host","phone","job","revision");
    const newId=vi.fn().mockReturnValueOnce("original").mockReturnValueOnce("next");
    const lost=async()=>{throw new Error("unconfirmed");};
    try{
      await expect(submitManualRun(cache,slot,newId,lost)).rejects.toThrow("unconfirmed");
      expect(cache.getQueryData(slot.queryKey)).toBe("original");
      for(const other of [
        manualRunSlot("other","phone","job","revision"),manualRunSlot("host","other","job","revision"),
        manualRunSlot("host","phone","other","revision"),manualRunSlot("host","phone","job","other")
      ])expect(cache.getQueryData(other.queryKey)).toBeUndefined();
      const retry=manualRunSlot("host","phone","job","revision");
      const received=await submitManualRun(cache,retry,newId,async runId=>({status:"queued",runId}));
      expect(received.runId).toBe("original");
      expect(cache.getQueryData(slot.queryKey)).toBeNull();
      await expect(submitManualRun(cache,slot,newId,lost)).rejects.toThrow("unconfirmed");
      expect(cache.getQueryData(slot.queryKey)).toBe("next");
    }finally{cache.clear();}
  });
  it("never treats dispatch acceptance or absent native state as completion",()=>{
    expect(scheduledRunStatus(run)).toBe("Running");
    expect(scheduledRunActive(run)).toBe(true);
    expect(scheduledRunStatus({...run,turnStatus:"unknown"})).toBe("Accepted · turn unconfirmed");
    expect(scheduledRunActive({...run,turnStatus:"unknown"})).toBe(false);
    expect(scheduledRunStatus({...run,turnStatus:"completed"})).toBe("Completed");
    expect(scheduledRunStatus({...run,turnStatus:"failed"})).toBe("Turn failed");
    expect(scheduledRunStatus({...run,turnStatus:"interrupted"})).toBe("Turn interrupted");
    expect(scheduledRunStatus({...run,state:"skipped",turnStatus:null})).toBe("Skipped");
    expect(scheduledRunStatus({...run,state:"uncertain",turnStatus:null})).toBe("Acceptance unconfirmed");
    expect(scheduledRunActive({...run,state:"dispatching",turnStatus:null})).toBe(true);
    expect(scheduledRunStatus({...run,mode:"event",state:"queued",turnStatus:null})).toBe("Queued");
    expect(scheduledRunActive({...run,mode:"event",state:"queued",turnStatus:null})).toBe(true);
    expect(scheduledRunStatus({...run,actionKind:"command",taskStatus:"succeeded",turnStatus:null})).toBe("Completed");
    expect(scheduledRunStatus({...run,actionKind:"command",taskStatus:null,turnStatus:null})).toBe("Accepted · task unconfirmed");
  });
  it("orders mixed execution records by actual UTC observation time",()=>{
    const task:TaskExecution={id:"task",status:"succeeded",createdAt:"2026-01-01 00:00:00",updatedAt:"2026-01-01 00:01:00",startedAt:null,
      finishedAt:"2026-01-01 00:01:00",exitCode:0,conversationId:null,projectId:null,goalId:null,logsAvailable:false};
    expect(executionDate(task.finishedAt)?.toISOString()).toBe("2026-01-01T00:01:00.000Z");
    expect(mergeExecutions([task],[{...run,turnUpdatedAt:"2026-01-01T00:02:00Z"}]).map(r=>r.id)).toEqual(["run","task"]);
  });
  it("keeps the definition trigger separate from execution mode in Activity history",async()=>{
    const runs:ScheduledRun[]=[
      {...run,id:"manual-event",triggerKind:"event"},
      {...run,id:"automatic-event",triggerKind:"event",mode:"event"},
      {...run,id:"manual-schedule",triggerKind:"schedule"},
      {...run,id:"automatic-schedule",triggerKind:"schedule",mode:"scheduled"}
    ];
    const client=new NexusApiClient({origin:"https://host.test",token:"fixture",
      fetchImpl:async()=>Response.json({runs,nextBeforeSeq:null})});
    expect((await client.listScheduledRuns()).runs.map(row=>[row.id,row.mode,executionTitle(row)])).toEqual([
      ["manual-event","manual","Event · Fixture"],
      ["automatic-event","event","Event · Fixture"],
      ["manual-schedule","manual","Scheduled · Fixture"],
      ["automatic-schedule","scheduled","Scheduled · Fixture"]
    ]);
  });
  it("keeps legacy and unknown definitions visible without treating them as a Schedule",async()=>{
    const fixtures=[
      {id:"legacy",trigger:{kind:"hook",event:"turn.completed"}},
      {id:"unknown",trigger:{kind:"future"}},
      {id:"schedule",trigger:{kind:"schedule",schedule:{kind:"every",everySec:60}},action:{kind:"agent"}},
      {id:"event",trigger:{kind:"event",event:"turn.completed"},action:{kind:"agent"}}
    ] as unknown as AutomationDefinition[];
    const fetchImpl=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>Response.json(fixtures));
    const client=new NexusApiClient({origin:"https://host.test",token:"fixture",fetchImpl});
    const rows=await client.listAutomations();
    expect(rows.filter(d=>matchesAutomationFilter(d,"event")).map(d=>d.id)).toEqual(["legacy","unknown","event"]);
    expect(rows.filter(d=>matchesAutomationFilter(d,"schedule")).map(d=>d.id)).toEqual(["legacy","unknown","schedule"]);
    expect(rows.map(automationDefinitionIssue)).toEqual(["Host update required","Unknown trigger type",null,null]);
    expect(rows.map(automationDefinitionLabel)).toEqual([
      "Host update required","Unknown trigger type",expect.stringMatching(/^Schedule · /),"Event · Turn completed · Agent"
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe("https://host.test/api/automation/definitions");
    expect([].filter(d=>matchesAutomationFilter(d,"event"))).toEqual([]);
  });
  it("does not infer a Schedule from a legacy, malformed, or unspecified manual run",()=>{
    expect(automationRunPresentation({triggerKind:"hook",mode:"manual"})).toEqual({trigger:"legacy",mode:"manual",warning:"Host update required"});
    const legacy={...run,mode:"hook"} as unknown as ScheduledRun;
    expect(executionTitle(legacy)).toBe("Host update required · Fixture");
    expect(automationRunPresentation({mode:"manual"})).toEqual({trigger:"unknown",mode:"manual",warning:"Unknown trigger type"});
    expect(executionTitle(run)).toBe("Unknown trigger type · Fixture");
    expect(automationRunPresentation({mode:"scheduled"})).toEqual({trigger:"schedule",mode:"scheduled",warning:null});
    expect(automationRunPresentation({mode:"event"})).toEqual({trigger:"event",mode:"event",warning:null});
    expect(automationRunPresentation({triggerKind:"event",mode:"scheduled"}).trigger).toBe("unknown");
    expect(automationRunPresentation({triggerKind:"schedule",mode:"future"}).warning).toBe("Unknown execution mode");
  });
  it("reads bounded pages and exact detail using the shared API",async()=>{
    const fetchImpl=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>Response.json({runs:[run],nextBeforeSeq:1}));
    const client=new NexusApiClient({origin:"https://host.test",token:"fixture",fetchImpl});
    expect(await client.listScheduledRuns({jobId:"job",beforeSeq:9,limit:30})).toEqual({runs:[run],nextBeforeSeq:1});
    fetchImpl.mockResolvedValueOnce(Response.json(run));
    expect(await client.getScheduledRun("run")).toEqual(run);
    const urls=fetchImpl.mock.calls.map(([url])=>new URL(String(url)));
    expect(urls[0]?.pathname).toBe("/api/system/activity/runs");
    expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({jobId:"job",beforeSeq:"9",limit:"30"});
    expect(urls[1]?.pathname).toBe("/api/system/activity/runs/run");
  });
});
