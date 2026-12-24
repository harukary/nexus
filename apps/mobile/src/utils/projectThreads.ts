import type {NavigationConversation,NavigationPage} from "@nexus/client/types";
import {compareNewest} from "@nexus/client/projectOrder";

type Stream={pages:NavigationPage[];hasNextPage:boolean};

/**
 * Merges independently paged active and archived navigation streams in server order.
 * Rows past the end of a partially loaded stream stay hidden, so loading more only appends.
 */
export function mergeProjectThreads(streams:Stream[]):NavigationConversation[]{
  const ends=streams.filter(s=>s.hasNextPage).flatMap(s=>s.pages.at(-1)?.conversations.slice(-1)??[]).sort(compareNewest);
  const end=ends[0];
  const rows=new Map(streams.flatMap(s=>s.pages.flatMap(p=>p.conversations)).map(row=>[row.conversationId,row]));
  return [...rows.values()].filter(row=>!end||compareNewest(row,end)<=0).sort(compareNewest);
}
