/** Keep the explicit host selected across ordering changes and disconnections. */
export function resolveHostIndex(hosts:readonly {profile:{serverId:string}}[],selectedId:string|null):number {
  const selected=hosts.findIndex(host=>host.profile.serverId===selectedId);
  return selected>=0?selected:hosts.length?0:-1;
}

/** Offset that brings a chip fully into a horizontal viewport, or null when no scroll is needed. */
export function revealOffset(chip:{x:number;width:number},offset:number,viewport:number,inset:number):number|null {
  if(viewport<=0)return null;
  if(chip.x<offset)return Math.max(0,chip.x-inset);
  if(chip.x+chip.width>offset+viewport)return Math.max(0,Math.min(chip.x-inset,chip.x+chip.width+inset-viewport));
  return null;
}
