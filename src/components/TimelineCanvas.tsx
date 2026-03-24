/**
 * TimelineCanvas — React component that manages the <canvas> element,
 * handles resize, devicePixelRatio scaling, and delegates to the render engine.
 *
 * Also handles mouse/keyboard interaction for zoom, pan, and event selection.
 *
 * Performance architecture:
 * - All camera updates during interaction use the "fast path": update cameraRef
 *   directly, schedule a RAF, and debounce React state sync. This avoids the
 *   React re-render cascade (dispatch → reconciliation → new draw → useEffect → RAF)
 *   that would otherwise run on every wheel/pointer/momentum frame.
 * - Volatile props (selectedEventId, hoveredEventId, visibleEventIds,
 *   contextualEventIds) are stored in refs so the draw callback is not recreated
 *   when they change. A lightweight effect triggers redraws for those changes.
 */

import { useRef, useEffect, useCallback } from "react";
import type { CameraState } from "@/types";
import { useTimelineData } from "@/data/TimelineDataContext";
import { renderTimeline } from "@/timeline/renderer";
import { DEFAULT_THEME } from "@/timeline/renderer/types";
import type { RenderContext } from "@/timeline/renderer/types";
import { getZoomTier, getMinSignificance } from "@/timeline/zoom";
import { zoomAtPoint, pan as cameraPan } from "@/timeline/camera";
import { MomentumTracker } from "@/timeline/animation";
import { spanHitBoxes } from "@/timeline/renderer/layers/span-bars";
import { pointHitBoxes } from "@/timeline/renderer/layers/point-markers";
import { mediaHitBoxes } from "@/timeline/renderer/layers/media-bands";
import { ceHitBoxes } from "@/timeline/renderer/layers/time-axis";
import type { HitBox } from "@/timeline/renderer/types";

interface TimelineCanvasProps {
  camera: CameraState;
  onCameraChange: (camera: CameraState) => void;
  selectedEventId: string | null;
  onSelectEvent: (id: string | null) => void;
  hoveredEventId: string | null;
  onHoverEvent: (id: string | null) => void;
  onHoverPosition: (pos: { x: number; y: number } | null) => void;
  onViewportResize: (width: number, height: number) => void;
  visibleEventIds?: Set<string>;
  contextualEventIds?: Set<string>;
  showCEAxis?: boolean;
  ceAnchorExpanded?: number;
  ceAnchorEncyclopedia?: number;
  showMediaBands?: boolean;
  interactionDisabled?: boolean;
}

const EMPTY_SET = new Set<string>();

/** Cap DPR to keep the canvas backing store under a pixel budget.
 *  Without this, a 5K display @2x = 14.7M pixels = ~60MB/frame to composite. */
const MAX_CANVAS_PIXELS = 8_000_000; // 8M pixels ≈ 2828×2828
function cappedDpr(width: number, height: number): number {
  const natural = window.devicePixelRatio || 1;
  const maxDpr = Math.sqrt(MAX_CANVAS_PIXELS / (width * height || 1));
  return Math.min(natural, Math.max(1, maxDpr));
}

