import type {ConversationInteraction} from "@nexus/client/types";

/** Interactions that still need the user or the host. Settled ones live in the interaction history. */
export function openInteractions(items:readonly ConversationInteraction[]):ConversationInteraction[]{
  return items.filter(item=>item.current&&(item.kind==="approval"
    ?["pending","forwarding","timing_out","uncertain"]
    :["open","forwarding","uncertain"]).includes(item.status));
}
