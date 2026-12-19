/**
 * Canvas viewport controller.
 *
 * Owns the pan/zoom view state transitions, transform application, fit/centering, screen/world
 * conversion and edge pan. It works directly on the public JournalCanvas fields (`root`, `world`,
 * `view`, `patternSize`, `hasCentered`, `viewUserInitiated`) and calls a small, documented set of
 * internal integration methods on the host:
 *
 *   host._afterViewTransform()      paint the background and refresh zoom-compensated chrome
 *   host._syncFloatingToolbar()     keep the screen-space selection toolbar aligned
 *   host._syncZoomComp()             update pin sizing for the new zoom
 *   host._updatePinInteraction(ev)  redraw an active pin/thread drag after edge pan
 *   host._cardBox(id)               current world box for fitNotes()
 *
 * The host keeps the view object itself so callers and tests can assign `canvas.view` directly;
 * every method reads it at call time instead of caching a second copy.
 */
import { edgePanVelocity } from "../../edge-pan.mjs";

/**
 * Shared viewport limits.
 *
 * `MIN_ZOOM` is deliberately lower than the old 0.3 floor so a campaign-sized board can be
 * framed in one view. All camera paths cap at native scale: one world/image pixel per physical display pixel. Persisted
 * views above native scale are clamped on restore as well.
 *
 * The zoom tiers are screen-space thresholds used to simplify note rendering as the board gets
 * smaller. They are pure classes on the canvas root; the note markup and stored data never
 * change. Sub-board fit can call `fitBounds` with its own rectangle without changing these
 * limits.
 */
