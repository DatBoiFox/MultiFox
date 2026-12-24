import React, { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import type { EventEmitter } from "node:events";
import { Box, Text, measureElement, useWindowSize, type BoxProps, type DOMElement, type Key } from "ink";
import { mouseLog, type MouseEvent } from "./mouse";
import { theme } from "./theme";

/** Runs the same action as a key press; lets buttons reuse the keyboard handler. */
export type Press = (input: string, key?: Partial<Key>) => void;

/** Click position relative to the clicked element's top-left cell. */
export interface ClickInfo {
  x: number;
  y: number;
}

interface Target {
  node: () => DOMElement | null;
  handlers: () => ClickableHandlers;
  setHover: (on: boolean) => void;
}

const interactive = (h: ClickableHandlers) => Boolean(h.onClick || h.onDoubleClick || h.onMiddleClick);

interface ClickableHandlers {
  onClick?: (at: ClickInfo) => void;
  onDoubleClick?: (at: ClickInfo) => void;
  onMiddleClick?: () => void;
}

interface MouseRegistry {
  register(id: string, target: Target): () => void;
  events: EventEmitter;
}

const MouseContext = createContext<MouseRegistry | undefined>(undefined);

const DOUBLE_CLICK_MS = 400;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const contains = (r: Rect, x: number, y: number) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;

/** Inside the element and inside every clipping ancestor (content scrolled out of an overflow="hidden" box can't be clicked). */
function hit(node: DOMElement, x: number, y: number): Rect | undefined {
  const rect = measureElement(node);

  if (!rect.width || !rect.height || !contains(rect, x, y)) {
    return undefined;
  }

  for (let p = node.parentNode; p; p = p.parentNode) {
    if (p.style?.overflow === "hidden" || p.style?.overflowY === "hidden") {
      if (!contains(measureElement(p), x, y)) {
        return undefined;
      }
    }
  }

  return rect;
}

/**
 * Screen row of the frame's first line. Ink writes a trailing newline after frames shorter than the
 * screen and none after full-screen ones; anything taller than the screen scrolls its top off.
 * Alternate screen: the frame starts at row 0 (see anchorAltScreen). Main screen: it sits at the bottom.
 */
export function frameOrigin(height: number, rows: number, altScreen: boolean): number {
  if (!rows || !height) {
    return 0;
  }

  if (height >= rows) {
    return rows - height;
  }

  return altScreen ? 0 : rows - height - 1;
}

export interface MouseProviderProps {
  /** Emits "mouse" events (see createMouseStdin). */
  events: EventEmitter;

  /** Alternate screen: the app starts at the top row. Otherwise it sits at the bottom of the terminal. */
  altScreen?: boolean;

  /** Two clicks on the same element within this time are a double click. */
  doubleClickMs?: number;
  children: React.ReactNode;
}

/** Routes terminal clicks to the most specific <Clickable> under the pointer and highlights it on hover. */
export function MouseProvider({
  events,
  altScreen = true,
  doubleClickMs = DOUBLE_CLICK_MS,
  children,
}: MouseProviderProps) {
  const targets  = useRef(new Map<string, Target>());
  const root     = useRef<DOMElement>(null);
  const { rows } = useWindowSize();
  const rowsRef  = useRef(rows);

  rowsRef.current = rows;

  const last    = useRef<{ id: string; at: number }>(undefined);
  const pointer = useRef<{ x: number; y: number }>(undefined);
  const hovered = useRef<string>(undefined);
  const recheck = useRef<NodeJS.Timeout>(undefined);

  /** The smallest interactive target under a screen cell. */
  const targetAt = (x: number, screenY: number) => {
    const origin = frameOrigin(root.current ? measureElement(root.current).height : 0, rowsRef.current, altScreen);
    const y      = screenY - origin;
    let best: { id: string; target: Target; rect: Rect } | undefined;

    for (const [id, target] of targets.current) {
      const node = target.node();
      const rect = node && interactive(target.handlers()) ? hit(node, x, y) : undefined;

      if (rect && (!best || rect.width * rect.height < best.rect.width * best.rect.height)) {
        best = { id, target, rect };
      }
    }

    return { best, y, origin };
  };

  const setHovered = (id: string | undefined) => {
    if (id === hovered.current) {
      return;
    }

    targets.current.get(hovered.current ?? "")?.setHover(false);
    hovered.current = id;
    targets.current.get(id ?? "")?.setHover(true);
  };

  // Views change under a still pointer; re-evaluate once the new layout is in.
  const scheduleRecheck = () => {
    clearTimeout(recheck.current);

    recheck.current = setTimeout(() => {
      if (pointer.current) {
        setHovered(targetAt(pointer.current.x, pointer.current.y).best?.id);
      }
    }, 0);
  };

  useEffect(() => {
    const onMouse = (e: MouseEvent) => {
      pointer.current = { x: e.x, y: e.y };

      if (e.kind === "move") {
        return setHovered(targetAt(e.x, e.y).best?.id);
      }

      if (e.kind !== "down" || e.button === "right") {
        return;
      }

      const { best, y, origin } = targetAt(e.x, e.y);

      mouseLog(
        `click ${e.button} at ${e.x},${y} (origin ${origin}) · ${targets.current.size} targets · hit ${best ? JSON.stringify(best.rect) : "nothing"}`,
      );

      if (!best) {
        return;
      }

      const h  = best.target.handlers();
      const at = { x: e.x - best.rect.x, y: y - best.rect.y };

      if (e.button === "middle") {
        return h.onMiddleClick?.();
      }

      const now    = Date.now();
      const double = last.current?.id === best.id && now - last.current.at < doubleClickMs;

      last.current = double ? undefined : { id: best.id, at: now };

      if (double && h.onDoubleClick) {
        h.onDoubleClick(at);
      } else {
        h.onClick?.(at);
      }

      scheduleRecheck();
    };

    events.on("mouse", onMouse);

    return () => {
      events.off("mouse", onMouse);
      clearTimeout(recheck.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, altScreen, doubleClickMs]);

  const registry = useRef<MouseRegistry>({
    events,
    register: (id, target) => {
      targets.current.set(id, target);
      scheduleRecheck();

      return () => {
        targets.current.delete(id);

        if (hovered.current === id) {
          hovered.current = undefined;
        }

        scheduleRecheck();
      };
    },
  });

  return (
    <MouseContext.Provider value={registry.current}>
      <Box ref={root} flexDirection="column">
        {children}
      </Box>
    </MouseContext.Provider>
  );
}

export type ClickableProps = BoxProps & ClickableHandlers & { children?: React.ReactNode };

/**
 * A Box that reacts to mouse clicks and gets the hover background while the pointer is over it.
 * Without a MouseProvider (tests, --no-mouse) it is just a Box.
 */
export function Clickable({ onClick, onDoubleClick, onMiddleClick, children, ...box }: ClickableProps) {
  const registry          = useContext(MouseContext);
  const id                = useId();
  const ref               = useRef<DOMElement>(null);
  const [hover, setHover] = useState(false);
  const handlers          = useRef<ClickableHandlers>({});

  handlers.current = { onClick, onDoubleClick, onMiddleClick };

  useEffect(
    () => registry?.register(id, { node: () => ref.current, handlers: () => handlers.current, setHover }),
    [registry, id],
  );

  const lit = hover && interactive(handlers.current);

  return (
    <Box ref={ref} {...box} backgroundColor={lit ? theme.hover : box.backgroundColor}>
      {children}
    </Box>
  );
}

/** Subscribe to wheel events anywhere on screen; `e.x` tells which column the pointer is over. */
export function useWheel(handler: (dir: "up" | "down", e: MouseEvent) => void) {
  const registry = useContext(MouseContext);
  const latest   = useRef(handler);

  latest.current = handler;

  useEffect(() => {
    if (!registry) {
      return;
    }

    const onMouse = (e: MouseEvent) => {
      if (e.kind === "wheel" && e.dir) {
        latest.current(e.dir, e);
      }
    };

    registry.events.on("mouse", onMouse);

    return () => {
      registry.events.off("mouse", onMouse);
    };
  }, [registry]);
}

export interface Hint {
  /** Key shown highlighted, e.g. "Enter" or "x". */
  keys: string;
  label: string;

  /** Same action as pressing the key; hints without one are plain text. */
  onPress?: () => void;
}

/** A footer line of key hints where every hint with an action is also a button. */
export function Hints({ items, suffix }: { items: Hint[]; suffix?: string }) {
  return (
    <Box flexWrap="wrap">
      {items.map((h, i) => (
        <Box key={h.keys + h.label}>
          {i > 0 ? <Text color={theme.muted}> · </Text> : null}
          <Clickable onClick={h.onPress}>
            <Text color={theme.muted}>
              <Text color={h.onPress ? theme.accent : theme.muted}>{h.keys}</Text> {h.label}
            </Text>
          </Clickable>
        </Box>
      ))}
      {suffix ? <Text color={theme.muted}>{suffix}</Text> : null}
    </Box>
  );
}
