import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Modal image that zooms with a trackpad pinch (or Ctrl + wheel); double click toggles. */
export function ZoomableImage({ src, alt }: { src: string; alt: string }) {
  const frame = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ x: number; y: number; ratio: number } | null>(null);
  const [view, setView] = useState({ zoom: 1, width: 0 });

  const zoomTo = (next: (zoom: number) => number, clientX: number, clientY: number) => {
    const node = frame.current!, image = node.firstElementChild as HTMLImageElement;
    const box = node.getBoundingClientRect();
    setView(old => {
      const zoom = Math.min(8, Math.max(1, next(old.zoom)));
      const width = old.zoom === 1 ? image.clientWidth : old.width;
      anchor.current = { x: clientX - box.left, y: clientY - box.top, ratio: zoom / old.zoom };
      return { zoom, width };
    });
  };
  useEffect(() => {
    const node = frame.current!;
    // Chromium reports a trackpad pinch as a Ctrl wheel; it must be non-passive to cancel it.
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      zoomTo(zoom => zoom * Math.exp(-event.deltaY / 100), event.clientX, event.clientY);
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, []);
  useLayoutEffect(() => {
    const node = frame.current!, at = anchor.current;
    if (!at) return;
    anchor.current = null;
    node.scrollLeft = (node.scrollLeft + at.x) * at.ratio - at.x;
    node.scrollTop = (node.scrollTop + at.y) * at.ratio - at.y;
  }, [view]);

  const zoomed = view.zoom > 1;
  return <div ref={frame} className={"zoomable-image" + (zoomed ? " zoomed" : "")} onDoubleClick={event => zoomTo(zoom => zoom > 1 ? 1 : 2.5, event.clientX, event.clientY)}>
    <img className="artifact-modal-media" src={src} alt={alt} draggable={false} style={zoomed ? { width: view.width * view.zoom, maxWidth: "none", maxHeight: "none" } : undefined} />
  </div>;
}
