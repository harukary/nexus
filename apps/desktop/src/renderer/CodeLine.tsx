import hljs from "highlight.js/lib/common";

/** One source line coloured by the file's extension. highlight.js escapes the input it wraps. */
export function CodeLine({text,path}:{text:string;path:string}){
  const extension=path.split("/").at(-1)!.split(".").at(-1)!.toLowerCase();
  if(!hljs.getLanguage(extension)||text.length>2000)return <>{text}</>;
  return <span dangerouslySetInnerHTML={{__html:hljs.highlight(text,{language:extension,ignoreIllegals:true}).value}}/>;
}
