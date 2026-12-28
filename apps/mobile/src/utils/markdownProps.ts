import type { FileRef } from "@nexus/client/types";

function sameFileRefs(left: FileRef[] | undefined, right: FileRef[] | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((value, index) => {
    const other = right[index];
    return Boolean(other) && (value.kind??"file")===(other.kind??"file") && value.rootId === other.rootId && value.path === other.path &&
      value.revision === other.revision && value.startLine === other.startLine && value.endLine === other.endLine;
  });
}

type MarkdownProps = {
  text: string; compact?: boolean; allowHtmlPreview?: boolean; streaming?: boolean; fileRefs?: FileRef[];
  onPressFileRef?: unknown; relativeLink?: unknown; renderArtifact?: unknown;
};

/** Whether a Markdown row can keep its rendered output. */
export function sameMarkdownProps(previous: MarkdownProps, next: MarkdownProps): boolean {
  return previous.text === next.text && previous.compact === next.compact &&
    previous.allowHtmlPreview === next.allowHtmlPreview && previous.streaming === next.streaming &&
    previous.onPressFileRef === next.onPressFileRef &&
    previous.relativeLink === next.relativeLink &&
    previous.renderArtifact === next.renderArtifact &&
    sameFileRefs(previous.fileRefs, next.fileRefs);
}