export function TimelineCanvas({
  camera,
  onCameraChange,
  selectedEventId,
  onSelectEvent,
  hoveredEventId,
  onHoverEvent,
  onHoverPosition,
  onViewportResize,
  visibleEventIds,
  contextualEventIds,
  showCEAxis = false,
  ceAnchorExpanded = 13160,
  ceAnchorEncyclopedia = 16200,
  showMediaBands = true,
  interactionDisabled = false,
}: TimelineCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const data = useTimelineData();
  const rafRef = useRef<number>(0);
  const isDragging = useRef(false);
  const dragStart = useRef({ x: 0, y: 0 });
  const hasDragged = useRef(false);
  const momentumRef = useRef(new MomentumTracker());
  const cancelMomentumRef = useRef<(() => void) | null>(null);
  const cameraRef = useRef(camera);
  const onCameraChangeRef = useRef(onCameraChange);
  onCameraChangeRef.current = onCameraChange;

  // ─── Volatile state refs ───
  // These change frequently (hover, selection, filters) but should NOT
  // cause the draw callback to be recreated. draw() reads them from refs.
  const selectedEventIdRef = useRef(selectedEventId);
  selectedEventIdRef.current = selectedEventId;
  const hoveredEventIdRef = useRef(hoveredEventId);
  hoveredEventIdRef.current = hoveredEventId;
  const visibleEventIdsRef = useRef(visibleEventIds);
  visibleEventIdsRef.current = visibleEventIds;
  const contextualEventIdsRef = useRef(contextualEventIds);
  contextualEventIdsRef.current = contextualEventIds;

  // ─── Cached viewport dimensions ───
  // DPR is capped to keep the canvas backing store under a pixel budget.
  // On very large or high-DPI displays, an uncapped canvas (e.g., 5120×2880 @2x
  // = 14.7M pixels) forces the GPU to clear and composite ~60MB per frame,
  // which can cause severe stutter.
  const viewportRef = useRef({ width: 0, height: 0, dpr: 1 });
  const canvasRectRef = useRef({ left: 0, top: 0 });

  // ─── Interaction guard ───
  const interactingRef = useRef(false);

  if (!interactingRef.current) {
    cameraRef.current = camera;
  }

  // ─── Debounced React state sync ───
  const syncTimerRef = useRef<number>(0);
  const syncToReact = useCallback(() => {
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = 0;
      interactingRef.current = false;
      onCameraChangeRef.current(cameraRef.current);
    }, 80);
  }, []);

  // ─── Pinch-to-zoom state ───
  const activePointers = useRef(new Map<number, { x: number; y: number }>());
  const lastPinchDist = useRef<number | null>(null);

  // ─── Render Loop ───

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const { width, height, dpr } = viewportRef.current;
    if (width === 0 || height === 0) return;

    const canvasW = Math.round(width * dpr);
    const canvasH = Math.round(height * dpr);
    if (canvas.width !== canvasW || canvas.height !== canvasH) {
      canvas.width = canvasW;
      canvas.height = canvasH;
      ctx.scale(dpr, dpr);
    }

    const rc: RenderContext = {
      ctx,
      camera: cameraRef.current,
      viewport: { width, height },
      zoomTier: getZoomTier(cameraRef.current.pixels_per_year),
      theme: DEFAULT_THEME,
      orientation: "horizontal",
      data,
      minSignificance: getMinSignificance(cameraRef.current.pixels_per_year),
      visibleEventIds: visibleEventIdsRef.current ?? EMPTY_SET,
      contextualEventIds: contextualEventIdsRef.current ?? EMPTY_SET,
      selectedEventId: selectedEventIdRef.current,
      hoveredEventId: hoveredEventIdRef.current,
      dpr,
      showCEAxis,
      ceAnchorExpanded,
      ceAnchorEncyclopedia,
      showMediaBands,
      mediaEntries: data.media,
      bottomAreaHeight: 30 + (showCEAxis ? 32 : 0),
    };

    renderTimeline(rc);
    // draw depends ONLY on truly static props — not on hover/selection/filters
  }, [data, showCEAxis, ceAnchorExpanded, ceAnchorEncyclopedia, showMediaBands]);

  const drawRef = useRef(draw);
  drawRef.current = draw;

  // Trigger redraw on camera or draw-callback changes (programmatic changes)
  useEffect(() => {
    rafRef.current = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafRef.current);
  }, [draw, camera]);

  // Trigger redraw when volatile state changes (hover, selection, filters)
  // This is a lightweight effect — it only schedules a RAF, doesn't recreate draw
  useEffect(() => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => drawRef.current());
  }, [selectedEventId, hoveredEventId, visibleEventIds, contextualEventIds]);

  // ─── Resize Observer + viewport caching ───

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container) return;

    if (canvas) {
      const rect = canvas.getBoundingClientRect();
      viewportRef.current = { width: rect.width, height: rect.height, dpr: cappedDpr(rect.width, rect.height) };
      canvasRectRef.current = { left: rect.left, top: rect.top };
    }

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        viewportRef.current = { width, height, dpr: cappedDpr(width, height) };
        onViewportResize(width, height);
        if (canvas) {
          const rect = canvas.getBoundingClientRect();
          canvasRectRef.current = { left: rect.left, top: rect.top };
        }
        cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(() => drawRef.current());
      }
    });

    observer.observe(container);
    return () => observer.disconnect();
  }, [onViewportResize]);

  // Cleanup debounce timer on unmount
  useEffect(() => {
    return () => {
      if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    };
  }, []);

  // ─── Hit Testing ───

  const hitTest = useCallback(
    (x: number, y: number): string | null => {
      const allHitBoxes: HitBox[] = [...mediaHitBoxes, ...pointHitBoxes, ...spanHitBoxes, ...ceHitBoxes];
      for (const box of allHitBoxes) {
        if (
          x >= box.x &&
          x <= box.x + box.width &&
          y >= box.y &&
          y <= box.y + box.height
        ) {
          return box.eventId;
        }
      }
      return null;
    },
    [],
  );

  // ─── Mouse Interaction ───

  const getCanvasCoords = useCallback((e: React.MouseEvent) => {
    const { left, top } = canvasRectRef.current;
    return { x: e.clientX - left, y: e.clientY - top };
  }, []);

  // ─── Wheel → Zoom/Pan ───
  // Two listeners: a PASSIVE one for the fast path (lets the browser's GPU-
  // accelerated compositor proceed without waiting for JS), and a non-passive
  // one that ONLY fires preventDefault for Ctrl+wheel to block page zoom.
  // Drawing is synchronous inside the handler for zero-latency response.

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (e: WheelEvent) => {
      if (interactionDisabled || isDragging.current) return;

      interactingRef.current = true;

      const x = e.clientX - canvasRectRef.current.left;
      const { width } = viewportRef.current;
      const cam = cameraRef.current;

      let deltaY = e.deltaY;
      let deltaX = e.deltaX;
      if (e.deltaMode === 1) { deltaY *= 30; deltaX *= 30; }
      if (e.deltaMode === 2) { deltaY *= 800; deltaX *= 800; }

      let newCam: typeof cam;

      if (e.ctrlKey) {
        const factor = Math.pow(2, -deltaY * 0.01);
        newCam = zoomAtPoint(cam, x, factor, width);
      } else if (e.shiftKey) {
        newCam = cameraPan(cam, -deltaY);
      } else if (Math.abs(deltaX) > Math.abs(deltaY)) {
        newCam = cameraPan(cam, -deltaX);
      } else {
        const factor = Math.pow(2, -deltaY * 0.002);
        newCam = zoomAtPoint(cam, x, factor, width);
      }

      // Synchronous draw — zero-latency visual update, no RAF delay
      cameraRef.current = newCam;
      drawRef.current();
      syncToReact();
    };

    // Prevent browser page zoom on Ctrl+wheel (pinch-to-zoom on macOS).
    // This is the ONLY reason we need a non-passive listener. It only
    // calls preventDefault for ctrlKey events to minimize compositor blocking.
    const preventPageZoom = (e: WheelEvent) => {
      if (e.ctrlKey) e.preventDefault();
    };

    canvas.addEventListener("wheel", handleWheel, { passive: true });
    canvas.addEventListener("wheel", preventPageZoom, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", handleWheel);
      canvas.removeEventListener("wheel", preventPageZoom);
    };
  }, [interactionDisabled, syncToReact]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (interactionDisabled) return;

      cancelMomentumRef.current?.();
      cancelMomentumRef.current = null;
      momentumRef.current.cancel();

      interactingRef.current = true;

      activePointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      (e.target as HTMLElement).setPointerCapture(e.pointerId);

      if (activePointers.current.size === 1) {
        isDragging.current = true;
        hasDragged.current = false;
        dragStart.current = { x: e.clientX, y: e.clientY };
      } else if (activePointers.current.size >= 2) {
        isDragging.current = false;
        const pts = [...activePointers.current.values()];
        lastPinchDist.current = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      }
    },
    [interactionDisabled],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (interactionDisabled) return;

      if (activePointers.current.has(e.pointerId)) {
        activePointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      if (activePointers.current.size >= 2 && lastPinchDist.current !== null) {
        const pts = [...activePointers.current.values()];
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const factor = dist / lastPinchDist.current;

        if (factor !== 1) {
          const { left } = canvasRectRef.current;
          const { width } = viewportRef.current;
          const midX = (pts[0].x + pts[1].x) / 2 - left;
          const newCam = zoomAtPoint(cameraRef.current, midX, factor, width);
          cameraRef.current = newCam;
          drawRef.current(); // synchronous draw
          syncToReact();
          lastPinchDist.current = dist;
        }
        return;
      }

      const { x, y } = getCanvasCoords(e as unknown as React.MouseEvent);

      if (isDragging.current) {
        const dx = e.clientX - dragStart.current.x;
        if (Math.abs(dx) > 2) hasDragged.current = true;
        dragStart.current = { x: e.clientX, y: e.clientY };
        momentumRef.current.push(dx);
        const newCam = cameraPan(cameraRef.current, dx);
        cameraRef.current = newCam;
        drawRef.current(); // synchronous draw
        syncToReact();
        return;
      }

      // Hover hit test
      const eventId = hitTest(x, y);
      onHoverEvent(eventId);
      if (eventId) {
        onHoverPosition({ x: e.clientX, y: e.clientY });
      } else {
        onHoverPosition(null);
      }
    },
    [hitTest, onHoverEvent, onHoverPosition, getCanvasCoords, interactionDisabled, syncToReact],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      activePointers.current.delete(e.pointerId);

      if (activePointers.current.size >= 2) {
        const pts = [...activePointers.current.values()];
        lastPinchDist.current = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        return;
      }

      if (activePointers.current.size < 2) {
        lastPinchDist.current = null;
      }

      if (activePointers.current.size === 0 && !isDragging.current && hasDragged.current) {
        return;
      }

      isDragging.current = false;

      if (!hasDragged.current) {
        // Click — flush camera and do hit test
        if (syncTimerRef.current) {
          window.clearTimeout(syncTimerRef.current);
          syncTimerRef.current = 0;
        }
        interactingRef.current = false;
        onCameraChangeRef.current(cameraRef.current);

        const { x, y } = getCanvasCoords(e as unknown as React.MouseEvent);
        const eventId = hitTest(x, y);
        onSelectEvent(eventId);
      } else {
        // Drag ended — start momentum with fast-path (no React re-renders per frame)
        interactingRef.current = true;
        cancelMomentumRef.current = momentumRef.current.startMomentum(
          (deltaPixels) => {
            const newCam = cameraPan(cameraRef.current, deltaPixels);
            cameraRef.current = newCam;
            cancelAnimationFrame(rafRef.current);
            rafRef.current = requestAnimationFrame(() => drawRef.current());
            syncToReact();
          },
        );
      }
    },
    [hitTest, onSelectEvent, getCanvasCoords, syncToReact],
  );

  const handlePointerCancel = useCallback((e: React.PointerEvent) => {
    activePointers.current.delete(e.pointerId);
    if (activePointers.current.size < 2) {
      lastPinchDist.current = null;
    }
    if (activePointers.current.size === 0) {
      isDragging.current = false;
      interactingRef.current = false;
    }
  }, []);

  return (
    <div
      ref={containerRef}
      className={`flex-1 relative overflow-hidden ${interactionDisabled ? "pointer-events-none" : "cursor-grab active:cursor-grabbing"}`}
    >
      <canvas
        ref={canvasRef}
        className="absolute inset-0 w-full h-full touch-none"
        style={{ willChange: "transform" }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
      />
    </div>
  );
}
