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

/**
 * Pure fit target shared by synchronous fitBounds() and animated navigation. `rect` is the
 * measured local CSS viewport box; `minLimit`/`maxLimit` carry the DPR-derived native bounds.
 * Returns null when the rectangle or bounds cannot be fitted, leaving all behavior to callers.
 */
export function computeFitBoundsTarget(bounds, rect, {
  padding = FIT_PADDING, maxZoom = FIT_MAX_ZOOM, margin = 0, minZoom = null,
  minLimit = MIN_ZOOM, maxLimit = MAX_ZOOM
} = {}) {
  if (!(Number(rect?.width) > 0) || !(Number(rect?.height) > 0)) return null;
  const width = Number(rect.width);
  const height = Number(rect.height);
  const x = Number(bounds?.x);
  const y = Number(bounds?.y);
  const boundWidth = Number(bounds?.w ?? bounds?.width);
  const boundHeight = Number(bounds?.h ?? bounds?.height);
  if (!Number.isFinite(x) || !Number.isFinite(y)
      || !(boundWidth > 0) || !(boundHeight > 0)) return null;
  const pad = Number.isFinite(Number(padding)) ? Math.max(0, Number(padding)) : FIT_PADDING;
  const lower = Number.isFinite(Number(minLimit)) ? Number(minLimit) : MIN_ZOOM;
  const upper = Number.isFinite(Number(maxLimit)) ? Number(maxLimit) : MAX_ZOOM;
  const max = Number.isFinite(Number(maxZoom))
    ? clamp(Number(maxZoom), lower, upper)
    : Math.min(FIT_MAX_ZOOM, upper);
  const min = minZoom === null || minZoom === undefined
    ? lower
    : (Number.isFinite(Number(minZoom)) ? Math.max(0, Number(minZoom)) : lower);
  const screenMargin = Number.isFinite(Number(margin)) ? Math.max(0, Number(margin)) : 0;
  const marginX = Math.min(screenMargin, Math.max(0, (width - 1) / 2));
  const marginY = Math.min(screenMargin, Math.max(0, (height - 1) / 2));
  const usableWidth = Math.max(Number.EPSILON, width - marginX * 2);
  const usableHeight = Math.max(Number.EPSILON, height - marginY * 2);
  const x0 = x - pad;
  const y0 = y - pad;
  const framedWidth = boundWidth + pad * 2;
  const framedHeight = boundHeight + pad * 2;
  const raw = Math.min(usableWidth / framedWidth, usableHeight / framedHeight);
  const k = Math.min(max, Math.max(Math.min(min, max), raw));
  return {
    x: (width - framedWidth * k) / 2 - x0 * k,
    y: (height - framedHeight * k) / 2 - y0 * k,
    k
  };
}

