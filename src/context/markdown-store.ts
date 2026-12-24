import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { isProtectedWorkspaceWritePath, readRootFileBytes, WorkspaceReadError } from "../projects/workspace-reader.js";
import { findRepoRoot } from "../codex/path-utils.js";
import { resolveNexusContextHome } from "./shared-context-sync.js";
import { resolveUserContextRoot } from "./context-composer.js";

export type DefinitionScope = "common" | "repo" | "user";
export type DefinitionSourceOrigin = "common" | "private_user" | "project";

export interface DefinitionEntry {
  name: string;
  scope: DefinitionScope;
  origin: DefinitionSourceOrigin;
  path: string;
  editable: boolean;
  generatedPath?: string;
}

export type DefinitionKind = "prompt" | "subagent";
type DefinitionErrorCode = `${DefinitionKind}_${"name_reserved"|"symlink_not_allowed"|"not_found"|"revision_conflict"|"invalid_content"|"unavailable"}` | `invalid_${DefinitionKind}_name` | "repo_root_not_found";

export interface MarkdownStoreOptions {
  codexHome?: string;
  nexusContextHome?: string;
  commonContextRoot?: string;
  kind: DefinitionKind;
}

export class MarkdownStoreError extends Error {
  constructor(
    public readonly code: DefinitionErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "MarkdownStoreError";
  }
}

const MAX_DEFINITION_BYTES = 512 * 1024;

function isValidDefinitionName(name: string): boolean {
  return name.length <= 512 && name.split("/").every(segment => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(segment) &&
    !isProtectedWorkspaceWritePath(segment, true)) && !isProtectedWorkspaceWritePath(name + ".md", false);
}

function readDefinitionFile(filePath: string, dir: string, kind:DefinitionKind): {content:string;revision:string} {
  assertNoSymlink(filePath, path.dirname(dir),kind);
  let stat:fs.Stats;
  try { stat=fs.lstatSync(filePath); }
  catch(error) {
    if((error as NodeJS.ErrnoException).code==="ENOENT")throw new MarkdownStoreError(`${kind}_not_found`,"Definition not found");
    throw error;
  }
  if(!stat.isFile()||stat.nlink!==1||stat.size>MAX_DEFINITION_BYTES)throw new MarkdownStoreError(`${kind}_unavailable`,"Definition is not an eligible regular file");
  const canonicalDir=fs.realpathSync.native(dir);
  let bytes:Buffer;
  try {bytes=readRootFileBytes(canonicalDir,path.relative(dir,filePath),MAX_DEFINITION_BYTES).buffer;}
  catch(error){if(error instanceof WorkspaceReadError)throw new MarkdownStoreError(`${kind}_unavailable`,"Definition could not be read safely");throw error;}
  if(!isUtf8(bytes)||bytes.includes(0))throw new MarkdownStoreError(`${kind}_invalid_content`,"Definition must be UTF-8 text");
  const after=fs.lstatSync(filePath);
  if(after.dev!==stat.dev||after.ino!==stat.ino||after.mtimeMs!==stat.mtimeMs||after.ctimeMs!==stat.ctimeMs||
    after.size!==stat.size||bytes.length!==stat.size)throw new MarkdownStoreError(`${kind}_revision_conflict`,"Definition changed while reading");
  const revision=createHash("sha256").update(JSON.stringify([path.join(canonicalDir,path.relative(dir,filePath)),stat.dev,stat.ino,stat.birthtimeMs,stat.mtimeMs,stat.ctimeMs])).update(bytes).digest("hex");
  return {content:bytes.toString("utf8"),revision};
}

function resolveDefinitionDir(input: {
  cwd: string;
  scope: DefinitionScope;
  nexusContextHome?: string;
  commonContextRoot?: string;
  kind:DefinitionKind;
}): string {
  if (input.scope === "common") {
    if (!input.commonContextRoot) {
      throw new MarkdownStoreError("repo_root_not_found", "common Context root is required");
    }
    return path.join(path.resolve(input.commonContextRoot), input.kind+"s");
  }
  if (input.scope === "user") {
    return path.join(resolveUserContextRoot(resolveNexusContextHome(input.nexusContextHome)), input.kind+"s");
  }
  const repoRoot = findRepoRoot(input.cwd);
  if (!repoRoot) {
    throw new MarkdownStoreError("repo_root_not_found", `repo root not found from cwd: ${path.resolve(input.cwd)}`, {
      cwd: path.resolve(input.cwd),
    });
  }
  return path.join(repoRoot, ".agents", input.kind==="prompt"?"commands":"subagents");
}

