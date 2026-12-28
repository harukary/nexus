import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {describe,expect,it} from "vitest";
import {Message,sameMessageProps} from "../src/renderer/Markdown";

describe("Desktop Markdown memo",()=>{
  const host={serverId:"s"} as never,message={messageId:1} as never,names={};
  const props={text:"a",artifactContext:{host,message,names}};
  it("ignores a rebuilt context wrapper around unchanged values",()=>{
    expect(sameMessageProps(props,{text:"a",artifactContext:{host,message,names}})).toBe(true);
    expect(sameMessageProps(props,{...props,text:"ab"})).toBe(false);
    expect(sameMessageProps(props,{...props,streaming:true})).toBe(false);
    expect(sameMessageProps(props,{text:"a",artifactContext:{host,message:{messageId:1} as never,names}})).toBe(false);
  });
  it("renders tables, code and paragraphs through the shared renderers",()=>{
    const html=renderToStaticMarkup(createElement(Message,{text:"p\n\n|a|\n|-|\n|1|\n\n```ts\nconst a=1;\n```"}));
    expect(html).toContain('class="markdown-table"');
    expect(html).toContain('class="code-block"');
    expect(html).toContain("<p>p</p>");
  });
});