export function createViewportController(host) {
  const nativeMax=()=>nativeZoomLimit(host.root.ownerDocument?.defaultView?.devicePixelRatio??1);
  const nativeMin=()=>Math.min(MIN_ZOOM,nativeMax());
  let displayLimit=nativeMax();
  host.view.k=clamp(host.view.k,nativeMin(),displayLimit);
  const finiteNumber = (value, fallback = 0) => {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  };
  const copyBounds = (rect, { width, height, scaleX = 1, scaleY = 1 } = {}) => {
    // DOMRect exposes left/top/right/bottom as prototype getters; object spread drops them.
    const rawWidth = finiteNumber(rect?.width);
    const rawHeight = finiteNumber(rect?.height);
    const left = finiteNumber(rect?.left);
    const top = finiteNumber(rect?.top);
    const nextWidth = width === undefined ? rawWidth : width;
    const nextHeight = height === undefined ? rawHeight : height;
    return {
      left, top,
      right: Number.isFinite(Number(rect?.right)) ? Number(rect.right) : left + rawWidth,
      bottom: Number.isFinite(Number(rect?.bottom)) ? Number(rect.bottom) : top + rawHeight,
      width: nextWidth,
      height: nextHeight,
      x: Number.isFinite(Number(rect?.x)) ? Number(rect.x) : left,
      y: Number.isFinite(Number(rect?.y)) ? Number(rect.y) : top,
      scaleX, scaleY
    };
  };
  const localBounds = rect => {
    // View state lives in the canvas's local CSS pixels. A CSS-scaled/Zoomed Foundry
    // application reports a larger screen rect; convert dimensions back to local pixels so
    // fitting includes the full frame/margin instead of overflowing the viewport.
    const root = host.root;
    const surface = host.canvasViewport;
    const surfaceWidth = surface && surface !== root ? Number(surface.clientWidth) : 0;
    const surfaceHeight = surface && surface !== root ? Number(surface.clientHeight) : 0;
    const rootWidth = Number(root.clientWidth);
    const rootHeight = Number(root.clientHeight);
    const localWidth = surfaceWidth > 0 ? surfaceWidth : rootWidth > 0 ? rootWidth : 0;
    const localHeight = surfaceHeight > 0 ? surfaceHeight : rootHeight > 0 ? rootHeight : 0;
    const rawWidth = finiteNumber(rect?.width);
    const rawHeight = finiteNumber(rect?.height);
    const width = localWidth > 0 ? localWidth : rawWidth;
    const height = localHeight > 0 ? localHeight : rawHeight;
    return copyBounds(rect, {
      width, height,
      scaleX: rawWidth > 0 && width > 0 ? rawWidth / width : 1,
      scaleY: rawHeight > 0 && height > 0 ? rawHeight / height : 1
    });
  };
  const normalizedBounds = rect => {
    if (rect && Number.isFinite(Number(rect.scaleX)) && Number.isFinite(Number(rect.scaleY))) {
      return rect;
    }
    // Plain local rects already carry their own left/top props (and no CSS scale metadata).
    // DOMRect-like objects expose getters on the prototype, so derive local/scale from the host.
    if (rect && (Object.hasOwn(rect, "left") || Object.hasOwn(rect, "top"))) {
      return copyBounds(rect);
    }
    return localBounds(rect);
  };
  const edgePanBounds = rect => {
    const scaleX = rect.scaleX || 1;
    const scaleY = rect.scaleY || 1;
    const width = Math.max(0, rect.right - rect.left) || rect.width * scaleX;
    const height = Math.max(0, rect.bottom - rect.top) || rect.height * scaleY;
    return { left: rect.left, top: rect.top, right: rect.left + width, bottom: rect.top + height, width, height };
  };
  const viewportRect = () => {
    const area = host.canvasViewport?.getBoundingClientRect();
    let raw = null;
    if (area?.width > 0 && area?.height > 0) raw = area;
    else {
      const rect = host.root.getBoundingClientRect?.();
      if (rect?.width > 0 && rect?.height > 0) raw = rect;
    }
    if (raw) return localBounds(raw);
    // Some embedded/test hosts only expose the CSS box through clientWidth/clientHeight.
    const width = Number(host.root.clientWidth), height = Number(host.root.clientHeight);
    if (width > 0 && height > 0) {
      return { left: 0, top: 0, width, height, right: width, bottom: height, x: 0, y: 0, scaleX: 1, scaleY: 1 };
    }
    const rect = host.root.getBoundingClientRect?.();
    const fallback = rect ?? area ?? { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
    return copyBounds(fallback);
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
    const insideCanvas = event => {
      const root = host.root;
      const target = event?.target;
      return !!root && !!target && (target === root || root.contains?.(target) === true);
    };
    const onResize = () => {
      invalidate();
      host.cancelCameraTravel?.({ commit: true, reason: "resize" });
    };
    const onPointerDown = event => {
      invalidate();
      if (insideCanvas(event)) host.cancelCameraTravel?.({ commit: true, reason: "pointer" });
    };
    const onPointerMove = event => {
      if (!event.buttons) return;
      invalidate();
      if (insideCanvas(event)) host.cancelCameraTravel?.({ commit: true, reason: "pointer" });
    };
    const onPointerUp = () => invalidate();
    add(view, "resize", onResize);
    add(host.root, "resize", onResize);
    add(view, "scroll", invalidate, true);
    add(doc, "scroll", invalidate, true);
    add(host.root, "scroll", invalidate, true);
    add(view, "pointerdown", onPointerDown, true);
    add(view, "pointermove", onPointerMove, true);
    add(view, "pointerup", onPointerUp, true);
  }
  function dispose() {
    host.cancelCameraTravel?.({ commit: false, reason: "dispose" });
    invalidate();
    for (const [target, type, listener, options] of invalidationListeners.splice(0)) {
      target.removeEventListener(type, listener, options);
    }
  }
  bindInvalidation();
  function applyZoomTiers(k) {
    const pixelZoom = k / nativeMax();
    host.root.classList.toggle("jn-far-zoom", pixelZoom < FAR_ZOOM);
    host.root.classList.toggle("jn-compact-zoom", pixelZoom < COMPACT_ZOOM);
    host.root.classList.toggle("jn-marker-zoom", pixelZoom < MARKER_ZOOM);
  }
  function writeRootCameraCss({ skipPattern = false } = {}) {
    // Cork tile size is world-anchored: the base size is set once, CSS scales it by zoom, and
    // the tile origin follows pan. That keeps the texture locked to the board instead of
    // drifting or shimmering behind the cards.
    const cork = host.patternSize || 320;
    // Keep unchanged inherited variables untouched on pan frames; only zoom or pan deltas
    // need a root style write.
    const corkValue = `${cork}px`;
    const zoomValue = String(host.view.k);
    const patternValue = `${host.view.x}px ${host.view.y}px`;
    const rootStyle = host.root.style;
    const styleValue = name => typeof rootStyle.getPropertyValue === "function"
      ? rootStyle.getPropertyValue(name) : null;
    if (styleValue("--jn-board-cork-size") !== corkValue) {
      rootStyle.setProperty("--jn-board-cork-size", corkValue);
    }
    if (styleValue("--jn-board-zoom") !== zoomValue) {
      rootStyle.setProperty("--jn-board-zoom", zoomValue);
    }
    if (!skipPattern && styleValue("--jn-board-pattern-pos") !== patternValue) {
      rootStyle.setProperty("--jn-board-pattern-pos", patternValue);
    }
  }
  function applyTransform(options = {}) {
    // Render adapters may supply view geometry directly. Apply camera policy at input
    // boundaries; only a display-density change revalidates an already open camera here.
    const limit=nativeMax();
    if(limit!==displayLimit) { host.view.k=clamp(host.view.k,nativeMin(),limit);displayLimit=limit; }
    const k = host.view.k;
    host.world.style.transform = `translate(${host.view.x}px, ${host.view.y}px) scale(${k})`;
    // Canonical boards paint their material in the dedicated background layer, which already
    // receives scoped live camera CSS. During manual pan avoid restyling the inherited root
    // pattern variable every move; settle it once when the pan ends. Legacy CSS boards still
    // need the root phase live because their pseudo-element has no scoped override.
    const scopedBoard = host.root.dataset?.jnAppearance === "on";
    writeRootCameraCss({ skipPattern: options?.pan === true && scopedBoard });
    applyZoomTiers(k);
    host._afterViewTransform(options);
  }
  /** Write the settled root camera variables after a manual pan without rebuilding geometry. */
  function settlePan() {
    writeRootCameraCss();
  }

  /**
   * Lean compositor-friendly camera paint for one travel frame. It never rewrites inherited
   * root CSS variables (which would restyle every note); only the dedicated names/background
   * layers receive scoped live updates through the host callback. Pin sizing, overlay layout
   * sync and full settlement stay on the final applyTransform().
   */
  function applyTravelFrame(viewportSize = null) {
    const k = host.view.k;
    host.world.style.transform = `translate3d(${host.view.x}px, ${host.view.y}px, 0) scale(${k})`;
    applyZoomTiers(k);
    host._afterCameraTravelFrame?.(viewportSize);
  }

  function centerOnContent() {
    const positions = Object.values(host.layout.cards ?? {});
    if (!positions.length) return;
    host.cancelCameraTravel?.({ commit: false, reason: "center" });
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

  /** Pure target for fitBounds without mutating the camera or notifying the host. */
  function fitBoundsTarget(bounds, options = {}) {
    return computeFitBoundsTarget(bounds, viewportRect(), {
      ...options,
      minLimit: nativeMin(),
      maxLimit: nativeMax()
    });
  }

  /**
   * Fits an arbitrary world-space rectangle into the viewport.
   *
   * This is the generic seam for "Fit sub-board" (and any future world object): pass the
   * object's world bounds and it frames that area without knowing what produced it. `padding`
   * is world-space breathing room around the rectangle; `maxZoom` defaults to 1 so fitting a
   * single small object does not magnify it to fill the screen.
   */
  function fitBounds(bounds, options = {}) {
    const {
      notify = true
    } = options ?? {};
    const target = computeFitBoundsTarget(bounds, viewportRect(), {
      ...options,
      minLimit: nativeMin(),
      maxLimit: nativeMax()
    });
    if (!target) return false;
    host.cancelCameraTravel?.({ commit: false, reason: "fit" });
    if (notify) host.viewUserInitiated = true;
    host.view.k = target.k;
    host.view.x = target.x;
    host.view.y = target.y;
    host.hasCentered = true;
    applyTransform();
    host._noteCameraIntervention?.("fit");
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
    host.cancelCameraTravel?.({ commit: false, reason: "setView" });
    host.view = { x, y, k: clamp(k, min, nativeMax()) };
    host.hasCentered = true;
    host.viewUserInitiated = true;
    applyTransform();
    host._noteCameraIntervention?.("setView");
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
    host.cancelCameraTravel?.({ commit: false, reason: "zoom" });
    // From a temporary below-floor overview, a zoom-out request must not pull the camera up
    // to the ordinary wheel floor. Keep the current zoom as the local floor there; zooming in
    // is still allowed and remains anchored under the pointer. Once at or above the ordinary
    // floor, normal clamping applies unchanged.
    const current = host.view.k;
    const floor = current > 0 && current < nativeMin() ? current : nativeMin();
    k = clamp(k, floor, nativeMax());
    const rect = zoomViewportRect();
    const px = (clientX - rect.left) / (rect.scaleX || 1);
    const py = (clientY - rect.top) / (rect.scaleY || 1);
    host.hasCentered = true;
    host.viewUserInitiated = true;
    host.view.x = px - (px - host.view.x) * k / host.view.k;
    host.view.y = py - (py - host.view.y) * k / host.view.k;
    host.view.k = k;
    applyTransform();
    host._noteCameraIntervention?.("zoom");
    host._syncFloatingToolbar();
  }

  function toWorld(clientX, clientY, rect = null) {
    const bounds = rect ? normalizedBounds(rect) : viewportRect();
    return {
      x: ((clientX - bounds.left) / (bounds.scaleX || 1) - host.view.x) / host.view.k,
      y: ((clientY - bounds.top) / (bounds.scaleY || 1) - host.view.y) / host.view.k
    };
  }

  /**
   * Current visible world rectangle. `margin` expands the result in world units, which is what
   * culling and overview code wants so objects do not pop at the exact viewport edge. The
   * sub-board implementation can use this for membership culling without reading view math.
   */
  function visibleWorldBounds({ rect = null, margin = 0 } = {}) {
    const bounds = rect ? normalizedBounds(rect) : viewportRect();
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
    const velocity = edgePanVelocity(host.lastPointer.x, host.lastPointer.y, edgePanBounds(rect));
    if (!velocity.x && !velocity.y) return;
    host.edgePanFrame = win.requestAnimationFrame(() => edgePanTick());
  }

  function edgePanTick() {
    host.edgePanFrame = null;
    // A detached canvas must never keep scrolling a camera nobody can see.
    if (!host.root.isConnected || !edgePanWanted() || !host.lastPointer) return;
    const rect = viewportRect();
    const velocity = edgePanVelocity(host.lastPointer.x, host.lastPointer.y, edgePanBounds(rect));
    if (!velocity.x && !velocity.y) return;
    // Velocity already points the way the world should slide (opposite the pointer).
    host.viewUserInitiated = true;
    host.view.x += velocity.x / (rect.scaleX || 1);
    host.view.y += velocity.y / (rect.scaleY || 1);
    applyTransform();
    host._noteCameraIntervention?.("edge-pan");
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
    measure: viewportRect, applyTransform, applyTravelFrame, settlePan, centerOnContent, cardBounds,
    fitBounds, fitBoundsTarget, fitNotes,
    setView, setTheme, toWorld, visibleWorldBounds, zoomAt, edgePanWanted, startEdgePan,
    edgePanTick, stopEdgePan, invalidate, dispose
  };
}
