#!/usr/bin/env node
// Fixture for the external GitHub CLI boundary. No network, credentials or
// arbitrary GitHub operations are permitted; all Nexus/Git state is real.
const args=process.argv.slice(2);
if(args.length!==6||args.slice(0,5).join(" ")!=="api --hostname github.com --method GET")process.exit(1);
const match=/^repos\/nexus-fixture\/(alpha|beta)\/(.+)$/.exec(args[5]);
if(!match)process.exit(1);
const now="2026-01-01T00:00:00Z";
const issue={number:17,title:"Fixture issue",state:"open",updated_at:now,user:{login:"fixture"},body:"## Design\n\n| Area | Status |\n| --- | --- |\n| UI | Ready |\n\n- [x] Scope checked\n\n```ts\nconst value = 1;\n```\n\n[Safe link](https://example.invalid) [Unsafe link](javascript:alert(1))\n\n<img src=\"https://example.invalid/image.png\" />"};
const pull={number:23,title:"Fixture pull request",state:"open",updated_at:now,user:{login:"fixture"},body:"Review the fixture.",changed_files:2,additions:7,deletions:1};
const suffix=match[2];
let result;
if(suffix.startsWith("issues?"))result=[issue,{...pull,pull_request:{}}];
else if(suffix.startsWith("pulls?"))result=[pull];
else if(suffix==="issues/17")result=issue;
else if(suffix==="pulls/23")result=pull;
else if(/^issues\/(17|23)\/comments\?per_page=30$/.test(suffix))result=[{id:1,body:"Fixture comment",created_at:now,user:{login:"fixture"}}];
else process.exit(1);
process.stdout.write(JSON.stringify(result));
