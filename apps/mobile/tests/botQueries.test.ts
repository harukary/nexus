import {beforeEach,expect,it,vi} from "vitest";
import {useBotNeedsYou,useBotNeedsYouCounts} from "../src/features/tabs/botQueries";

const {client,observe}=vi.hoisted(()=>({
  client:{listBotNeedsYou:vi.fn(),listBots:vi.fn()},
  observe:vi.fn(({queries})=>queries.map(({queryKey}: {queryKey:string[]})=>({
    data:queryKey.at(-1)==="list"?{bots:[]}:{items:[],totalCount:2}
  })))
}));
vi.mock("@tanstack/react-query",()=>({useQueries:observe}));
vi.mock("../src/state/authStore",()=>({useAuth:()=>({hosts:[{client,profile:{serverId:"s",deviceId:"d"}}]})}));
beforeEach(()=>{vi.clearAllMocks();});

it("subscribes only to decisions and forwards cancellation",()=>{
  expect(useBotNeedsYouCounts().totalCount).toBe(2);
  expect(observe).toHaveBeenCalledTimes(1);
  const [query]=observe.mock.calls[0][0].queries;
  expect(query.queryKey).toEqual(["bots","s","d","needs-you"]);
  const signal=new AbortController().signal;
  query.queryFn({signal});
  expect(client.listBotNeedsYou).toHaveBeenCalledWith(undefined,signal);
  expect(client.listBots).not.toHaveBeenCalled();
});

it("preserves the full disabled directory and cached badge contract",()=>{
  const result=useBotNeedsYou(false);
  expect(result).toMatchObject({totalCount:2,rows:[[]],badge:{total:0,asks:0}});
  expect(result.lists).toHaveLength(1);
  expect(result.queries).toHaveLength(1);
  expect(observe.mock.calls.map(([{queries}])=>queries[0].queryKey.at(-1))).toEqual(["needs-you","list"]);
  for(const [{queries}] of observe.mock.calls)expect(queries[0]).toMatchObject({enabled:false,refetchInterval:false});
});
