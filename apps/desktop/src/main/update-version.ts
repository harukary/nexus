// The native updater installs whatever the feed names, including an older build.
export function isNewerRelease(feed:unknown,current:string){
  const data=feed as {currentRelease?:unknown;releases?:{version?:unknown;updateTo?:{version?:unknown;url?:unknown}}[]}|null;
  const candidate=data?.currentRelease;
  const parse=(value:unknown)=>typeof value==="string"&&/^\d+\.\d+\.\d+$/.test(value)?value.split(".").map(Number):null;
  const next=parse(candidate),installed=parse(current);
  if(!next||!installed)throw new Error("invalid_update_feed");
  // The entry the updater downloads must be the same release, from this repository.
  const entry=Array.isArray(data?.releases)?data.releases.find(release=>release?.version===candidate):undefined;
  const expected="https://github.com/harukary/nexus/releases/download/v"+candidate+"/Nexus-Desktop-mac-arm64-"+candidate+".zip";
  if(entry?.updateTo?.version!==candidate||entry?.updateTo?.url!==expected)throw new Error("invalid_update_feed");
  const index=next.findIndex((part,i)=>part!==installed[i]);
  return index>=0&&next[index]!>installed[index]!;
}
