import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Gate for the infinite edge "flow" animations.
 *
 * A running infinite animation forces the compositor to submit a frame on
 * every display refresh, even when the canvas is visually static. This canvas
 * stacks many composited layers (backdrop-blur panels, nodes, minimap), so
 * producing those frames while idle pins the GPU process at high load. The
 * browser already pauses this work when the window is hidden; this gate gives
 * the same behaviour while the window is foreground but nothing is changing.
 *
 * The edge animation therefore plays only while the canvas is actively
 * changing (pan/zoom, node drag, connect, streaming) and for a short tail
 * afterwards. When interaction stops it pauses and no frames are produced, so
 * the GPU stays quiet; the moment work resumes it plays again. The visual is
 * unchanged whenever something is actually happening.
 */
export const EDGE_ANIM_IDLE_MS = 1500;

export function useEdgeAnimGate(idleMs: number = EDGE_ANIM_IDLE_MS) {
  const [active, setActive] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const markActive = useCallback(() => {
    setActive(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setActive(false), idleMs);
  }, [idleMs]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return {
    active,
    // Applied to <ReactFlow>, which merges it onto the `.react-flow` root.
    gateClass: active ? 'edge-anim-on' : 'edge-anim-off',
    markActive,
  };
}
