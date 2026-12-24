import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import {expect,it} from "vitest";
import {AutomationPane} from "../src/renderer/AutomationPane";
import type {HostStatus} from "../src/shared/bridge";

it("renders a legacy Automation with a reason and preserves matching canonical rows",()=>{
  const host:HostStatus={serverId:"fixture",deviceId:"device",origin:"https://host.test",name:"Fixture host",state:"connected"};
  const qc=new QueryClient(),scope=["host",host.serverId,host.deviceId];
  const definition=(id:string,trigger:object)=>({id,name:id,trigger,action:{kind:"agent"},enabled:true});
  qc.setQueryData([...scope,"automations"],[
    definition("Legacy fixture",{kind:"hook",event:"turn.completed"}),
    definition("Unknown fixture",{kind:"future"}),
    definition("Schedule fixture",{kind:"schedule",schedule:{kind:"every",everySec:60}}),
    definition("Event fixture",{kind:"event",event:"turn.completed"})
  ]);
  qc.setQueryData([...scope,"activity"],{restartState:"idle",cronEnabled:true,scheduledRuns:[]});
  qc.setQueryData([...scope,"task-history"],{pages:[{tasks:[]}],pageParams:[null]});
  try{
    const html=renderToStaticMarkup(createElement(QueryClientProvider,{client:qc},
      createElement(AutomationPane,{host,openThread:()=>{throw new Error("Unexpected navigation");}})));
    expect(html).toContain("<span>Legacy fixture</span><span class=\"ui-badge is-success\">Enabled</span></div><div class=\"ui-list-row-meta\">Host update required");
    expect(html).toContain("<span>Unknown fixture</span><span class=\"ui-badge is-success\">Enabled</span></div><div class=\"ui-list-row-meta\">Unknown trigger type");
    expect(html).toContain("<span>Schedule fixture</span><span class=\"ui-badge is-success\">Enabled</span></div><div class=\"ui-list-row-meta\">Schedule · ");
    expect(html).toContain("<span>Event fixture</span><span class=\"ui-badge is-success\">Enabled</span></div><div class=\"ui-list-row-meta\">Event · Turn completed");
    expect(html).toContain("No recent tasks");
  }finally{qc.clear();}
});
