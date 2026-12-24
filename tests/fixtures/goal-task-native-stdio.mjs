// Offline native boundary fixture: JSON-RPC over stdio, no provider calls.
import {createInterface} from "node:readline";
import {existsSync} from "node:fs";

const mode=process.argv[2];
if(!["direct","controlled"].includes(mode))throw Error("fixture mode required");
const io=createInterface({input:process.stdin,crlfDelay:Infinity});
const threadId="goal-task-fixture-thread";
let turn=0;
const completion=setInterval(()=>{
  if(turn!==1||!existsSync("native-complete"))return;
  clearInterval(completion);
  process.stdout.write(JSON.stringify({method:"turn/completed",
    params:{threadId,turn:{id:"fixture-turn-1",status:"completed",items:[]}}})+"\n");
},20);
completion.unref();
const nativeThread={
  id:threadId,cwd:process.cwd(),preview:"",modelProvider:"fixture",createdAt:1,updatedAt:1,turns:[]
};
const observedPolicy={
  cwd:process.cwd(),approvalPolicy:mode==="direct"?"never":"on-request",
  sandbox:{type:mode==="direct"?"dangerFullAccess":"readOnly"}
};

for await(const line of io){
  const req=JSON.parse(line);
  if(req.id===undefined)continue;
  let result;
  switch(req.method){
    case "initialize": result={userAgent:"goal-task-fixture"}; break;
    case "thread/start":
    case "thread/resume": result={thread:nativeThread,...observedPolicy}; break;
    case "thread/read": result={thread:nativeThread}; break;
    case "turn/start": result={turn:{id:"fixture-turn-"+(++turn),status:"inProgress",items:[]}}; break;
    case "account/rateLimits/read": result={rateLimits:{limitId:"codex",primary:{usedPercent:20,windowDurationMins:300,resetsAt:4102444800},secondary:null},rateLimitsByLimitId:null}; break;
    case "model/list": result={data:[],hasMore:false,nextCursor:null}; break;
    default:
      process.stdout.write(JSON.stringify({id:req.id,error:{code:-32601,message:"Unexpected fixture method: "+req.method}})+"\n");
      continue;
  }
  process.stdout.write(JSON.stringify({id:req.id,result})+"\n");
}
