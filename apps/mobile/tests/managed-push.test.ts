import {beforeEach,describe,expect,it,vi} from "vitest";
import {CloudNotificationsError,type CloudNotificationsClient} from "@nexus/client/cloudNotifications";

vi.mock("react-native",()=>({Platform:{OS:"ios"}}));
vi.mock("expo-constants",()=>({default:{expoConfig:{extra:{nexusConnect:{pushProjectId:"00000000-0000-4000-8000-000000000000"}}}}}));
vi.mock("expo-notifications",()=>({
  getPermissionsAsync:async()=>({granted:true}),
  getExpoPushTokenAsync:async()=>({data:"ExpoPushToken[fixtureDeviceToken123]"}),
  IosAuthorizationStatus:{PROVISIONAL:3}
}));

import {disableManagedPush,enableManagedPush,reportPairedHosts} from "../src/features/notifications/managedPush";

const setPushHosts=vi.fn(async(_:string[])=>undefined);
function fixture(){
  return {setPushHosts,registerPushDevice:async()=>undefined,removePushDevice:async()=>undefined} as unknown as CloudNotificationsClient;
}

describe("paired Host reporting",()=>{
  beforeEach(()=>setPushHosts.mockReset());

  it("sends a changed list once, including an empty one",async()=>{
    const client=fixture();
    await reportPairedHosts(client,["b","a"]);
    await reportPairedHosts(client,["a","b"]);
    await reportPairedHosts(client,[]);
    expect(setPushHosts.mock.calls).toEqual([[["a","b"]],[[]]]);
  });

  it("retries while the device is not registered and after other failures",async()=>{
    const client=fixture();
    setPushHosts.mockRejectedValueOnce(new CloudNotificationsError(404,"push_device_not_found"));
    await reportPairedHosts(client,["a"]);
    setPushHosts.mockRejectedValueOnce(new CloudNotificationsError(503,"cloud_unavailable"));
    await expect(reportPairedHosts(client,["a"])).rejects.toMatchObject({status:503});
    await reportPairedHosts(client,["a"]);
    await reportPairedHosts(client,["a"]);
    expect(setPushHosts).toHaveBeenCalledTimes(3);
  });

  it("sends the list again for a new registration",async()=>{
    const client=fixture();
    await reportPairedHosts(client,["a"]);
    await enableManagedPush(client,"en",["a"]);
    await disableManagedPush(client);
    await reportPairedHosts(client,["a"]);
    expect(setPushHosts).toHaveBeenCalledTimes(3);
  });
});
