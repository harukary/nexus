import {describe,expect,it} from "vitest";
import {nameRank} from "../../src/context/invocation-catalog.js";

describe("completion match tiers",()=>{
  it("prefers exact, prefix, segment, substring, then metadata",()=>{
    expect(["UI","ui-ux-design","web-ui","build","mobile"].map(name=>nameRank(name,"ui"))).toEqual([0,1,2,3,4]);
    expect(nameRank("browser","")).toBe(0);
  });
  it.each(["-","_","/",":"," "])("recognizes a prefix after %s even after a weaker match",separator=>{
    expect(nameRank("build"+separator+"UI-kit","ui")).toBe(2);
  });
});
