import {expect,it,vi} from "vitest";
import type {BotSummary} from "@nexus/client/bots";
import {clearBotUnread,replyBoundary,seenQueue} from "../src/renderer/botSeen";

it("advances only on ended turns, independent of order and streaming",()=>{
  const completed={status:"completed",updatedAt:"2026-01-01T00:00:00Z"} as const;
  const streaming={status:"running",updatedAt:"2026-01-02T00:00:00Z"} as const;
  expect(replyBoundary([streaming])).toBe(0);
  expect(replyBoundary([streaming,completed])).toBe(Date.parse(completed.updatedAt));
  for(const status of ["completed","failed","interrupted"] as const)
    expect(replyBoundary([completed,{...streaming,status}])).toBe(Date.parse(streaming.updatedAt));
});

it("serializes arrival and only the newest advancing passive read",async()=>{
  let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  const send=vi.fn(async (_passive:boolean)=>wait);
  const mark=seenQueue(send);
  const first=mark(1);
  await mark(1);await mark(2);await mark(3);
  expect(send.mock.calls).toEqual([[false]]);
  release();await first;
  await mark(2);await mark(3);
  expect(send.mock.calls).toEqual([[false],[true]]);
  await mark(3,true);
  expect(send.mock.calls.at(-1)).toEqual([false]);
});

it("retains presence priority and continues after a rejected POST",async()=>{
  const send=vi.fn(async (_passive:boolean)=>{}).mockRejectedValueOnce(new Error("offline"));
  const mark=seenQueue(send);
  const first=mark(0);
  void mark(1,true);void mark(2);
  await first;await mark(3);
  expect(send.mock.calls).toEqual([[false],[false],[true]]);
});

it("clears just the captured row, preserving decisions and newer results",()=>{
  const target={id:"a",unreadCount:2,unreadFrom:{messageId:1,count:2},pendingAskCount:3} as BotSummary;
  const other={...target,id:"b"};
  const result=clearBotUnread({bots:[target,other]},target);
  expect(result?.bots[0]).toMatchObject({unreadCount:0,unreadFrom:null,pendingAskCount:3});
  expect(result?.bots[1]).toBe(other);
  expect(clearBotUnread({bots:[{...target,unreadCount:4}]},target)).toBeUndefined();
});
