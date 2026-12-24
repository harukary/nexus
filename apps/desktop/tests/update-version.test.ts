import { expect, it } from "vitest";
import { isNewerRelease } from "../src/main/update-version";

const url=(version:string)=>"https://github.com/harukary/nexus/releases/download/v"+version+"/Nexus-Desktop-mac-arm64-"+version+".zip";
const feed=(current:string,version=current,from=url(version))=>({currentRelease:current,releases:[{version:current,updateTo:{version,url:from}}]});

it("accepts only a strictly newer release from the feed",()=>{
  expect(isNewerRelease(feed("0.1.1"),"0.1.0")).toBe(true);
  expect(isNewerRelease(feed("0.10.0"),"0.9.9")).toBe(true);
  expect(isNewerRelease(feed("0.1.0"),"0.1.0")).toBe(false);
  expect(isNewerRelease(feed("0.1.9"),"0.2.0")).toBe(false);
  expect(()=>isNewerRelease({},"0.1.0")).toThrow("invalid_update_feed");
  expect(()=>isNewerRelease(feed("latest"),"0.1.0")).toThrow("invalid_update_feed");
});

it("rejects a feed whose download differs from the announced release",()=>{
  expect(()=>isNewerRelease(feed("0.2.0","0.1.0"),"0.1.5")).toThrow("invalid_update_feed");
  expect(()=>isNewerRelease(feed("0.2.0","0.2.0",url("0.1.0")),"0.1.5")).toThrow("invalid_update_feed");
  expect(()=>isNewerRelease(feed("0.2.0","0.2.0","https://example.com/a.zip"),"0.1.5")).toThrow("invalid_update_feed");
  expect(()=>isNewerRelease({currentRelease:"0.2.0"},"0.1.5")).toThrow("invalid_update_feed");
  expect(()=>isNewerRelease({currentRelease:"0.2.0",releases:[null]},"0.1.5")).toThrow("invalid_update_feed");
});
