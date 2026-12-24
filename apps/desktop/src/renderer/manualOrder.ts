import { useSyncExternalStore, type DragEvent, type KeyboardEvent } from "react";
import { mergeProjectOrder, moveProject } from "@nexus/client/projectOrder";
import type { HostStatus } from "../shared/bridge";

/** Manual sidebar order, kept on this device per paired host, as on Mobile. */
export type HostOrder = { projects: string[]; threads: Record<string, string[]> };
const EMPTY: HostOrder = { projects: [], threads: {} };
const cache = new Map<string, HostOrder>();
const listeners = new Set<() => void>();
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const storageKey = (host: HostStatus) => "nexus.desktop.order:" + JSON.stringify([host.serverId, host.deviceId]);

function read(key: string): HostOrder {
  let value = cache.get(key);
  if (!value) {
    try {
      const raw = JSON.parse(localStorage.getItem(key) ?? "{}") as Partial<HostOrder>;
      value = { projects: strings(raw.projects), threads: Object.fromEntries(Object.entries(raw.threads ?? {}).map(([group, ids]) => [group, strings(ids)])) };
    } catch { value = EMPTY; }
    cache.set(key, value);
  }
  return value;
}
export function useHostOrder(host: HostStatus) {
  const key = storageKey(host);
  const order = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => read(key));
  const save = (next: HostOrder) => {
    cache.set(key, next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* kept for this session */ }
    listeners.forEach(listener => listener());
  };
  return [order, save] as const;
}

const TYPE = "application/x-nexus-order";
let dragged: { scope: string; id: string } | null = null;
const clearMarks = (node: HTMLElement) => node.classList.remove("drop-before", "drop-after");

/** Drag (or Alt+Up/Down) within one sibling list. `ids` is the order currently on screen. */
export function orderHandlers(scope: string, id: string, ids: readonly string[], commit: (next: string[]) => void) {
  const move = (from: string, to: string) => { if (from !== to && ids.includes(from) && ids.includes(to)) commit(moveProject(ids, from, to)); };
  return {
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => { e.stopPropagation(); dragged = { scope, id }; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData(TYPE, id); },
    onDragEnd: () => { dragged = null; },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (dragged?.scope !== scope || dragged.id === id) return;
      e.preventDefault(); e.stopPropagation();
      clearMarks(e.currentTarget);
      e.currentTarget.classList.add(ids.indexOf(dragged.id) < ids.indexOf(id) ? "drop-after" : "drop-before");
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) clearMarks(e.currentTarget); },
    onDrop: (e: DragEvent<HTMLElement>) => {
      clearMarks(e.currentTarget);
      if (dragged?.scope !== scope) return;
      e.preventDefault(); e.stopPropagation();
      move(dragged.id, id); dragged = null;
    },
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      if (!e.altKey || e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      const next = ids[ids.indexOf(id) + (e.key === "ArrowUp" ? -1 : 1)];
      e.preventDefault(); e.stopPropagation();
      if (next) move(id, next);
    }
  };
}
/** Menu counterpart of dragging; undefined at either end of the list. */
export function stepOrder(ids: readonly string[], id: string, offset: -1 | 1, commit: (next: string[]) => void) {
  const to = ids[ids.indexOf(id) + offset];
  return ids.includes(id) && to ? () => commit(moveProject(ids, id, to)) : undefined;
}
export const withSaved = (visible: readonly string[], saved: readonly string[] | undefined) => mergeProjectOrder(visible, saved ?? []);
