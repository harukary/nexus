/** Shared provider processes must not install one Thread's identity into
 * their global environment. Supply an exact invocation prefix instead. */
export function threadCliContext(backend:"antigravity",input:{workspaceId:string;conversationId:string}):string{
  const quote=(value:string)=>"'" + value.replaceAll("'","'\\''") + "'";
  return "Nexus runtime context: when running conversation-scoped nexus CLI commands, use the following environment prefix (not the shared provider process environment): NEXUS_CONVERSATION_ID="+
    quote(input.conversationId)+" NEXUS_WORKSPACE_ID="+quote(input.workspaceId)+" NEXUS_BACKEND_KIND="+backend+
    ". Use this exact conversation identity for Goal, task and other conversation-scoped commands.";
}
