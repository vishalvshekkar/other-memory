/**
 * Render orchestrator — manages the layer stack and draws the timeline.
 *
 * For MVP: single canvas, full redraw every frame.
 * Future: split into background/content/overlay canvases for selective redraw.
 */

import type { RenderContext, RenderLayer } from "./types";
import { eraBandsLayer } from "./layers/era-bands";
import { densityHeatmapLayer } from "./layers/density-heatmap";
import { spanBarsLayer } from "./layers/span-bars";
import { pointMarkersLayer } from "./layers/point-markers";
import { arcLinesLayer } from "./layers/arc-lines";
import { labelsLayer } from "./layers/labels";
import { timeAxisLayer } from "./layers/time-axis";
import { mediaBandsLayer } from "./layers/media-bands";
import { overlayLayer } from "./layers/overlay";

/** The ordered layer stack — drawn bottom to top */
const layers: RenderLayer[] = [
  eraBandsLayer,        // Layer 1: Era background bands
  densityHeatmapLayer,  // Layer 2: Density heatmap
  spanBarsLayer,        // Layer 3: Span bars
  pointMarkersLayer,    // Layer 4: Point/milestone markers
  arcLinesLayer,        // Layer 5: Arc connection lines
  labelsLayer,          // Layer 6: Labels
  timeAxisLayer,        // Time axis (always present)
  mediaBandsLayer,      // Media bands (movies/TV shows)
  overlayLayer,         // Layer 7: Hover/selection overlay
];

// ─── Frame timing for performance diagnosis ───
let frameTimeSmoothed = 0;
let lastFrameTs = 0;
let frameDeltaSmoothed = 0;
const FRAME_TIME_ALPHA = 0.1;

/** Render the full timeline */
export function renderTimeline(rc: RenderContext): void {
  const t0 = performance.now();
  const { ctx, viewport, theme } = rc;

  // Clear canvas
  ctx.fillStyle = theme.bgPrimary;
  ctx.fillRect(0, 0, viewport.width, viewport.height);

  // Render each layer in order
  for (const layer of layers) {
    ctx.save();
    layer.render(rc);
    ctx.restore();
  }

  // Frame timing overlay (top-right corner, always visible in dev)
  const frameTime = performance.now() - t0;
  frameTimeSmoothed = frameTimeSmoothed === 0
    ? frameTime
    : frameTimeSmoothed * (1 - FRAME_TIME_ALPHA) + frameTime * FRAME_TIME_ALPHA;

  // Frame-to-frame delta (shows actual FPS)
  const now = performance.now();
  if (lastFrameTs > 0) {
    const delta = now - lastFrameTs;
    frameDeltaSmoothed = frameDeltaSmoothed === 0
      ? delta
      : frameDeltaSmoothed * (1 - FRAME_TIME_ALPHA) + delta * FRAME_TIME_ALPHA;
  }
  lastFrameTs = now;

  if (import.meta.env.DEV) {
    const fps = frameDeltaSmoothed > 0 ? Math.round(1000 / frameDeltaSmoothed) : 0;
    ctx.save();
    ctx.font = "10px monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "top";
    // Draw time (how long renderTimeline takes)
    ctx.fillStyle = frameTimeSmoothed > 12 ? "rgba(255, 80, 80, 0.8)" : "rgba(100, 255, 100, 0.5)";
    ctx.fillText(`draw: ${frameTimeSmoothed.toFixed(1)}ms`, viewport.width - 8, 8);
    // Frame delta (time between frames = actual responsiveness)
    ctx.fillStyle = frameDeltaSmoothed > 25 ? "rgba(255, 80, 80, 0.8)" : "rgba(100, 255, 100, 0.5)";
    ctx.fillText(`delta: ${frameDeltaSmoothed.toFixed(0)}ms  ${fps}fps`, viewport.width - 8, 22);
    ctx.restore();
  }
}
