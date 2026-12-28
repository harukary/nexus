/** Shared provider processes must not install one Thread's identity into
 * their global environment. Supply an exact invocation prefix instead. */
export function threadCliContext(_backend:"antigravity",input:{workspaceId:string;conversationId:string}):string{
  const quote=(value:string)=>"'" + value.replaceAll("'","'\\''") + "'";
  const prefix=[
    "NEXUS_CONVERSATION_ID="+quote(input.conversationId),
    ...(input.workspaceId!=="default"?["NEXUS_WORKSPACE_ID="+quote(input.workspaceId)]:[]),
  ].join(" ");
  return "Nexus runtime context: for conversation-scoped nexus CLI commands (goal, task, etc.), prefix each command with "+
    prefix+" (not the shared provider process environment).";
}
