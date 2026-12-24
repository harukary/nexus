import { useEffect, useMemo, useState } from "react";
import { Code2, Eye, Maximize2 } from "lucide-react";
import {
  buildSandboxedHtmlDocument,
  parseHtmlPreview,
  type HtmlPreviewTheme,
} from "@nexus/client/htmlPreview";
import { Modal } from "./Modal";
import { CopyText } from "./Markdown";

function readEffectiveTheme(): HtmlPreviewTheme {
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "dark" || attr === "light") return attr;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function useEffectiveTheme(): HtmlPreviewTheme {
  const [theme, setTheme] = useState<HtmlPreviewTheme>(() => readEffectiveTheme());
  useEffect(() => {
    const sync = () => setTheme(readEffectiveTheme());
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    mq?.addEventListener?.("change", sync);
    return () => {
      observer.disconnect();
      mq?.removeEventListener?.("change", sync);
    };
  }, []);
  return theme;
}

export function HtmlPreview({
  raw,
  streaming = false,
}: {
  raw: string;
  streaming?: boolean;
}) {
  const theme = useEffectiveTheme();
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [expanded, setExpanded] = useState(false);
  const parsed = useMemo(() => parseHtmlPreview(raw), [raw]);

  const srcDoc = useMemo(() => {
    if (!parsed.ok) return "";
    return buildSandboxedHtmlDocument(parsed.value.html, theme);
  }, [parsed, theme]);

  if (!parsed.ok) {
    return (
      <div className="code-block">
        <div className="code-toolbar">
          <span>
            nexus-html{parsed.error === "too_large" ? " · too large for preview" : ""}
          </span>
          <CopyText text={raw} />
        </div>
        <pre><code>{raw}</code></pre>
      </div>
    );
  }

  const { title, height, isSvgOnly } = parsed.value;
  const badge = isSvgOnly ? "SVG" : "Static HTML";

  return (
    <div className="html-preview" data-testid="html-preview">
      <div className="html-preview-toolbar">
        <div className="html-preview-heading">
          <span className="html-preview-title" title={title}>{title}</span>
          <span className="html-preview-badge">{badge}</span>
        </div>
        <div className="html-preview-actions">
          <button
            type="button"
            className="icon-button"
            aria-label={mode === "preview" ? "Show source" : "Show preview"}
            aria-pressed={mode === "source"}
            title={mode === "preview" ? "Show source" : "Show preview"}
            onClick={() => setMode(mode === "preview" ? "source" : "preview")}
          >
            {mode === "preview" ? <Code2 size={14} /> : <Eye size={14} />}
            <span>{mode === "preview" ? "Source" : "Preview"}</span>
          </button>
          {!streaming && (
            <button
              type="button"
              className="icon-button"
              aria-label="Expand preview"
              title="Expand preview"
              onClick={() => setExpanded(true)}
            >
              <Maximize2 size={14} />
            </button>
          )}
          <CopyText text={raw} compact />
        </div>
      </div>

      {mode === "source" ? (
        <pre className="html-preview-source"><code>{raw}</code></pre>
      ) : streaming ? (
        <div className="html-preview-placeholder" style={{ minHeight: Math.min(height, 140) }}>
          <span>Generating visual preview…</span>
        </div>
      ) : (
        <iframe
          className="html-preview-frame"
          style={{ height }}
          title={title}
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
        />
      )}

      {expanded && !streaming && (
        <Modal title={title} wide close={() => setExpanded(false)}>
          <iframe
            className="html-preview-modal-frame"
            title={title}
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
          />
        </Modal>
      )}
    </div>
  );
}
