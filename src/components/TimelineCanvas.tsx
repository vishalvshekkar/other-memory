/**
 * TimelineCanvas — React component that manages the <canvas> element,
 * handles resize, devicePixelRatio scaling, and delegates to the render engine.
 *
 * Also handles mouse/keyboard interaction for zoom, pan, and event selection.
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

  // ─── Cached viewport dimensions ───
  // Avoids calling getBoundingClientRect() (forces layout reflow) every frame.
  // Updated only from ResizeObserver and initial mount.
  const viewportRef = useRef({ width: 0, height: 0, dpr: window.devicePixelRatio || 1 });
  const canvasRectRef = useRef({ left: 0, top: 0 });

  // ─── Interaction guard ───
  // When true, fast-path handlers own cameraRef — React renders must not
  // overwrite it with stale state from the throttled sync echo.
  const interactingRef = useRef(false);

  // Only sync camera from React props when NOT in a fast-path interaction.
  if (!interactingRef.current) {
    cameraRef.current = camera;
  }

  // ─── Debounced React state sync ───
  // Canvas redraws happen immediately via RAF; React state updates are
  // debounced so the footer/URL/controls sync after interaction settles.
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

    // Use cached viewport dimensions — no DOM reads in the hot render path
    const { width, height, dpr } = viewportRef.current;
    if (width === 0 || height === 0) return;

    // Set canvas backing store size for crisp rendering.
    // Round to integers — canvas.width truncates floats, so without rounding
    // the comparison would fail every frame when width*dpr is fractional,
    // causing the canvas to be cleared and the context reset 60+ times/sec.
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
      visibleEventIds: visibleEventIds ?? new Set(),
      contextualEventIds: contextualEventIds ?? new Set(),
      selectedEventId,
      hoveredEventId,
      dpr,
      showCEAxis,
      ceAnchorExpanded,
      ceAnchorEncyclopedia,
      showMediaBands,
      mediaEntries: data.media,
      // Only axis + CE rows reserve bottom space. Media bands position
      // themselves above the axis independently — including media here
      // would push the axis up and create dead space below.
      bottomAreaHeight: 30 + (showCEAxis ? 32 : 0),
    };

    renderTimeline(rc);
  }, [data, selectedEventId, hoveredEventId, visibleEventIds, contextualEventIds, showCEAxis, ceAnchorExpanded, ceAnchorEncyclopedia, showMediaBands]);

  const drawRef = useRef(draw);
  drawRef.current = draw;

  useEffect(() => {
    rafRef.current = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafRef.current);
  }, [draw, camera]);

  // ─── Resize Observer + viewport caching ───

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container) return;

    // Read initial dimensions
    if (canvas) {
      const rect = canvas.getBoundingClientRect();
      viewportRef.current = { width: rect.width, height: rect.height, dpr: window.devicePixelRatio || 1 };
      canvasRectRef.current = { left: rect.left, top: rect.top };
    }

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        viewportRef.current = { width, height, dpr: window.devicePixelRatio || 1 };
        onViewportResize(width, height);
        // Update canvas position for coordinate mapping
        if (canvas) {
          const rect = canvas.getBoundingClientRect();
          canvasRectRef.current = { left: rect.left, top: rect.top };
        }
        // Schedule a redraw with new dimensions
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

  // ─── Wheel → Zoom/Pan (native listener for reliable preventDefault) ───

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (e: WheelEvent) => {
      if (interactionDisabled || isDragging.current) return;
      e.preventDefault();

      interactingRef.current = true;

      // Use cached rect — no getBoundingClientRect() per wheel event
      const x = e.clientX - canvasRectRef.current.left;
      const { width } = viewportRef.current;
      const cam = cameraRef.current;

      // Normalize delta for deltaMode (Firefox uses line-based scrolling)
      let deltaY = e.deltaY;
      let deltaX = e.deltaX;
      if (e.deltaMode === 1) { deltaY *= 30; deltaX *= 30; }
      if (e.deltaMode === 2) { deltaY *= 800; deltaX *= 800; }

      let newCam: typeof cam;

      // Pinch-to-zoom gesture (macOS trackpad reports ctrlKey for pinch)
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

      // Fast-path: update ref + schedule RAF directly, debounce React sync
      cameraRef.current = newCam;
      cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => drawRef.current());
      syncToReact();
    };

    canvas.addEventListener("wheel", handleWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", handleWheel);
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

      // ─── Pinch-to-zoom (two pointers active) ───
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
          cancelAnimationFrame(rafRef.current);
          rafRef.current = requestAnimationFrame(() => drawRef.current());
          syncToReact();
          lastPinchDist.current = dist;
        }
        return;
      }

      // ─── Single-pointer drag ───
      const { x, y } = getCanvasCoords(e as unknown as React.MouseEvent);

      if (isDragging.current) {
        const dx = e.clientX - dragStart.current.x;
        if (Math.abs(dx) > 2) hasDragged.current = true;
        dragStart.current = { x: e.clientX, y: e.clientY };
        momentumRef.current.push(dx);
        const newCam = cameraPan(cameraRef.current, dx);
        cameraRef.current = newCam;
        cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(() => drawRef.current());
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

      // Flush final camera state to React immediately (bypass debounce)
      if (syncTimerRef.current) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = 0;
      }
      interactingRef.current = false;
      onCameraChangeRef.current(cameraRef.current);

      if (!hasDragged.current) {
        const { x, y } = getCanvasCoords(e as unknown as React.MouseEvent);
        const eventId = hitTest(x, y);
        onSelectEvent(eventId);
      } else {
        cancelMomentumRef.current = momentumRef.current.startMomentum(
          (deltaPixels) => {
            const newCam = cameraPan(cameraRef.current, deltaPixels);
            cameraRef.current = newCam;
            onCameraChangeRef.current(newCam);
          },
        );
      }
    },
    [hitTest, onSelectEvent, getCanvasCoords],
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
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
      />
    </div>
  );
}
