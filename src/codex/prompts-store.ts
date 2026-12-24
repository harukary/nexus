import { MarkdownDefinitionStore, type MarkdownStoreOptions } from "../context/markdown-store.js";

export { MarkdownStoreError as PromptsStoreError } from "../context/markdown-store.js";
export type { DefinitionEntry as PromptEntry, DefinitionScope as PromptScope, DefinitionSourceOrigin as PromptSourceOrigin } from "../context/markdown-store.js";

/** Prompt-specific publication remains separate from the shared source file store. */
export class PromptsStore extends MarkdownDefinitionStore {
  constructor(options:Omit<MarkdownStoreOptions,"kind">={}) {
    super({...options,kind:"prompt"});
  }
}
