import React, { useEffect, useRef, useState } from "react";
import { PanResponder, ScrollView, StyleSheet, Text, View } from "react-native";
import { CornerDownRight, Folder, GripVertical } from "lucide-react-native";
import { useI18n } from "../../i18n/I18nProvider";
import { useTheme } from "../../theme";
import { moveProject, reorderDestination } from "@nexus/client/projectOrder";
import { projectSiblingTarget, projectTree, type ProjectTreeRow } from "@nexus/client/projectNavigation";

type Item = ProjectTreeRow & { name: string; host?: string; kind?: "project" | "thread" | "section" };
const ROW_HEIGHT = 48;
const EDGE = 56;
type Drag = { key: string; from: number; to: number; originY: number; startScroll: number; y: number };

function Grip({ name, onBegin, onMove, onEnd, onStep }: {
  name: string; onBegin: (y: number) => void; onMove: (y: number) => void;
  onEnd: (commit: boolean) => void; onStep: (delta: number) => void;
}) {
  const { theme: { colors } } = useTheme();
  const { locale } = useI18n();
  const callbacks = useRef({ onBegin, onMove, onEnd, onStep });
  callbacks.current = { onBegin, onMove, onEnd, onStep };
  const responder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderGrant: (_, gesture) => callbacks.current.onBegin(gesture.y0),
    onPanResponderMove: (_, gesture) => callbacks.current.onMove(gesture.moveY),
    onPanResponderRelease: () => callbacks.current.onEnd(true),
    onPanResponderTerminate: () => callbacks.current.onEnd(false),
    onPanResponderTerminationRequest: () => false
  })).current;
  return <View {...responder.panHandlers} accessible accessibilityRole="adjustable" accessibilityLabel={name}
    accessibilityHint={locale === "ja" ? "ドラッグ、または上下の調整で並び替え" : "Drag or adjust to reorder"}
    accessibilityActions={[{ name: "increment", label: "Move down" }, { name: "decrement", label: "Move up" }]}
    onAccessibilityAction={e => callbacks.current.onStep(e.nativeEvent.actionName === "increment" ? 1 : -1)}
    style={styles.grip}><GripVertical size={20} color={colors.fg.secondary}/></View>;
}

export function ProjectReorderList({ items, onMove }: { items: Item[]; onMove: (key: string, target: string) => void }) {
  const { theme: { colors } } = useTheme();
  const viewport = useRef<React.ComponentRef<typeof View>>(null), scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const bounds = useRef({ top: 0, height: 0 });
  const scrollY = useRef(0);
  const latest = useRef(items); latest.current = items;
  const [drag, setDrag] = useState<Drag | null>(null);
  const active = useRef<Drag | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopTimer = () => { if (timer.current !== null) clearInterval(timer.current); timer.current = null; };
  useEffect(() => () => { if (timer.current !== null) clearInterval(timer.current); }, []);
  const update = (y: number, offsetY = scrollY.current) => {
    const d = active.current;
    if (!d) return;
    const offset = y - d.originY + offsetY - d.startScroll;
    const hovered=reorderDestination(d.from, offset, ROW_HEIGHT, latest.current.length);
    const next = { ...d, y, to: projectSiblingTarget(latest.current,d.from,hovered) };
    active.current = next;
    setDrag(next);
  };
  const begin = (key: string, y: number) => {
    const from = latest.current.findIndex(i => i.key === key);
    if (from < 0) return;
    stopTimer();
    viewport.current?.measureInWindow((_x, top, _width, height) => { bounds.current = { top, height }; });
    const d = { key, from, to: from, originY: y, y, startScroll: scrollY.current };
    active.current = d; setDrag(d);
    timer.current = setInterval(() => {
      const current = active.current, { top, height } = bounds.current;
      if (!current || !height) return;
      const relative = current.y - top;
      const direction = relative < EDGE ? -1 : relative > height - EDGE ? 1 : 0;
      if (!direction) return;
      const next = Math.max(0, Math.min(Math.max(0, latest.current.length * ROW_HEIGHT - height), scrollY.current + direction * 10));
      if (next === scrollY.current) return;
      scrollY.current = next;
      scroll.current?.scrollTo({ y: next, animated: false });
      update(current.y, next);
    }, 25);
  };
  const finish = (commit: boolean) => {
    stopTimer();
    const d = active.current;
    active.current = null; setDrag(null);
    if (!commit || !d || latest.current[d.from]?.key !== d.key) return;
    const target = latest.current[d.to]?.key;
    if (target && target !== d.key) onMove(d.key, target);
  };
  // If an asynchronous host refresh changes the list during a drag, do not move the wrong row.
  const signature = JSON.stringify(items.map(i => [i.key,i.parentKey]));
  useEffect(() => { if (active.current) finish(false); }, [signature]);
  const preview=drag?projectTree(moveProject(items.map(item=>item.key),drag.key,items[drag.to]?.key??drag.key),
    new Map(items.map(item=>[item.key,item.parentKey]))):items;
  const previewIndex=new Map(preview.map((item,index)=>[item.key,index]));
  return <View ref={viewport} collapsable={false} style={{ flex: 1 }} onLayout={e => {
    bounds.current.height = e.nativeEvent.layout.height;
    viewport.current?.measureInWindow((_x, top, _w, height) => { bounds.current = { top, height }; });
  }}>
    <ScrollView ref={scroll} scrollEnabled={!drag} scrollEventThrottle={16} onScroll={e => {
      scrollY.current = e.nativeEvent.contentOffset.y;
      if (active.current) update(active.current.y, scrollY.current);
    }}>
      {items.map((item, index) => {
        const selected = drag?.key === item.key;
        const shift=((previewIndex.get(item.key)??index)-index)*ROW_HEIGHT;
        const isThread = item.kind === "thread";
        const isSection = item.kind === "section";
        return <View key={item.key} style={[styles.row, { paddingLeft:12+Math.min(item.depth,4)*14, backgroundColor: selected ? colors.accent.soft : colors.bg.canvas, borderBottomColor: colors.border.subtle, zIndex: selected ? 10 : 0, transform: [{ translateY: shift }] }]}>
          {isThread ? <CornerDownRight size={14} color={colors.fg.muted}/> : <Folder size={16} color={colors.fg.secondary}/>}
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: isThread ? 14 : 15, fontWeight: isThread ? "400" : "600", color: isThread ? colors.fg.secondary : colors.fg.primary }}>{item.name}</Text>
          {item.host ? <Text numberOfLines={1} style={{ maxWidth: 80, fontSize: 12, color: colors.fg.secondary }}>{item.host}</Text> : null}
          {isSection ? <View style={styles.grip}/> : <Grip name={item.name} onBegin={y=>begin(item.key,y)} onMove={y=>update(y)} onEnd={finish}
            onStep={delta=>{const siblings=items.filter(row=>row.parentKey===item.parentKey);const target=siblings[siblings.findIndex(row=>row.key===item.key)+delta]?.key;if(target)onMove(item.key,target);}}/>}
        </View>;
      })}
    </ScrollView>
  </View>;
}
const styles = StyleSheet.create({
  row: { height: ROW_HEIGHT, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 12, paddingRight: 4, borderBottomWidth: StyleSheet.hairlineWidth },
  grip: { width: 48, height: ROW_HEIGHT, alignItems: "center", justifyContent: "center" }
});
