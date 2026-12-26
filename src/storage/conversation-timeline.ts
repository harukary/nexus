import type { DatabaseSync } from "node:sqlite";
import type { BackendKind } from "../backends/port.js";
import type { ConversationMessage } from "./conversation-repository.js";
import { likePattern, matchSnippet } from "./message-match.js";

const WORK_KINDS = "'tool','tool_call','command','plan','reasoning','compaction','subagent'";
const IS_WORK = `direction = 'outbound' AND kind IN (${WORK_KINDS})`;
/** One Thread, or a Bot's current Home followed by the Homes it replaced. Message ids order all of them. */
export type TimelineScope = readonly [current:string,...previous:string[]];
const inScope = (ids:TimelineScope,column="conversation_id") => `${column} IN (${ids.map(()=>"?").join(",")})`;
export interface TimelineWorkGroup {
  kind: "work";
  firstId: number;
  lastId: number;
  count: number;
  activeCount: number;
  revision: number;
}
export type TimelinePart = TimelineWorkGroup | {kind:"message";message:ConversationMessage};
export interface TimelineBlock {
  id: number;
  lastId: number;
  backend: BackendKind | null;
  running: boolean;
  parts: TimelinePart[];
}
export interface TimelinePage {
  blocks: TimelineBlock[];
  latestSeq: number;
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
}
export interface TimelineCursor {
  limit: number;
  before?:number;
  after?:number;
  around?:number;
  from?:number;
  through?:number;
}
type Header = {id:number;direction:string;kind:string;phase:string;revision:number;backend:BackendKind|null;status:string|null;work:number};
type ReadMessage = (id:number)=>ConversationMessage|null;

export interface MessageMatch {messageId:number;direction:string;snippet:string;createdAt:string}

/** Newest matching messages of one timeline. Work rows are excluded: the timeline keeps them collapsed. */
export function searchTimelineMessages(db:DatabaseSync, workspaceId:string, ids:TimelineScope, q:string, limit:number, filter=""):MessageMatch[] {
  const rows=db.prepare(`SELECT m.id,m.direction,m.created_at AS createdAt,COALESCE(b.text,m.draft_text) AS text
    FROM conversation_messages m LEFT JOIN conversation_message_bodies b ON b.id=m.body_id
    WHERE m.workspace_id=? AND ${inScope(ids,"m.conversation_id")} AND NOT (m.direction='outbound' AND m.kind IN (${WORK_KINDS}))
      AND COALESCE(b.text,m.draft_text) LIKE ? ESCAPE '\\' ${filter} ORDER BY m.id DESC LIMIT ?`)
    .all(workspaceId,...ids,likePattern(q),limit) as {id:number;direction:string;createdAt:string;text:string}[];
  return rows.map(row=>({messageId:row.id,direction:row.direction,createdAt:row.createdAt,snippet:matchSnippet(row.text,q)}));
}

