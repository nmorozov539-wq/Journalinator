/**
 * Canvas background controller.
 *
 * Owns the resolved background appearance, its renderer adapter, the static paint/geometry cache
 * and the screen-space painter lifecycle. The renderer takes screen pixels, so the viewport is
 * the canvas's own client box; panning changes only texture/picture phase and reuses the cached
 * command geometry instead of re-rendering every frame.
 *
 * Integrates with the host's public canvas fields (`root`, `view`, `appearance`,
 * `backgroundAppearance`, `backgroundPainter`, `backgroundPaint`, `backgroundPaintKey`,
 * `backgroundPaintFor`, `backgroundRenderer`, `backgroundAppearanceSignature`) and with
 * `selectionBar` so the selected-note toolbar receives the same facade.
 */
import { paintBackground } from "../background-painter.mjs";
import { isDeskBackground } from "../../appearance/desk-surfaces.mjs";
import { createDeskSurfaceController } from "./desk-surface.mjs";

export function createBackgroundController(host) {
  host.backgroundPainter = null;
  host.backgroundPaint = null;
  host.backgroundPaintKey = null;
  host.backgroundPaintFor = null;
  host.backgroundAppearance = null;
  host.backgroundAppearanceSignature = null;
  host.backgroundRenderer = null;
  host.deskSurface = null;

  function disposeDeskSurface() {
    host.deskSurface?.dispose?.();
    host.deskSurface = null;
  }

  /**
   * Connects or disconnects the canonical appearance paint path. The host supplies the
   * appearance facade and the background value it already resolved; the canvas never resolves
   * a target or reads a setting itself. Passing null/undefined restores the legacy CSS board.
   */
  function setAppearance(appearance = null, backgroundResolved = null) {
    const marker = isDeskBackground(backgroundResolved);
    const signature = backgroundResolved ? JSON.stringify(backgroundResolved) : null;
    const renderer = marker ? null : (appearance?.renderers?.renderBackground ?? null);
    if (marker) {
      if (host.appearance === appearance && host.backgroundAppearanceSignature === signature
          && host.backgroundRenderer === null && host.deskSurface) return host;
    } else if (host.appearance === appearance && host.backgroundAppearanceSignature === signature
        && host.backgroundRenderer === appearance?.renderers?.renderBackground && host.backgroundPaint) {
      return host;
    }
    host.appearance = appearance ?? null;
    host.backgroundAppearance = backgroundResolved ?? null;
    host.backgroundAppearanceSignature = signature;
    host.backgroundRenderer = renderer;
    host.backgroundPaint = null;
    host.backgroundPaintKey = null;
    host.backgroundPaintFor = null;
    host.selectionBar?.setAppearance?.(host.appearance);
    if (marker) {
      host.backgroundPainter?.dispose?.();
      host.backgroundPainter = null;
      // CSS uses this attribute to hide the legacy ::before/::after board layers.
      host.root.dataset.jnAppearance = "on";
      if (!host.deskSurface && host.backgroundLayer) {
        host.deskSurface = createDeskSurfaceController(host.backgroundLayer);
      }
      host.deskSurface?.setMarker?.(host.backgroundAppearance);
      paint();
    } else {
      disposeDeskSurface();
      if (host.appearance && host.backgroundAppearance) {
        host.root.dataset.jnAppearance = "on";
        paint();
      } else {
        delete host.root.dataset.jnAppearance;
        dispose();
      }
    }
    return host;
  }

  /**
   * The renderer takes screen pixels, so the viewport is the canvas's own client box. Detached
   * or zero-sized roots fall back to their border box and finally to 1px, never to a guess.
   * Callers that already know the measured local viewport size can pass `{width,height}` (or
   * `{viewport:{width,height}}`) to avoid a layout read after DOM writes.
   */
  function backgroundViewport(known = null) {
    const hint = known?.viewport ?? known;
    let width = Number(hint?.width) || 0;
    let height = Number(hint?.height) || 0;
    if (!(width > 0) || !(height > 0)) {
      width = Number(host.root.clientWidth) || 0;
      height = Number(host.root.clientHeight) || 0;
      if (!(width > 0) || !(height > 0)) {
        const rect = host.root.getBoundingClientRect?.();
        if (!(width > 0)) width = Number(rect?.width) || 0;
        if (!(height > 0)) height = Number(rect?.height) || 0;
      }
    }
    const zoom = host.view.k || 1;
    return {
      width: width > 0 ? width : 1,
      height: height > 0 ? height : 1,
      // The renderer multiplies pan by zoom; pass world pan so the texture phase
      // matches the screen-space legacy pattern (view.x/y are screen pixels).
      panX: host.view.x / zoom,
      panY: host.view.y / zoom,
      zoom
    };
  }

  /** Paint the resolved commands into the dedicated screen-space layer. */
  function paintNow(knownViewport = null, options = {}) {
    const travel = options === true || options?.travel === true || options?.transient === true;
    if (isDeskBackground(host.backgroundAppearance)) {
      if (!host.backgroundLayer || !host.deskSurface) return;
      host.deskSurface.paint(backgroundViewport(knownViewport), { travel });
      return;
    }
    if (!host.appearance || !host.backgroundAppearance || !host.backgroundLayer) return;
    const render = host.appearance.renderers?.renderBackground;
    if (typeof render !== "function") return;
    const viewport = backgroundViewport(knownViewport);
    const key = `${viewport.width}|${viewport.height}|${viewport.zoom}`;
    if (host.backgroundPaint && host.backgroundPaintKey === key
        && host.backgroundPaintFor === host.backgroundAppearance
        && host.backgroundRenderer === render) {
      // Panning changes only texture/picture phase; reuse the static geometry instead of
      // running the renderer (and its clone/freeze) every frame.
      host.backgroundPainter?.update(panPaint(viewport));
      return;
    }
    const paint = render({ appearance: host.backgroundAppearance, viewport });
    if (!paint) return;
    host.backgroundPaint = paint;
    host.backgroundPaintKey = key;
    host.backgroundPaintFor = host.backgroundAppearance;
    if (!host.backgroundPainter) {
      host.backgroundPainter = paintBackground(host.backgroundLayer, paint);
    } else {
      host.backgroundPainter.update(paint);
    }
  }

  /** Rewrite only viewport-dependent offsets on a cached background description. */
  function panPaint(viewport) {
    const modulo = (value, size) => size ? ((value % size) + size) % size : 0;
    const zoom = viewport.zoom || 1;
    const commands = (Array.isArray(host.backgroundPaint.commands)
      ? host.backgroundPaint.commands : []).map(command => {
      if (command.type === "texture") {
        return {
          ...command,
          offsetX: modulo(viewport.panX * zoom, command.tileWidth),
          offsetY: modulo(viewport.panY * zoom, command.tileHeight)
        };
      }
      if (command.type === "picture" && command.repeat) {
        return {
          ...command,
          x: modulo(viewport.panX * zoom, command.width),
          y: modulo(viewport.panY * zoom, command.height)
        };
      }
      return command;
    });
    return { ...host.backgroundPaint, commands };
  }

  // Manual pan asks for a transient paint on every pointermove. Keep only the latest viewport
  // per animation frame so multiple moves coalesce into one paint, and cancel or settle the
  // pending callback when an immediate paint, travel frame or teardown takes ownership.
  let scheduledFrame = null;
  let scheduledCancel = null;
  let scheduledViewport = null;
  let scheduledOptions = null;
  let scheduledToken = 0;

  function cancelScheduledPaint() {
    scheduledToken += 1;
    if (scheduledFrame !== null) {
      const frame = scheduledFrame;
      scheduledFrame = null;
      try { scheduledCancel?.(frame); } catch { /* best effort cancellation */ }
    }
    scheduledCancel = null;
    scheduledViewport = null;
    scheduledOptions = null;
  }

  function paint(knownViewport = null, options = {}) {
    cancelScheduledPaint();
    return paintNow(knownViewport, options);
  }

  /** Coalesce manual-pan background work to the latest view, at most once per animation frame. */
  function schedulePaint(knownViewport = null, options = {}) {
    scheduledViewport = knownViewport;
    scheduledOptions = options ?? {};
    if (scheduledFrame !== null) return true;
    const view = host.root?.ownerDocument?.defaultView;
    const request = view?.requestAnimationFrame?.bind(view)
      ?? globalThis.requestAnimationFrame?.bind(globalThis);
    if (typeof request !== "function") {
      const viewport = scheduledViewport;
      const pendingOptions = scheduledOptions;
      scheduledViewport = null;
      scheduledOptions = null;
      paintNow(viewport, pendingOptions);
      return false;
    }
    const cancel = view?.cancelAnimationFrame?.bind(view)
      ?? globalThis.cancelAnimationFrame?.bind(globalThis);
    const token = ++scheduledToken;
    scheduledCancel = typeof cancel === "function" ? cancel : null;
    scheduledFrame = request(() => {
      if (token !== scheduledToken) return;
      scheduledFrame = null;
      scheduledCancel = null;
      const viewport = scheduledViewport;
      const pendingOptions = scheduledOptions;
      scheduledViewport = null;
      scheduledOptions = null;
      controller.paint(viewport, pendingOptions);
    });
    return true;
  }

  /** Finish a manual pan with one immediate full-resolution paint of the settled view. */
  function settle(knownViewport = null) {
    cancelScheduledPaint();
    return controller.paint(knownViewport, {});
  }

  function dispose() {
    cancelScheduledPaint();
    host.backgroundPainter?.dispose?.();
    host.backgroundPainter = null;
    host.backgroundPaint = null;
    host.backgroundPaintKey = null;
    host.backgroundPaintFor = null;
    disposeDeskSurface();
  }

  const controller = {
    setAppearance, backgroundViewport, paint, schedulePaint, settle, panPaint, dispose,
    cancelScheduledPaint
  };
  return controller;
}
