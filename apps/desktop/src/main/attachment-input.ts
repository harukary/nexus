export const MAX_ATTACHMENT_BYTES=25*1024*1024;
// Drop/paste supplies bytes from the selected browser File, never a local path.
export function attachmentInput(fileName:unknown,bytes:unknown){
  if(typeof fileName!=="string"||!fileName.trim()||fileName.length>255||fileName==="."||fileName===".."||/[\\/\x00-\x1f\x7f]/.test(fileName))throw new Error("Invalid attachment name.");
  if(!(bytes instanceof Uint8Array)||bytes.byteLength===0||bytes.byteLength>MAX_ATTACHMENT_BYTES)throw new Error("File size is outside the supported range.");
  return {fileName,contentBase64:Buffer.from(bytes).toString("base64")};
}
