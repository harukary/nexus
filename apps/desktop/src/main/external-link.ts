export function externalHttpUrl(raw:unknown):string{
 if(typeof raw!=="string"||raw.length>8192||!/^https?:\/\//i.test(raw)||/[\x00-\x1f\x7f]/.test(raw))throw new Error("Invalid link.");
 const url=new URL(raw);
 if(!["http:","https:"].includes(url.protocol)||url.username||url.password||!url.hostname)throw new Error("Unsupported link.");
 return url.href;
}
