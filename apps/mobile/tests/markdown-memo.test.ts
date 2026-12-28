import { describe, expect, it } from "vitest";
import { sameMarkdownProps } from "../src/utils/markdownProps";

describe("Markdown row memo",()=>{
  const renderArtifact=()=>null;
  const ref={rootId:"primary",path:"a.ts",startLine:1};
  const props={text:"a",streaming:true,fileRefs:[ref],renderArtifact};
  it("keeps a row whose content and renderers are unchanged",()=>{
    expect(sameMarkdownProps(props,{...props,fileRefs:[{...ref}]})).toBe(true);
  });
  it("renders again for new text, completion or a new renderer",()=>{
    expect(sameMarkdownProps(props,{...props,text:"ab"})).toBe(false);
    expect(sameMarkdownProps(props,{...props,streaming:false})).toBe(false);
    expect(sameMarkdownProps(props,{...props,renderArtifact:()=>null})).toBe(false);
    expect(sameMarkdownProps(props,{...props,fileRefs:[{...ref,startLine:2}]})).toBe(false);
  });
});
