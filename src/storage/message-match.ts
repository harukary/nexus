/** Literal substring matching shared by Thread navigation and in-Thread search. */
export const likePattern=(q:string)=>"%"+q.replace(/[\\%_]/g,"\\$&")+"%";

/** One line of context around the first occurrence, so a result says why it matched. */
export function matchSnippet(text:string,q:string,around=60):string{
  const flat=text.replace(/\s+/g," ").trim(), needle=q.replace(/\s+/g," ");
  const at=Math.max(0,flat.toLowerCase().indexOf(needle.toLowerCase()));
  const start=Math.max(0,at-around/2), end=Math.min(flat.length,at+needle.length+around*2);
  return (start>0?"…":"")+flat.slice(start,end)+(end<flat.length?"…":"");
}
