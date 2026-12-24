import { describe, expect, it } from "vitest";
import { createPublisher, releaseState, selectBundle } from "./google-play.mjs";

const sha256="a".repeat(64);
const bundle={versionCode:6,sha256};
const existing=(code,state="RELEASE_LIFECYCLE_STATE_PUBLISHED")=>({releaseName:String(code),track:"internal",releaseLifecycleState:state,activeArtifacts:[{versionCode:code}]});

function mockPlay({bundles=[bundle],before=[existing(4)],after=[existing(6)]}={}) {
  const calls=[];
  let lifecycleReads=0;
  const transport=async(url,options)=>{
    const method=options.method;
    const suffix=url.slice(url.indexOf("/applications/")+14).replace(/^com\.harukary\.nexus/,"");
    calls.push({suffix,method,json:typeof options.body==="string"?JSON.parse(options.body):null});
    if(suffix==="/tracks/internal/releases")return Response.json({releases:lifecycleReads++?after:before});
    if(suffix==="/edits")return Response.json({id:"edit-1"});
    if(suffix==="/edits/edit-1/tracks/internal"&&method==="GET")return Response.json({track:"internal",releases:[{versionCodes:["4"],status:"completed"}]});
    if(suffix==="/edits/edit-1/bundles")return Response.json({bundles});
    if(suffix==="/edits/edit-1/tracks/internal"&&method==="PUT")return Response.json(JSON.parse(options.body));
    if(suffix.endsWith(":validate")||suffix.endsWith(":commit"))return Response.json({id:"edit-1"});
    if(method==="DELETE")return new Response(null,{status:204});
    throw new Error("Unexpected mock request: "+suffix);
  };
  return {publisher:createPublisher("test-token",transport),calls};
}
const publish={file:"test.aab",code:6,sha256,notes:"New Projects",name:"6 (0.1.0)"};
describe("Google Play internal deployment",()=>{
  it("reuses only an exact matching version and digest",()=>{
    expect(selectBundle([bundle],6,sha256)).toEqual(bundle);
    expect(selectBundle([bundle],7,sha256)).toBeNull();
    expect(()=>selectBundle([{...bundle,sha256:"b".repeat(64)}],6,sha256)).toThrow("different bundle");
  });
  it("updates only internal, verifies the edit, then checks published lifecycle",async()=>{
    const {publisher,calls}=mockPlay();
    const result=await publisher.publish(publish);
    expect(result.result).toBe("published");
    expect(result.bundle.reused).toBe(true);
    expect(calls.map(c=>c.method)).toEqual(["GET","POST","GET","GET","PUT","POST","POST","GET"]);
    expect(calls.find(c=>c.method==="PUT").json).toEqual({track:"internal",releases:[{name:publish.name,status:"completed",versionCodes:["6"],releaseNotes:[{language:"en-US",text:publish.notes}]}]});
    expect(calls.some(c=>c.suffix.includes("production"))).toBe(false);
  });
  it("does not commit if the same version has a different digest",async()=>{
    const {publisher,calls}=mockPlay({bundles:[{...bundle,sha256:"b".repeat(64)}]});
    await expect(publisher.publish(publish)).rejects.toThrow("different bundle");
    expect(calls.at(-1).method).toBe("DELETE");
    expect(calls.some(c=>c.suffix.endsWith(":commit"))).toBe(false);
  });
  it("distinguishes commit from actual publication",async()=>{
    const {publisher}=mockPlay({after:[existing(6,"RELEASE_LIFECYCLE_STATE_IN_REVIEW")]});
    expect((await publisher.publish(publish)).result).toBe("committed_publication_pending");
    expect(releaseState([existing(4)],6)).toBeNull();
  });
  it("refuses to replace a newer internal release",async()=>{
    const {publisher,calls}=mockPlay({before:[existing(7)]});
    await expect(publisher.publish(publish)).rejects.toThrow("newer");
    expect(calls).toHaveLength(1);
  });
  it("does not recreate an already published version",async()=>{
    const {publisher,calls}=mockPlay({before:[existing(6)]});
    expect((await publisher.publish(publish)).result).toBe("already_published");
    expect(calls.map(c=>c.method)).toEqual(["GET","POST","GET","GET","DELETE"]);
  });
  it("does not mistake another environment's already published version for the selected artifact",async()=>{
    const {publisher,calls}=mockPlay({before:[existing(6)],bundles:[{...bundle,sha256:"b".repeat(64)}]});
    await expect(publisher.publish(publish)).rejects.toThrow("different bundle");
    expect(calls.at(-1).method).toBe("DELETE");
    expect(calls.some(c=>c.method==="PUT")).toBe(false);
  });
});

describe("Google Play subscription metadata",()=>{
  it("renames only listings, preserves the annual contract, and reads back the result",async()=>{
    const original={packageName:"com.harukary.nexus",productId:"nexus_plus_annual",listings:[{languageCode:"en-US",title:"Nexus Plus"}],basePlans:[{basePlanId:"annual",state:"ACTIVE",regionalConfigs:[{regionCode:"US",price:{currencyCode:"USD",units:"9",nanos:990000000}}]}]};
    let current=original;
    const calls=[];
    const publisher=createPublisher("test-token",async(url,options)=>{
      const body=typeof options.body==="string"?JSON.parse(options.body):null;
      calls.push({url,method:options.method,body});
      if(url.endsWith("/pricing:convertRegionPrices"))return Response.json({regionVersion:{version:"2022/02"}});
      if(options.method==="PATCH"){
        const q=new URL(url).searchParams;
        expect(q.get("updateMask")).toBe("listings");
        expect(q.get("allowMissing")).toBe("false");
        expect(q.get("regionsVersion.version")).toBe("2022/02");
        expect(Object.keys(body).sort()).toEqual(["listings","packageName","productId"]);
        current={...current,listings:body.listings};
      }
      return Response.json(current);
    });
    const result=await publisher.renameSubscription();
    expect(result.verified).toBe(true);
    expect(result.contractUnchanged).toBe(true);
    expect(result.listings.map(l=>l.title)).toEqual(["Nexus Connect","Nexus Connect"]);
    expect(current.basePlans).toEqual(original.basePlans);
    expect(calls.map(c=>c.method)).toEqual(["GET","POST","PATCH","GET"]);
    calls.length=0;
    await publisher.renameSubscription();
    expect(calls.map(c=>c.method)).toEqual(["GET","GET"]);
  });
});