function definitionFilePath(input: {
  cwd: string;
  scope: DefinitionScope;
  name: string;
  nexusContextHome?: string;
  commonContextRoot?: string;
  kind:DefinitionKind;
}): string {
  if (!isValidDefinitionName(input.name)||(input.kind==="subagent"&&input.name.includes("/"))) {
    throw new MarkdownStoreError(`invalid_${input.kind}_name`, `invalid definition name: ${input.name}`, { name: input.name });
  }
  const filePath = path.join(
    resolveDefinitionDir({
      cwd: input.cwd,
      scope: input.scope,
      kind:input.kind,
      ...(input.nexusContextHome !== undefined ? { nexusContextHome: input.nexusContextHome } : {}),
      ...(input.commonContextRoot !== undefined ? { commonContextRoot: input.commonContextRoot } : {}),
    }),
    `${input.name}.md`,
  );
  assertNoSymlink(filePath, path.dirname(resolveDefinitionDir(input)),input.kind);
  return filePath;
}

function assertNoSymlink(filePath: string, boundary: string, kind:DefinitionKind): void {
  let current = path.resolve(filePath);
  while (current !== path.dirname(current)) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new MarkdownStoreError(`${kind}_symlink_not_allowed`, `Definition path contains a symlink: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (current === path.resolve(boundary)) break;
    current = path.dirname(current);
  }
}

function listDefinitionsInDir(input: {
  dirPath: string;
  kind:DefinitionKind;
  scope: DefinitionScope;
  origin: DefinitionSourceOrigin;
  editable: boolean;
  generatedRoot?: string;
}): DefinitionEntry[] {
  if (!fs.existsSync(input.dirPath)) {
    return [];
  }
  assertNoSymlink(input.dirPath, path.dirname(input.dirPath),input.kind);
  const out: DefinitionEntry[] = [];
  let visited=0;
  const walk = (currentDir: string): void => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      if(++visited>10000)throw new MarkdownStoreError(`${input.kind}_unavailable`,"Definition catalog exceeds its limit");
      const absolutePath = path.join(currentDir, entry.name);
      const relativePath = path.relative(input.dirPath, absolutePath).split(path.sep).join("/");
      if(isProtectedWorkspaceWritePath(relativePath,entry.isDirectory()))continue;
      if (entry.isDirectory()) {
        if(input.kind==="prompt"&&isValidDefinitionName(relativePath))walk(absolutePath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) {
        continue;
      }
      const name = relativePath.slice(0, -3);
      if (!isValidDefinitionName(name)) {
        continue;
      }
      out.push({
        name,
        scope: input.scope,
        origin: input.origin,
        path: absolutePath,
        editable: input.editable,
        ...(input.generatedRoot ? { generatedPath: path.join(input.generatedRoot, relativePath) } : {}),
      });
    }
  };
  walk(input.dirPath);
  return out;
}

export class MarkdownDefinitionStore {
  constructor(
    private readonly options: MarkdownStoreOptions,
  ) {}

  list(cwd: string, scopes:readonly DefinitionScope[]=["repo","user","common"]): DefinitionEntry[] {
    const repoRoot = scopes.includes("repo")?findRepoRoot(cwd):null;
    const entries: DefinitionEntry[] = [];
    const codexPromptsRoot = this.options.kind==="prompt"&&this.options.codexHome ? path.join(path.resolve(this.options.codexHome), "prompts") : undefined;

    if (scopes.includes("common")&&this.options.commonContextRoot) {
      entries.push(...listDefinitionsInDir({
        dirPath: path.join(path.resolve(this.options.commonContextRoot), this.options.kind+"s"),
        kind:this.options.kind,
        scope: "common",
        origin: "common",
        editable: false,
        ...(codexPromptsRoot ? { generatedRoot: codexPromptsRoot } : {}),
      }));
    }

    if(scopes.includes("user"))entries.push(...listDefinitionsInDir({
      dirPath: path.join(resolveUserContextRoot(resolveNexusContextHome(this.options.nexusContextHome)), this.options.kind+"s"),
      kind:this.options.kind,
      scope: "user",
      origin: "private_user",
      editable: true,
      ...(codexPromptsRoot ? { generatedRoot: codexPromptsRoot } : {}),
    }));

    if (repoRoot) {
      entries.push(...listDefinitionsInDir({
        dirPath: path.join(repoRoot, ".agents", this.options.kind==="prompt"?"commands":"subagents"),
        kind:this.options.kind,
        scope: "repo",
        origin: "project",
        editable: true,
        ...(this.options.kind==="prompt"?{generatedRoot:path.join(repoRoot,".codex","prompts")}:{})
      }));
    }

    const priority: Record<DefinitionScope, number> = { repo: 0, user: 1, common: 2 };
    return entries.sort((a, b) => a.name.localeCompare(b.name) || priority[a.scope] - priority[b.scope] || a.path.localeCompare(b.path));
  }

  read(input: { cwd: string; name: string; scope?: DefinitionScope }): { entry: DefinitionEntry; content: string; revision:string } {
    if (input.scope) {
      const filePath = definitionFilePath({
        cwd: input.cwd,
        scope: input.scope,
        name: input.name,
        kind:this.options.kind,
        ...(this.options.nexusContextHome !== undefined ? { nexusContextHome: this.options.nexusContextHome } : {}),
        ...(this.options.commonContextRoot !== undefined ? { commonContextRoot: this.options.commonContextRoot } : {}),
      });
      const value=readDefinitionFile(filePath,resolveDefinitionDir({cwd:input.cwd,scope:input.scope,...this.options}),this.options.kind);
      const origin: DefinitionSourceOrigin = input.scope === "common" ? "common" : input.scope === "user" ? "private_user" : "project";
      return {
        entry: {
          name: input.name,
          scope: input.scope,
          origin,
          path: filePath,
          editable: input.scope !== "common",
        },
        ...value,
      };
    }
    const found = this.list(input.cwd).find((entry) => entry.name === input.name);
    if (!found) {
      throw new MarkdownStoreError(`${this.options.kind}_not_found`,"Definition not found");
    }
    return this.read({...input,scope:found.scope});
  }

  readExisting(input:{cwd:string;name:string;scope:DefinitionScope}):ReturnType<MarkdownDefinitionStore["read"]>|null {
    try{return this.read(input);}catch(error){
      if(error instanceof MarkdownStoreError&&error.code===`${this.options.kind}_not_found`)return null;
      throw error;
    }
  }

  write(input: { cwd: string; name: string; scope: Exclude<DefinitionScope, "common">; content: string; expectedRevision?:string|null }): DefinitionEntry {
    if(Buffer.byteLength(input.content)>MAX_DEFINITION_BYTES||input.content.includes("\0")||Buffer.from(input.content).toString("utf8")!==input.content)
      throw new MarkdownStoreError(`${this.options.kind}_invalid_content`,"Definition must be valid UTF-8 text within 512 KiB");
    if (input.scope === "user" && this.options.commonContextRoot) {
      const commonPath = definitionFilePath({
        cwd: input.cwd,
        scope: "common",
        kind:this.options.kind,
        name: input.name,
        commonContextRoot: this.options.commonContextRoot,
      });
      if (fs.existsSync(commonPath)) {
        throw new MarkdownStoreError(`${this.options.kind}_name_reserved`, `Definition name is already owned by common context: ${input.name}`, {
          name: input.name,
          path: commonPath,
          owner: "common",
        });
      }
    }
    const filePath = definitionFilePath({
      cwd: input.cwd,
      scope: input.scope,
      name: input.name,
      kind:this.options.kind,
      ...(this.options.nexusContextHome !== undefined ? { nexusContextHome: this.options.nexusContextHome } : {}),
    });
    const existing=this.readExisting(input);
    if(input.expectedRevision!==undefined&&(existing?.revision??null)!==input.expectedRevision)
      throw new MarkdownStoreError(`${this.options.kind}_revision_conflict`,"Definition changed; reload before editing");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    assertNoSymlink(filePath, path.dirname(resolveDefinitionDir({ ...input, ...this.options })),this.options.kind);
    const temporaryPath = `${filePath}.tmp-${randomUUID()}`;
    try {
      fs.writeFileSync(temporaryPath, input.content, { encoding: "utf8", flag: "wx", mode: 0o600 });
      if(input.expectedRevision===null){
        try{fs.linkSync(temporaryPath,filePath);}
        catch(error){if((error as NodeJS.ErrnoException).code==="EEXIST")throw new MarkdownStoreError(`${this.options.kind}_revision_conflict`,"Definition already exists");throw error;}
      }else{
        if(input.expectedRevision!==undefined&&this.readExisting(input)?.revision!==input.expectedRevision)
          throw new MarkdownStoreError(`${this.options.kind}_revision_conflict`,"Definition changed; reload before editing");
        fs.renameSync(temporaryPath, filePath);
      }
    } finally {
      fs.rmSync(temporaryPath, { force: true });
    }
    return {
      name: input.name,
      scope: input.scope,
      origin: input.scope === "user" ? "private_user" : "project",
      path: filePath,
      editable: true,
    };
  }

  delete(input: { cwd: string; name: string; scope: Exclude<DefinitionScope, "common">;expectedRevision?:string }): boolean {
    const filePath = definitionFilePath({
      cwd: input.cwd,
      scope: input.scope,
      name: input.name,
      kind:this.options.kind,
      ...(this.options.nexusContextHome !== undefined ? { nexusContextHome: this.options.nexusContextHome } : {}),
    });
    const existing=this.readExisting(input);
    if(!existing)return false;
    if(input.expectedRevision!==undefined&&existing.revision!==input.expectedRevision)throw new MarkdownStoreError(`${this.options.kind}_revision_conflict`,"Definition changed; reload before deleting");
    fs.unlinkSync(filePath);
    return true;
  }
}
