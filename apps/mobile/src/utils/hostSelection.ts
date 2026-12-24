/** Keep the explicit host selected across ordering changes and disconnections. */
export function resolveHostIndex(hosts:readonly {profile:{serverId:string}}[],selectedId:string|null):number {
  const selected=hosts.findIndex(host=>host.profile.serverId===selectedId);
  return selected>=0?selected:hosts.length?0:-1;
}