/** A read-only projection of the canonical message order. Work bodies are not read here. */
export function readTimelinePage(db:DatabaseSync, workspaceId:string, ids:TimelineScope,
  cursor:TimelineCursor, readMessage:ReadMessage, readSeq:()=>number):TimelinePage|null {
  db.exec("BEGIN");
  try {
    const result = project();
    db.exec("COMMIT");
    return result;
  } catch(error) { db.exec("ROLLBACK"); throw error; }

  function project():TimelinePage|null {
    const SCOPE=`workspace_id = ? AND ${inScope(ids)}`;
    const scope=[workspaceId,...ids];
    const firstOf=db.prepare("SELECT MIN(id) AS id FROM conversation_messages WHERE workspace_id=? AND conversation_id=?");
    const firsts=ids.map(id=>firstOf.get(workspaceId,id)!.id as number|null).filter(id=>id!==null).sort((a,b)=>a-b);
    const first=firsts[0];
    const latestSeq=readSeq();
    const empty={blocks:[],latestSeq,hasMoreOlder:false,hasMoreNewer:false};
    if(first===undefined) return cursor.around!==undefined||cursor.from!==undefined||cursor.before!==undefined||cursor.after!==undefined?null:empty;
    // The first retained row of a Thread is a boundary even if it precedes the first input (inherited/system history).
    const boundary=`SELECT id FROM conversation_messages WHERE ${SCOPE} AND (direction='inbound' OR id IN (${firsts.map(()=>"?").join(",")}))`;
    const args=[...scope,...firsts];
    const exists=(id:number)=>Boolean(db.prepare(boundary+" AND id=?").get(...args,id));
    const next=(id:number)=>db.prepare(boundary+" AND id>? ORDER BY id LIMIT 1").get(...args,id)?.id as number|undefined;
    let starts:number[];
    if(cursor.around!==undefined) {
      if(!db.prepare(`SELECT 1 FROM conversation_messages WHERE ${SCOPE} AND id=?`).get(...scope,cursor.around))return null;
      const start=db.prepare(boundary+" AND id<=? ORDER BY id DESC LIMIT 1").get(...args,cursor.around)?.id as number;
      starts=[start];
    } else if(cursor.from!==undefined) {
      if(!exists(cursor.from)||cursor.through!==undefined&&(!exists(cursor.through)||cursor.through<cursor.from))return null;
      starts=(db.prepare(boundary+" AND id>=?"+(cursor.through!==undefined?" AND id<=?":"")+" ORDER BY id")
        .all(...args,cursor.from,...(cursor.through!==undefined?[cursor.through]:[])) as {id:number}[]).map(row=>row.id);
    } else {
      const edge=cursor.before??cursor.after;
      if(edge!==undefined&&!exists(edge))return null;
      starts=(db.prepare(boundary+(cursor.before!==undefined?" AND id<?":cursor.after!==undefined?" AND id>?":"")+
        (cursor.after!==undefined?" ORDER BY id":" ORDER BY id DESC")+" LIMIT ?")
        .all(...args,...(edge!==undefined?[edge]:[]),cursor.limit) as {id:number}[]).map(row=>row.id);
      if(cursor.after===undefined)starts.reverse();
    }
    if(!starts.length)return {...empty,hasMoreOlder:cursor.after!==undefined,hasMoreNewer:cursor.before!==undefined};
    const start=starts[0]!;
    const end=next(starts.at(-1)!);
    const headers=db.prepare(`SELECT m.id,m.direction,m.kind,m.phase,m.revision,m.backend_kind AS backend,t.status,
      CASE WHEN m.direction='outbound' AND m.kind IN (${WORK_KINDS}) THEN 1 ELSE 0 END AS work
      FROM conversation_messages m LEFT JOIN conversation_turns t ON m.source_conversation_id IS NULL
        AND t.workspace_id=m.workspace_id AND t.conversation_id=m.conversation_id AND t.generation=m.generation
        AND t.backend_kind=m.backend_kind AND t.backend_session_id=m.backend_session_id AND t.turn_id=m.turn_id
      WHERE m.workspace_id=? AND ${inScope(ids,"m.conversation_id")} AND m.id>=?${end!==undefined?" AND m.id<?":""} ORDER BY m.id`)
      .all(...scope,start,...(end!==undefined?[end]:[])) as Header[];
    const blocks:TimelineBlock[]=[];
    let block:TimelineBlock|undefined;
    const boundaries=new Set(starts);
    for(const row of headers) {
      if(boundaries.has(row.id)) {
        block={id:row.id,lastId:row.id,backend:row.backend,running:false,parts:[]};
        blocks.push(block);
      }
      if(!block)throw new Error("timeline_boundary_missing");
      block.lastId=row.id;
      if(block.backend===null)block.backend=row.backend;
      if(row.status==="running")block.running=true;
      if(row.work) {
        const prior=block.parts.at(-1);
        const active=row.status==="running"&&["streaming","delta"].includes(row.phase)?1:0;
        if(prior?.kind==="work") {
          prior.lastId=row.id;prior.count++;prior.activeCount+=active;prior.revision+=row.revision;
        } else block.parts.push({kind:"work",firstId:row.id,lastId:row.id,count:1,activeCount:active,revision:row.revision});
      } else {
        const message=readMessage(row.id);
        if(!message)throw new Error("timeline_message_missing");
        block.parts.push({kind:"message",message});
      }
    }
    // A later accepted input closes the previous display block even when both share a native turn (steer).
    for(const b of blocks)if(b!==blocks.at(-1)||end!==undefined)b.running=false;
    return {blocks,latestSeq,hasMoreOlder:start>first,hasMoreNewer:end!==undefined};
  }
}

export function readTimelineWork(db:DatabaseSync,workspaceId:string,ids:TimelineScope,
  cursor:{first:number;last:number;after?:number;limit:number},readMessage:ReadMessage):
  {messages:ConversationMessage[];nextAfter:number|null}|null {
  const {first,last,after,limit}=cursor;
  if(last<first||after!==undefined&&(after<first||after>last))return null;
  const SCOPE=`workspace_id = ? AND ${inScope(ids)}`;
  const scope=[workspaceId,...ids];
  // Accept only an actual consecutive work range belonging to this timeline.
  const range=db.prepare(`SELECT MIN(id) AS first,MAX(id) AS last,SUM(CASE WHEN ${IS_WORK} THEN 0 ELSE 1 END) AS invalid
    FROM conversation_messages WHERE ${SCOPE} AND id BETWEEN ? AND ?`).get(...scope,first,last);
  if(range?.first!==first||range.last!==last||range.invalid!==0)return null;
  const rows=db.prepare(`SELECT id FROM conversation_messages WHERE ${SCOPE} AND id BETWEEN ? AND ?
    AND id>? ORDER BY id LIMIT ?`).all(...scope,first,last,after??first-1,limit+1) as {id:number}[];
  const messages=rows.slice(0,limit).map(row=>readMessage(row.id)!);
  return {messages,nextAfter:rows.length>limit?messages.at(-1)!.messageId:null};
}