export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 1;
export const WHEEL_MAX_ZOOM = MAX_ZOOM;
export const FIT_MAX_ZOOM = 1;
/** CSS zoom compensates for OS/browser pixel density, including fractional scaling. */
export function nativeZoomLimit(pixelRatio=1) {
  const ratio=Number(pixelRatio);
  return MAX_ZOOM/(Number.isFinite(ratio)&&ratio>0?ratio:1);
}
export const FIT_PADDING = 60;
export const FAR_ZOOM = 0.48;
export const COMPACT_ZOOM = 0.25;
export const MARKER_ZOOM = 0.1;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function createViewportController(host) {
  const nativeMax=()=>nativeZoomLimit(host.root.ownerDocument?.defaultView?.devicePixelRatio??1);
  const nativeMin=()=>Math.min(MIN_ZOOM,nativeMax());
  let displayLimit=nativeMax();
  host.view.k=clamp(host.view.k,nativeMin(),displayLimit);
  const viewportRect = () => {
    const area = host.canvasViewport?.getBoundingClientRect();
    if (area?.width > 0 && area?.height > 0) return area;
    const rect = host.root.getBoundingClientRect?.();
    if (rect?.width > 0 && rect?.height > 0) return rect;
    // Some embedded/test hosts only expose the CSS box through clientWidth/clientHeight.
    const width = Number(host.root.clientWidth), height = Number(host.root.clientHeight);
    if (width > 0 && height > 0) return { left: 0, top: 0, width, height, right: width, bottom: height };
    return rect ?? area ?? { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  };

  // Wheel/trackpad zoom bursts repeatedly need the same root rectangle. Reading it after each
  // transform forces a synchronous style/layout flush of every mounted card. Cache it for at
  // most the current animation frame, invalidating on resize, captured scroll, pointer gestures
  // and same-frame host style/class movement. No scroll geometry is read synchronously.
  let zoomRectCache = null;
  let zoomRectSignature = null;
  let zoomRectFrame = null;
  let zoomRectCancelFrame = null;
  let zoomRectExpiryToken = 0;
  const invalidationListeners = [];
  function clearZoomRect() {
    zoomRectCache = null;
    zoomRectSignature = null;
  }
  function cancelZoomExpiry() {
    zoomRectExpiryToken += 1;
    if (zoomRectFrame === null) return;
    const frame = zoomRectFrame;
    const cancel = zoomRectCancelFrame;
    zoomRectFrame = null;
    zoomRectCancelFrame = null;
    try { cancel?.(frame); } catch { /* best effort cancellation */ }
  }
  function invalidate() {
    cancelZoomExpiry();
    clearZoomRect();
  }
  function scheduleZoomExpiry() {
    cancelZoomExpiry();
    const view = host.root?.ownerDocument?.defaultView;
    const request = view?.requestAnimationFrame?.bind(view)
      ?? globalThis.requestAnimationFrame?.bind(globalThis);
    if (typeof request !== "function") {
      clearZoomRect();
      return;
    }
    const cancel = view?.cancelAnimationFrame?.bind(view)
      ?? globalThis.cancelAnimationFrame?.bind(globalThis);
    const token = zoomRectExpiryToken;
    zoomRectCancelFrame = typeof cancel === "function" ? cancel : null;
    zoomRectFrame = request(() => {
      if (zoomRectExpiryToken !== token) return;
      zoomRectFrame = null;
      zoomRectCancelFrame = null;
      clearZoomRect();
    });
  }
  function positionStyle(el) {
    const style = el?.style;
    if (!style) return "";
    return [
      style.left, style.top, style.right, style.bottom, style.inset,
      style.width, style.height, style.minWidth, style.minHeight, style.maxWidth, style.maxHeight,
      style.transform, style.translate, style.scale, style.zoom, style.position, style.display
    ].map(value => value ?? "").join("|");
  }
  function ancestorSignature() {
    const parts = [];
    let element = host.root;
    let depth = 0;
    while (element && depth < 8) {
      parts.push(positionStyle(element));
      if (depth > 0) parts.push(typeof element.className === "string" ? element.className : "");
      element = element.parentElement;
      depth += 1;
    }
    return parts.join("~");
  }
  function viewportSignature() {
    const surface = host.canvasViewport;
    return {
      rootGet: host.root?.getBoundingClientRect ?? null,
      surfaceGet: surface?.getBoundingClientRect ?? null,
      surfaceStyle: surface && surface !== host.root ? positionStyle(surface) : "",
      surfaceClass: surface && surface !== host.root && typeof surface.className === "string"
        ? surface.className : "",
      ancestors: ancestorSignature()
    };
  }
  function sameViewportSignature(left, right) {
    if (!left || !right) return false;
    for (const key of Object.keys(left)) {
      if (left[key] !== right[key]) return false;
    }
    return true;
  }
  function zoomViewportRect() {
    const signature = viewportSignature();
    if (zoomRectCache && sameViewportSignature(signature, zoomRectSignature)) return zoomRectCache;
    const rect = viewportRect();
    zoomRectSignature = signature;
    zoomRectCache = rect;
    scheduleZoomExpiry();
    return rect;
  }
  function bindInvalidation() {
    const doc = host.root?.ownerDocument;
    const view = doc?.defaultView;
    if (!view?.addEventListener) return;
    const add = (target, type, listener, options) => {
      if (!target?.addEventListener) return;
      target.addEventListener(type, listener, options);
      invalidationListeners.push([target, type, listener, options]);
    };
    const onPointerMove = event => { if (event.buttons) invalidate(); };
    add(view, "resize", invalidate);
    add(host.root, "resize", invalidate);
    add(view, "scroll", invalidate, true);
    add(doc, "scroll", invalidate, true);
    add(host.root, "scroll", invalidate, true);
    add(view, "pointerdown", invalidate, true);
    add(view, "pointermove", onPointerMove, true);
    add(view, "pointerup", invalidate, true);
  }
  function dispose() {
    invalidate();
    for (const [target, type, listener, options] of invalidationListeners.splice(0)) {
      target.removeEventListener(type, listener, options);
    }
  }
  bindInvalidation();
  function applyTransform() {
    // Render adapters may supply view geometry directly. Apply camera policy at input
    // boundaries; only a display-density change revalidates an already open camera here.
    const limit=nativeMax();
    if(limit!==displayLimit) { host.view.k=clamp(host.view.k,nativeMin(),limit);displayLimit=limit; }
    const k = host.view.k;
    host.world.style.transform = `translate(${host.view.x}px, ${host.view.y}px) scale(${k})`;
    // Cork tile size is world-anchored: the base size is set once, CSS scales it by zoom, and
    // the tile origin follows pan. That keeps the texture locked to the board instead of
    // drifting or shimmering behind the cards.
    const cork = host.patternSize || 320;
    host.root.style.setProperty("--jn-board-cork-size", `${cork}px`);
    host.root.style.setProperty("--jn-board-zoom", String(k));
    host.root.style.setProperty("--jn-board-pattern-pos", `${host.view.x}px ${host.view.y}px`);
    const pixelZoom=k/nativeMax();
    host.root.classList.toggle("jn-far-zoom", pixelZoom < FAR_ZOOM);
    host.root.classList.toggle("jn-compact-zoom", pixelZoom < COMPACT_ZOOM);
    host.root.classList.toggle("jn-marker-zoom", pixelZoom < MARKER_ZOOM);
    host._afterViewTransform();
  }

  function centerOnContent() {
    const positions = Object.values(host.layout.cards ?? {});
    if (!positions.length) return;
    const xs = positions.map(p => p.x), ys = positions.map(p => p.y);
    const x0 = Math.min(...xs), y0 = Math.min(...ys);
    const x1 = Math.max(...xs) + 220, y1 = Math.max(...ys) + 150;
    const rect = viewportRect();
    const k = Math.max(nativeMin(), Math.min(FIT_MAX_ZOOM,nativeMax(),
      rect.width / (x1 - x0 + 100), rect.height / (y1 - y0 + 100)));
    host.view.k = k || 1;
    host.view.x = (rect.width - (x1 - x0) * host.view.k) / 2 - x0 * host.view.k;
    host.view.y = (rect.height - (y1 - y0) * host.view.k) / 2 - y0 * host.view.k;
  }

  /**
   * World-space AABB for one card, or for every live card when `ids` is omitted. Rotated cards
   * use their rotated bounds so their corners stay inside the fitted area.
   */
  function cardBounds(ids = null) {
    const wanted = Array.isArray(ids) && ids.length ? ids : [...host.cardEls.keys()];
    const boxes = [];
    for (const id of wanted) {
      if (!host.cardEls.has(id)) continue;
      const box = host._cardBox(id);
      const w = Number.isFinite(box.w) && box.w > 0 ? box.w : 190;
      const h = Number.isFinite(box.h) && box.h > 0 ? box.h : 70;
      const rotation = Number.isFinite(box.rotation) ? box.rotation : 0;
      const rad = rotation * Math.PI / 180;
      const cos = Math.abs(Math.cos(rad));
      const sin = Math.abs(Math.sin(rad));
      const rw = w * cos + h * sin;
      const rh = w * sin + h * cos;
      const cx = box.x + w / 2;
      const cy = box.y + h / 2;
      boxes.push({ x: cx - rw / 2, y: cy - rh / 2, w: rw, h: rh });
    }
    if (!boxes.length) return null;
    const x0 = Math.min(...boxes.map(box => box.x));
    const y0 = Math.min(...boxes.map(box => box.y));
    const x1 = Math.max(...boxes.map(box => box.x + box.w));
    const y1 = Math.max(...boxes.map(box => box.y + box.h));
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /**
   * Fits an arbitrary world-space rectangle into the viewport.
   *
   * This is the generic seam for "Fit sub-board" (and any future world object): pass the
   * object's world bounds and it frames that area without knowing what produced it. `padding`
   * is world-space breathing room around the rectangle; `maxZoom` defaults to 1 so fitting a
   * single small object does not magnify it to fill the screen.
   */
  function fitBounds(bounds, {
    padding = FIT_PADDING, maxZoom = FIT_MAX_ZOOM, margin = 0, minZoom = null, notify = true
  } = {}) {
    const rect = viewportRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return false;
    const x = Number(bounds?.x);
    const y = Number(bounds?.y);
    const width = Number(bounds?.w ?? bounds?.width);
    const height = Number(bounds?.h ?? bounds?.height);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !(width > 0) || !(height > 0)) return false;
    const pad = Number.isFinite(Number(padding)) ? Math.max(0, Number(padding)) : FIT_PADDING;
    const max = Number.isFinite(Number(maxZoom))
      ? clamp(Number(maxZoom), nativeMin(), nativeMax())
      : Math.min(FIT_MAX_ZOOM,nativeMax());
    const min = minZoom === null || minZoom === undefined
      ? nativeMin()
      : (Number.isFinite(Number(minZoom)) ? Math.max(0, Number(minZoom)) : nativeMin());
    const screenMargin = Number.isFinite(Number(margin)) ? Math.max(0, Number(margin)) : 0;
    const marginX = Math.min(screenMargin, Math.max(0, (rect.width - 1) / 2));
    const marginY = Math.min(screenMargin, Math.max(0, (rect.height - 1) / 2));
    const usableWidth = Math.max(Number.EPSILON, rect.width - marginX * 2);
    const usableHeight = Math.max(Number.EPSILON, rect.height - marginY * 2);
    const x0 = x - pad;
    const y0 = y - pad;
    const framedWidth = width + pad * 2;
    const framedHeight = height + pad * 2;
    const raw = Math.min(usableWidth / framedWidth, usableHeight / framedHeight);
    if (notify) host.viewUserInitiated = true;
    host.view.k = Math.min(max, Math.max(Math.min(min, max), raw));
    host.view.x = (rect.width - framedWidth * host.view.k) / 2 - x0 * host.view.k;
    host.view.y = (rect.height - framedHeight * host.view.k) / 2 - y0 * host.view.k;
    host.hasCentered = true;
    applyTransform();
    host._syncFloatingToolbar();
    return true;
  }

  /**
   * Fits card bounds into the viewport (the "Fit all notes"/"Fit selection" toolbar action).
   *
   * Cards only: links, labels, stamps and thread pins deliberately do not widen the bounds, so a
   * long link cannot zoom the board out past the notes it connects. `ids` narrows the fit to a
   * selection; an empty/omitted value means every live card in `cardEls`.
   */
  function fitNotes(ids = null) {
    const bounds = cardBounds(ids);
    return bounds ? fitBounds(bounds, { padding: FIT_PADDING, maxZoom: FIT_MAX_ZOOM }) : false;
  }

  function setView(view = {}, options = {}) {
    const x = Number(view.x), y = Number(view.y), k = Number(view.k ?? view.zoom);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(k) || k <= 0) {
      return { ...host.view };
    }
    // Ordinary callers keep the standard wheel floor. The validated desk-overview restore may
    // explicitly pass a lower floor derived from the current fit-desk bounds and margin.
    const requestedMin = options?.minZoom === undefined || options?.minZoom === null
      ? nativeMin()
      : Math.max(0, Number(options.minZoom));
    const min = Number.isFinite(requestedMin)
      ? Math.min(requestedMin, nativeMax())
      : nativeMin();
    host.view = { x, y, k: clamp(k, min, nativeMax()) };
    host.hasCentered = true;
    host.viewUserInitiated = true;
    applyTransform();
    return { ...host.view };
  }

  /**
   * Board knobs the canvas itself owns: the pattern pans and zooms with the world, so its
   * size/position cannot live purely in CSS. Everything else is on the app root.
   */
  function setTheme(theme) {
    // Cork size belongs to the material token, not the retired legacy board-pattern size.
    const materialSize = Number(theme?.materials?.board?.size);
    const boardSize = Number(theme?.board?.patternSize);
    host.patternSize = Number.isFinite(materialSize) && materialSize > 0
      ? materialSize
      : (Number.isFinite(boardSize) && boardSize > 0 ? boardSize : 320);
    // The visual canvas has no legacy dot/grid option. Keep the dataset limited to the two
    // supported values: "stylized" for the cork material or "none" when a theme explicitly
    // disables board patterning.
    host.root.dataset.boardPattern = theme?.board?.pattern === "none" ? "none" : "stylized";
    applyTransform();
  }

  function zoomAt(clientX, clientY, k) {
    // From a temporary below-floor overview, a zoom-out request must not pull the camera up
    // to the ordinary wheel floor. Keep the current zoom as the local floor there; zooming in
    // is still allowed and remains anchored under the pointer. Once at or above the ordinary
    // floor, normal clamping applies unchanged.
    const current = host.view.k;
    const floor = current > 0 && current < nativeMin() ? current : nativeMin();
    k = clamp(k, floor, nativeMax());
    const rect = zoomViewportRect();
    const px = clientX - rect.left, py = clientY - rect.top;
    host.hasCentered = true;
    host.viewUserInitiated = true;
    host.view.x = px - (px - host.view.x) * k / host.view.k;
    host.view.y = py - (py - host.view.y) * k / host.view.k;
    host.view.k = k;
    applyTransform();
    host._syncFloatingToolbar();
  }

  function toWorld(clientX, clientY, rect = null) {
    const bounds = rect ?? viewportRect();
    return {
      x: (clientX - bounds.left - host.view.x) / host.view.k,
      y: (clientY - bounds.top - host.view.y) / host.view.k
    };
  }

  /**
   * Current visible world rectangle. `margin` expands the result in world units, which is what
   * culling and overview code wants so objects do not pop at the exact viewport edge. The
   * sub-board implementation can use this for membership culling without reading view math.
   */
  function visibleWorldBounds({ rect = null, margin = 0 } = {}) {
    const bounds = rect ?? viewportRect();
    const k = host.view.k || 1;
    const pad = Number.isFinite(Number(margin)) ? Math.max(0, Number(margin)) : 0;
    return {
      x: -host.view.x / k - pad,
      y: -host.view.y / k - pad,
      w: bounds.width / k + pad * 2,
      h: bounds.height / k + pad * 2
    };
  }

  // --- Edge pan -------------------------------------------------------------------------------

  /** True while a pin drag (new thread or moving a pin) may auto-scroll the camera. */
  function edgePanWanted() {
    return !!host.pinInteraction
      && (host.pinInteraction.mode === "thread" || host.pinInteraction.mode === "move"
        || host.pinInteraction.mode === "move-owner");
  }

  function startEdgePan() {
    if (host.edgePanFrame !== null && host.edgePanFrame !== undefined) return;
    const win = host.root.ownerDocument.defaultView;
    if (!win?.requestAnimationFrame || !edgePanWanted() || !host.lastPointer) return;
    const rect = viewportRect();
    const velocity = edgePanVelocity(host.lastPointer.x, host.lastPointer.y, rect);
    if (!velocity.x && !velocity.y) return;
    host.edgePanFrame = win.requestAnimationFrame(() => edgePanTick());
  }

  function edgePanTick() {
    host.edgePanFrame = null;
    // A detached canvas must never keep scrolling a camera nobody can see.
    if (!host.root.isConnected || !edgePanWanted() || !host.lastPointer) return;
    const rect = viewportRect();
    const velocity = edgePanVelocity(host.lastPointer.x, host.lastPointer.y, rect);
    if (!velocity.x && !velocity.y) return;
    // Velocity already points the way the world should slide (opposite the pointer).
    host.viewUserInitiated = true;
    host.view.x += velocity.x;
    host.view.y += velocity.y;
    applyTransform();
    // The pointer has not moved but the world under it has: redraw the drag from the same
    // screen point so the thread (or pin) follows the camera.
    host._updatePinInteraction({ clientX: host.lastPointer.x, clientY: host.lastPointer.y });
    startEdgePan();
  }

  function stopEdgePan() {
    if (host.edgePanFrame === null || host.edgePanFrame === undefined) return;
    host.root.ownerDocument.defaultView.cancelAnimationFrame(host.edgePanFrame);
    host.edgePanFrame = null;
  }

  return {
    measure: viewportRect, applyTransform, centerOnContent, cardBounds, fitBounds, fitNotes,
    setView, setTheme, toWorld, visibleWorldBounds, zoomAt, edgePanWanted, startEdgePan,
    edgePanTick, stopEdgePan, invalidate, dispose
  };
}
