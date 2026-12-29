import {describe,expect,it} from "vitest";
import {revealOffset} from "../src/utils/hostSelection";

describe("host selector reveal",()=>{
  it("scrolls a freshly mounted selector to a selected host beyond the viewport",()=>{
    expect(revealOffset({x:500,width:120},0,400,16)).toBe(236);
  });
  it("scrolls back to a selected host left of the viewport",()=>{
    expect(revealOffset({x:16,width:120},300,400,16)).toBe(0);
  });
  it("leaves the user's position alone when the selected host is visible or layout is unknown",()=>{
    expect(revealOffset({x:300,width:120},100,400,16)).toBeNull();
    expect(revealOffset({x:500,width:120},0,0,16)).toBeNull();
  });
  it("aligns the start of a chip wider than the viewport",()=>{
    expect(revealOffset({x:300,width:240},0,200,16)).toBe(284);
  });
});
