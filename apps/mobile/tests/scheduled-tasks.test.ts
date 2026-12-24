import { describe, expect, it } from "vitest";
import type { ScheduledTaskSchedule } from "@nexus/client/types";
import { fromScheduleForm, toScheduleForm, toCondition, conditionLabel, localDateTime } from "../src/utils/scheduledTasks";

describe("scheduled task settings",()=>{
  const schedules:ScheduledTaskSchedule[]=[
    {kind:"at",atMs:Date.UTC(2030,0,2,3,4,56)},
    {kind:"every",everySec:95},
    {kind:"hourly",minute:35,timeZone:"UTC"},
    {kind:"interval",everySec:14400,hour:2,minute:15,timeZone:"Asia/Tokyo"},
    {kind:"daily",hour:9,minute:0,timeZone:"Asia/Tokyo"},
    {kind:"weekly",weekday:6,hour:23,minute:59,timeZone:"America/New_York"}
  ];
  it.each(schedules)("round-trips the stored schedule: $kind",schedule=>{
    expect(fromScheduleForm(toScheduleForm(schedule),schedule)).toEqual(schedule);
  });
  it("rejects impossible dates, short intervals and invalid zones",()=>{
    const form=toScheduleForm();
    expect(()=>fromScheduleForm({...form,kind:"at",dateTime:"2030-02-31 12:30"})).toThrow();
    expect(()=>fromScheduleForm({...form,kind:"every",everySeconds:"59"})).toThrow();
    expect(()=>fromScheduleForm({...form,kind:"interval",intervalHours:"5"})).toThrow();
    expect(()=>fromScheduleForm({...form,timeZone:"Nowhere/Invalid"})).toThrow();
    expect(localDateTime(Date.UTC(2030,1,3,4,5))).toMatch(/^2030-/);
  });
  it("validates command result conditions",()=>{
    expect(toCondition("command_exit_code","-1","")).toEqual({kind:"command_exit_code",exitCode:-1});
    expect(toCondition("stdout_regex","READY","i")).toEqual({kind:"stdout_regex",pattern:"READY",flags:"i"});
    expect(()=>toCondition("stdout_regex","[","")).toThrow();
    expect(()=>toCondition("stdout_contains","","")).toThrow();
    expect(conditionLabel(null)).toBe("Exit code 0");
  });
});
