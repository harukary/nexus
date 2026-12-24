import {describe,expect,it} from "vitest";
import {calendarDays,countdown,remainingPercent,resetCalendarPosition,resetLabel,resetTimestamp} from "@nexus/client/usageCalendar";
describe("usage calendar",()=>{
  it("shows remaining percentages without treating missing usage as 0%",()=>{
    expect(remainingPercent({label:"5h",usedPercent:94,resetsAt:null})).toBe(6);
    expect(remainingPercent({label:"5h",usedPercent:0,resetsAt:null})).toBe(100);
    expect(remainingPercent(null)).toBeNull();
    expect(remainingPercent({label:"5h",usedPercent:null,resetsAt:null})).toBeNull();
  });
  it("includes exactly one rolling week in the visible local calendar",()=>{
    const now=new Date(2026,11,3,18,42).getTime();
    expect(calendarDays(now).map(d=>d.getDate())).toEqual([3,4,5,6,7,8,9,10]);
    const reset=new Date(2026,11,10,18,42).getTime();
    expect(resetCalendarPosition(reset,now)).toBeGreaterThan(87.5);
    expect(resetCalendarPosition(reset,now)).toBeLessThan(100);
    expect(resetCalendarPosition(new Date(2026,11,11).getTime(),now)).toBeNull();
    expect(resetCalendarPosition(now-1,now)).toBeNull();
    expect(resetCalendarPosition(now,now)).toBeNull();
    expect(resetCalendarPosition(null,now)).toBeNull();
    expect(resetCalendarPosition(now+1,now)).not.toBeNull();
    expect(countdown(reset,now)).toBe("in 7d");
  });
  it("does not assign a calendar marker to unparsed reset wording",()=>{
    const now=new Date(2026,11,3,18,42).getTime();
    const text={label:"week",usedPercent:94,resetsAt:null,resetsText:"Provider wording"};
    expect(resetTimestamp(text)).toBeNull();
    expect(resetLabel(text,now)).toBe("Provider wording");
    expect(countdown(now-60_000,now)).toBe("Reset due");
  });
});
