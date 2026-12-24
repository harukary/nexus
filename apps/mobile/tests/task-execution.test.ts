import {describe,expect,it,vi} from "vitest";
import type {TaskExecution} from "@nexus/client/types";
import {taskExecutionStatus,taskExecutionTitle,taskActive,taskDuration} from "@nexus/client/taskExecution";
import {NexusApiClient} from "@nexus/client/client";

const task:TaskExecution={id:"abcdefgh-fixture",status:"running",createdAt:"2026-01-01",updatedAt:"2026-01-01",
  startedAt:"2026-01-01",finishedAt:null,exitCode:null,conversationId:"conv",projectId:null,goalId:null,logsAvailable:true};
describe("task execution presentation",()=>{
  it("distinguishes requested cancellation from observed termination and preserves native outcome",()=>{
    expect(taskExecutionStatus(task)).toBe("running");
    const requested={...task,cancelRequestedAt:"2026-01-01"};
    expect(taskExecutionStatus(requested)).toBe("Cancel requested");
    expect(taskActive(requested)).toBe(true);
    expect(taskExecutionStatus({...requested,status:"failed",failureCode:"task_cancelled"})).toBe("Cancelled");
    expect(taskExecutionStatus({...requested,status:"succeeded",failureCode:null})).toBe("succeeded");
    expect(taskActive({...requested,status:"succeeded"})).toBe(false);
    expect(taskExecutionStatus({...requested,status:"failed",failureCode:"task_failed"})).toBe("failed");
    expect(taskDuration(3661000)).toBe("1h 1m 1s");
    expect(taskDuration(500)).toBe("500 ms");
    expect(taskDuration(null)).toBe("—");
  });
  it("uses immutable Subagent identity instead of a command line",()=>{
    const settings={backend:"codex",model:"fixture",reasoningEffort:null,sandbox:"read-only"} as const;
    const subagent={selection:{kind:"named",scope:"common",name:"reviewer",revision:"a".repeat(64)} as const,settings,parentGeneration:2,projectId:"repo"};
    expect(taskExecutionTitle(task)).toBe("Task abcdefgh");
    expect(taskExecutionTitle({...task,subagent})).toBe("Subagent · reviewer");
    expect(taskExecutionTitle({...task,subagent:{...subagent,selection:{kind:"model",settings}}})).toBe("Subagent · codex:fixture");
  });
  it("uses the scoped execution endpoint and explicit bounded log request/cancel",async()=>{
    const fetchImpl=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>Response.json({status:"requested",task}));
    const client=new NexusApiClient({origin:"https://host.test",token:"fixture",fetchImpl});
    const controller=new AbortController();
    await client.getTaskExecution(task.id);
    await client.getTaskExecutionLogs(task.id,500,controller.signal);
    await client.cancelTaskExecution(task.id);
    const requests=fetchImpl.mock.calls.map(([url,init])=>({url:new URL(String(url)),init}));
    expect(requests.map(request=>request.url.pathname)).toEqual([task.id,task.id+"/logs",task.id+"/cancel"].map(suffix=>"/api/system/activity/tasks/"+suffix));
    expect(requests[1]?.url.searchParams.get("tail")).toBe("500");
    expect(requests[2]?.init?.method).toBe("POST");
    expect(JSON.parse(String(requests[2]?.init?.body))).toEqual({});
  });
});
