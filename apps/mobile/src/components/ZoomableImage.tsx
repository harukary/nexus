import React, { useRef } from "react";
import { Animated, PanResponder, StyleSheet, View, type GestureResponderEvent } from "react-native";
import { DOUBLE_TAP_ZOOM, zoomAround, type Point, type Zoom } from "./zoomMath";

/** Full-frame image with pinch zoom, drag while zoomed and double tap to toggle. */
export function ZoomableImage({ uri, label }: { uri: string; label: string }) {
  const frame = useRef<React.ComponentRef<typeof View>>(null);
  const box = useRef({ left: 0, top: 0, width: 0, height: 0 });
  const zoom = useRef<Zoom>({ scale: 1, x: 0, y: 0 });
  const start = useRef<{ count: number; zoom: Zoom; point: Point; distance: number } | null>(null);
  const tap = useRef({ time: 0, moved: false });
  const scale = useRef(new Animated.Value(1)).current;
  const offset = useRef(new Animated.ValueXY()).current;

  const apply = (next: Zoom) => {
    zoom.current = next;
    scale.setValue(next.scale);
    offset.setValue({ x: next.x, y: next.y });
  };
  const measure = () => frame.current?.measureInWindow((left, top, width, height) => { box.current = { left, top, width, height }; });
  const read = (event: GestureResponderEvent) => {
    const [a, b] = event.nativeEvent.touches;
    if (!a) return null;
    const { left, top, width, height } = box.current;
    const point = {
      x: (b ? (a.pageX + b.pageX) / 2 : a.pageX) - left - width / 2,
      y: (b ? (a.pageY + b.pageY) / 2 : a.pageY) - top - height / 2,
    };
    return { count: b ? 2 : 1, point, distance: b ? Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY) : 0 };
  };

  const responder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => { start.current = null; tap.current.moved = false; measure(); },
    onPanResponderMove: (event, gesture) => {
      const touch = read(event);
      if (!touch) return;
      if (touch.count > 1 || Math.hypot(gesture.dx, gesture.dy) > 8) tap.current.moved = true;
      // Lifting or adding a finger restarts the gesture from the current zoom.
      if (start.current?.count !== touch.count) start.current = { ...touch, zoom: zoom.current };
      const from = start.current;
      const ratio = touch.count > 1 && from.distance > 0 ? touch.distance / from.distance : 1;
      apply(zoomAround(from.zoom, from.zoom.scale * ratio, from.point, touch.point, box.current));
    },
    onPanResponderRelease: (event) => {
      if (tap.current.moved) { tap.current.time = 0; return; }
      const now = Date.now();
      if (now - tap.current.time > 300) { tap.current.time = now; return; }
      tap.current.time = 0;
      const { left, top, width, height } = box.current;
      const point = { x: event.nativeEvent.pageX - left - width / 2, y: event.nativeEvent.pageY - top - height / 2 };
      apply(zoomAround(zoom.current, zoom.current.scale > 1 ? 1 : DOUBLE_TAP_ZOOM, point, point, box.current));
    },
  })).current;

  return (
    <View ref={frame} onLayout={() => { apply({ scale: 1, x: 0, y: 0 }); measure(); }} style={styles.frame} {...responder.panHandlers}>
      <Animated.Image
        source={{ uri }}
        resizeMode="contain"
        accessibilityLabel={label}
        style={[styles.image, { transform: [{ translateX: offset.x }, { translateY: offset.y }, { scale }] }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { flex: 1, width: "100%", overflow: "hidden" },
  image: { width: "100%", height: "100%" },
});
