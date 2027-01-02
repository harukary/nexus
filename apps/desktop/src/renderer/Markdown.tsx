import {createContext,memo,useContext,useMemo,useState,type ReactNode} from "react";
import ReactMarkdown,{type Components,type Options} from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import {Copy,Check} from "lucide-react";
import {isHtmlPreviewLanguage} from "@nexus/client/htmlPreview";
import {isMermaidLanguage} from "@nexus/client/mermaidPreview";
import {parseArtifactRefUri} from "@nexus/client/artifactRef";
import {parseThreadLink,type OpenThreadLink} from "@nexus/client/threadLink";
import {parsePageLink,type OpenPageLink} from "@nexus/client/pages";
import type {ConversationMessage} from "@nexus/client/types";
import {unwrap,type HostStatus} from "../shared/bridge";
import {HtmlPreview,MermaidPreview} from "./HtmlPreview";
import {InlineArtifact} from "./MessageArtifacts";

function textOf(node:ReactNode):string{
 if(typeof node==="string"||typeof node==="number")return String(node);
 if(Array.isArray(node))return node.map(textOf).join("");
 if(node&&typeof node==="object"&&"props" in node)return textOf((node.props as {children?:ReactNode}).children);
 return "";
}
export function CopyText({text,label="Copy",compact=false}:{text:string;label?:string;compact?:boolean}){
 const [status,setStatus]=useState<"idle"|"copied"|"failed">("idle");
 return <button className="icon-button copy-text" aria-label={label} title={status==="failed"?"Copy failed":label} onClick={()=>void window.nexus.copyText(text).then(unwrap).then(()=>setStatus("copied")).catch(()=>setStatus("failed"))}>{status==="copied"?<Check size={14}/>:<Copy size={14}/>} {!compact&&(status==="copied"?"Copied":status==="failed"?"Copy failed":label)}</button>;
}
function CodeBlock({children,allowHtmlPreview=false,streaming=false}:{children:ReactNode;allowHtmlPreview?:boolean;streaming?:boolean}){
 const child=children&&typeof children==="object"&&!Array.isArray(children)&&"props" in children?children.props as {className?:string}:null;
 const language=child?.className?.split(" ").find(name=>name.startsWith("language-"))?.slice(9)??"";
 if(allowHtmlPreview&&isHtmlPreviewLanguage(language))return <HtmlPreview raw={textOf(children)} streaming={streaming}/>;
 if(allowHtmlPreview&&isMermaidLanguage(language))return <MermaidPreview raw={textOf(children)} streaming={streaming}/>;
 return <div className="code-block"><div className="code-toolbar"><span>{language||"Code"}</span><CopyText text={textOf(children)}/></div><pre>{children}</pre></div>;
}
/** Provided by a Thread; elsewhere a Thread link stays plain text. */
export const ThreadLinkContext=createContext<OpenThreadLink|null>(null);
/** Provided where a page link can be resolved to a Project. */
export const PageLinkContext=createContext<OpenPageLink|null>(null);
function SafeLink({href,children}:{href?:string;children:ReactNode}){
 const [failed,setFailed]=useState(false);
 const openThreadLink=useContext(ThreadLinkContext);
 const openPageLink=useContext(PageLinkContext);
 const thread=parseThreadLink(href),page=parsePageLink(href);
 if(thread&&openThreadLink)return <a href={href} onClick={e=>{e.preventDefault();openThreadLink(thread.conversationId,thread.messageId);}}>{children}</a>;
 if(page&&openPageLink)return <a href={href} onClick={e=>{e.preventDefault();openPageLink(page);}}>{children}</a>;
 if(!href||!/^https?:\/\//i.test(href))return <span>{children}</span>;
 return <><a href={href} onClick={e=>{e.preventDefault();setFailed(false);void window.nexus.openExternal(href).then(unwrap).catch(()=>setFailed(true));}}>{children}</a>{failed&&<small role="alert" className="error"> Link unavailable</small>}</>;
}
function safeMarkdownUrl(url:string):string{
 if(parseArtifactRefUri(url)||parseThreadLink(url)||parsePageLink(url))return url;
 if(/^https?:\/\//i.test(url))return url;
 return "";
}
function hasInlineArtifactNode(node:unknown):boolean{
 if(!node||typeof node!=="object")return false;
 const record=node as {tagName?:string;properties?:{src?:unknown};children?:unknown[]};
 if(record.tagName==="img"&&typeof record.properties?.src==="string"&&parseArtifactRefUri(record.properties.src))return true;
 return Array.isArray(record.children)?record.children.some(hasInlineArtifactNode):false;
}
type ArtifactContext={host:HostStatus;message:ConversationMessage;names?:Record<string,string>};
type MessageProps={text:string;allowHtmlPreview?:boolean;streaming?:boolean;artifactContext?:ArtifactContext};
const MessageContext=createContext<Omit<MessageProps,"text">>({});
// Element types must keep their identity: a new renderer function would rebuild
// every node, remounting previews and attachments and dropping the selection.
function InlineImage({src,alt}:{src?:unknown;alt?:string}){
 const {artifactContext}=useContext(MessageContext);
 const artifactId=parseArtifactRefUri(typeof src==="string"?src:undefined);
 if(!artifactId||!artifactContext)return null;
 return <InlineArtifact host={artifactContext.host} message={artifactContext.message} artifactId={artifactId} alt={alt} names={artifactContext.names}/>;
}
function Pre({children}:{children?:ReactNode}){
 const {allowHtmlPreview,streaming}=useContext(MessageContext);
 return <CodeBlock allowHtmlPreview={allowHtmlPreview} streaming={streaming}>{children}</CodeBlock>;
}
export const markdownComponents:Components={
 a:({href,children})=><SafeLink href={href}>{children}</SafeLink>,
 img:({src,alt})=><InlineImage src={src} alt={alt}/>,
 p:({node,children})=>hasInlineArtifactNode(node)?<div className="markdown-artifact-block">{children}</div>:<p>{children}</p>,
 pre:({children})=><Pre>{children}</Pre>,
 table:({children})=><div className="markdown-table"><table>{children}</table></div>
};
const remarkPlugins:Options["remarkPlugins"]=[remarkGfm];
const rehypePlugins:Options["rehypePlugins"]=[rehypeHighlight];
export function sameMessageProps(a:MessageProps,b:MessageProps):boolean{
 return a.text===b.text&&a.allowHtmlPreview===b.allowHtmlPreview&&a.streaming===b.streaming&&
  a.artifactContext?.host===b.artifactContext?.host&&a.artifactContext?.message===b.artifactContext?.message&&a.artifactContext?.names===b.artifactContext?.names;
}
/** Parsing and highlighting are repeated only for the message that changed. */
export const Message=memo(function Message({text,allowHtmlPreview=false,streaming=false,artifactContext}:MessageProps){
 const context=useMemo(()=>({allowHtmlPreview,streaming,artifactContext}),[allowHtmlPreview,streaming,artifactContext]);
 return <MessageContext.Provider value={context}><div className="markdown"><ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} skipHtml urlTransform={safeMarkdownUrl} disallowedElements={["iframe","video","audio","object","embed","script","style"]} components={markdownComponents}>{text}</ReactMarkdown></div></MessageContext.Provider>;
},sameMessageProps);
