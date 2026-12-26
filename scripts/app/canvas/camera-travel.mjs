/**
 * Elapsed-time camera travel for explicit board/desk navigation.
 *
 * The interpolation follows the Round 17 reference camera: interpolate the world point under
 * the viewport centre and the scale, ease with cubic-bezier(.15, 0, .1, 1), derive a 320–600 ms
 * duration from screen distance and zoom span, and apply the small lateral dip on long sideways
 * trips. Travel only mutates the local camera view. It never edits layout, notes, selection,
 * undo history or host settings.
 */
export const CAMERA_TRAVEL_MIN_MS = 320;
export const CAMERA_TRAVEL_MAX_MS = 600;

function cubicBezier(x1, y1, x2, y2) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sampleX = t => ((ax * t + bx) * t + cx) * t;
  const sampleY = t => ((ay * t + by) * t + cy) * t;
  const sampleDX = t => (3 * ax * t + 2 * bx) * t + cx;
  return x => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 6; i++) {
      const d = sampleDX(t);
      if (Math.abs(d) < 1e-5) break;
      t -= (sampleX(t) - x) / d;
    }
    t = Math.min(1, Math.max(0, t));
    if (Math.abs(sampleX(t) - x) > 1e-4) {
      let lo = 0, hi = 1;
      for (let i = 0; i < 16; i++) {
        const mid = (lo + hi) / 2;
        if (sampleX(mid) < x) lo = mid; else hi = mid;
      }
      t = (lo + hi) / 2;
    }
    return sampleY(t);
  };
}

export const easeCamera = cubicBezier(.15, 0, .1, 1);

export function viewToCameraPose(view, size) {
  const k = Number(view?.k);
  const width = Number(size?.width);
  const height = Number(size?.height);
  if (!(k > 0) || !(width > 0) || !(height > 0)) return null;
  const x = Number(view?.x);
  const y = Number(view?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(k)) return null;
  return {
    cx: (width / 2 - x) / k,
    cy: (height / 2 - y) / k,
    scale: k
  };
}

export function cameraPoseToView(pose, size) {
  const scale = Number(pose?.scale);
  const width = Number(size?.width);
  const height = Number(size?.height);
  if (!(scale > 0) || !(width > 0) || !(height > 0)) return null;
  return {
    x: width / 2 - Number(pose.cx) * scale,
    y: height / 2 - Number(pose.cy) * scale,
    k: scale
  };
}

/** Pure plan matching the reference animateCamera/easeCamera calculation. */
export function planCameraTravel(from, to, viewportWidth, options = {}) {
  if (!from || !to || !(from.scale > 0) || !(to.scale > 0)) return null;
  const minScale = Math.min(from.scale, to.scale);
  const dx = to.cx - from.cx;
  const dy = to.cy - from.cy;
  const lateralPx = Math.abs(dx) * minScale;
  const panPx = Math.hypot(dx * minScale, dy * minScale);
  const zoomSpan = Math.abs(Math.log(to.scale / from.scale));
  const requested = Number(options.duration);
  const duration = Number.isFinite(requested) && requested > 0
    ? requested
    : Math.round(Math.max(
      CAMERA_TRAVEL_MIN_MS,
      Math.min(CAMERA_TRAVEL_MAX_MS, 330 + panPx * 0.16 + zoomSpan * 70)
    ));
  const width = Number(viewportWidth);
  const lateral = Number.isFinite(width) && width > 0 ? lateralPx / width : 0;
  const dip = lateral > 0.36 ? Math.min(0.10, (lateral - 0.36) * 0.22) : 0;
  return { from, to, duration, dip, lateralPx, panPx, zoomSpan };
}

export function cameraPoseAt(plan, elapsed) {
  if (!plan) return null;
  const t = Math.min(1, Number(elapsed) / plan.duration);
  if (t >= 1) return { ...plan.to };
  const e = easeCamera(t);
  let scale = plan.from.scale + (plan.to.scale - plan.from.scale) * e;
  if (plan.dip > 0) scale *= 1 - plan.dip * Math.sin(Math.PI * e);
  return {
    cx: plan.from.cx + (plan.to.cx - plan.from.cx) * e,
    cy: plan.from.cy + (plan.to.cy - plan.from.cy) * e,
    scale
  };
}

function motionQuery(host) {
  try {
    const view = host.root?.ownerDocument?.defaultView;
    const matchMedia = view?.matchMedia ?? globalThis.matchMedia;
    if (typeof matchMedia !== "function") return null;
    return matchMedia.call(view ?? globalThis, "(prefers-reduced-motion: reduce)") ?? null;
  } catch {
    return null;
  }
}

function viewportSize(host) {
  let rect = null;
  try { rect = host.viewport?.measure?.() ?? host.root?.getBoundingClientRect?.(); }
  catch { rect = null; }
  const width = Number(rect?.width);
  const height = Number(rect?.height);
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  return { width, height };
}

function validTarget(target) {
  return !!target
    && Number.isFinite(Number(target.x))
    && Number.isFinite(Number(target.y))
    && Number.isFinite(Number(target.k))
    && Number(target.k) > 0;
}

function copyTarget(target) {
  return { x: Number(target.x), y: Number(target.y), k: Number(target.k) };
}

/**
 * Owns the single active travel animation. Callers start with a descriptor from deskCamera,
 * cancel on takeover/cleanup, and revalidate a descriptor after document mutations.
 */
export function createCameraTravel(host) {
  let active = null;

  function clock(view) {
    try {
      const now = view?.performance?.now?.();
      if (Number.isFinite(now)) return now;
    } catch { /* fall through */ }
    try {
      const now = globalThis.performance?.now?.();
      if (Number.isFinite(now)) return now;
    } catch { /* fall through */ }
    return Date.now();
  }

  function detachMotionListener(entry) {
    const query = entry?.query;
    const listener = entry?.motionListener;
    if (!query || !listener) return;
    try {
      if (typeof query.removeEventListener === "function") {
        query.removeEventListener("change", listener);
      } else if (typeof query.removeListener === "function") {
        query.removeListener(listener);
      }
    } catch { /* best effort */ }
    entry.motionListener = null;
  }

  function cancelRaf(entry) {
    if (!entry || entry.raf === null || entry.raf === undefined) return;
    const handle = entry.raf;
    entry.raf = null;
    try { entry.cancelFrame?.(handle); } catch { /* best effort */ }
  }

  function restoreDisplayed(entry) {
    const displayed = entry?.displayedView;
    if (!displayed) return null;
    host.view.x = displayed.x;
    host.view.y = displayed.y;
    host.view.k = displayed.k;
    return displayed;
  }

  function commitDisplayed(entry, { settle = true, viewportSize = null, reason = "" } = {}) {
    if (!entry || !entry.displayed) return false;
    entry.displayed = false;
    const displayed = restoreDisplayed(entry);
    if (!displayed) return false;
    if (settle && typeof host.viewport?.applyTransform === "function") {
      // Full settlement paints pins, background, overlays and scoped vars once at the exact
      // displayed pose. applyTransform emits the single local camera-memory notification.
      const known = viewportSize
        ?? (reason === "resize" ? null : entry.size);
      host.hasCentered = true;
      host.viewUserInitiated = true;
      host.viewport.applyTransform(known ? { viewportSize: known } : undefined);
      host._syncFloatingToolbar?.();
      return true;
    }
    try {
      host.callbacks?.onViewChange?.({
        x: displayed.x,
        y: displayed.y,
        k: displayed.k
      });
    } catch { /* host callbacks are best effort */ }
    return true;
  }

  function cancel(options = {}) {
    const entry = active;
    if (!entry) return false;
    const { commit = true, settle = true, viewportSize = null, reason = "" } = options ?? {};
    active = null;
    cancelRaf(entry);
    detachMotionListener(entry);
    if (commit) commitDisplayed(entry, { settle, viewportSize, reason });
    return true;
  }

  function applyTransient(size) {
    host.viewUserInitiated = false;
    if (typeof host.viewport?.applyTravelFrame === "function") {
      host.viewport.applyTravelFrame(size);
    } else {
      host.viewport?.applyTransform?.(size ? { viewportSize: size } : undefined);
    }
  }

  function applyFinal(target, size) {
    host.view.x = target.x;
    host.view.y = target.y;
    host.view.k = target.k;
    host.hasCentered = true;
    host.viewUserInitiated = true;
    host.viewport?.applyTransform?.(size ? { viewportSize: size } : undefined);
    host._syncFloatingToolbar?.();
  }

  function finish(entry) {
    if (active !== entry) return;
    active = null;
    cancelRaf(entry);
    detachMotionListener(entry);
    applyFinal(entry.target, entry.size);
  }

  function navigate(descriptor) {
    if (!descriptor || !validTarget(descriptor.target)) return false;
    const size = viewportSize(host);
    if (!size) return false;
    // Retargeting interrupts any previous travel at its displayed pose. Skip the full
    // settlement pass here because this new flight starts immediately from that pose.
    cancel({ commit: true, settle: false, reason: "retarget" });
    // Keep visual board artwork checks free of layout reads during animation frames.
    try { host.visualBoards?.setViewportSize?.({ width: size.width, height: size.height }); }
    catch { /* optional test seam */ }
    const target = copyTarget(descriptor.target);
    const query = motionQuery(host);
    if (query?.matches) {
      applyFinal(target, size);
      return true;
    }
    const fromPose = viewToCameraPose({
      x: host.view.x, y: host.view.y, k: host.view.k
    }, size);
    const toPose = viewToCameraPose(target, size);
    if (!fromPose || !toPose) return false;
    const plan = planCameraTravel(fromPose, toPose, size.width);
    if (!plan) return false;
    host.hasCentered = true;
    const view = host.root?.ownerDocument?.defaultView;
    const request = view?.requestAnimationFrame?.bind(view)
      ?? globalThis.requestAnimationFrame?.bind(globalThis);
    if (typeof request !== "function") {
      applyFinal(target, size);
      return true;
    }
    const cancelFrame = view?.cancelAnimationFrame?.bind(view)
      ?? globalThis.cancelAnimationFrame?.bind(globalThis);
    const entry = {
      descriptor,
      target,
      size,
      from: fromPose,
      to: toPose,
      dur: plan.duration,
      dip: plan.dip,
      start: clock(view),
      raf: null,
      request,
      cancelFrame,
      query,
      motionListener: null,
      displayed: false,
      displayedView: null
    };
    const onMotionChange = event => {
      if (active === entry && event?.matches) finish(entry);
    };
    if (query) {
      try {
        if (typeof query.addEventListener === "function") {
          query.addEventListener("change", onMotionChange);
          entry.motionListener = onMotionChange;
        } else if (typeof query.addListener === "function") {
          query.addListener(onMotionChange);
          entry.motionListener = onMotionChange;
        }
      } catch { entry.motionListener = null; }
    }
    const frame = now => {
      if (active !== entry) return;
      entry.raf = null;
      if (!host.root?.isConnected) {
        cancel({ commit: false, reason: "detach" });
        return;
      }
      const stamp = typeof now === "number" && Number.isFinite(now) ? now : clock(view);
      const t = Math.min(1, (stamp - entry.start) / entry.dur);
      if (t >= 1) {
        finish(entry);
        return;
      }
      const e = easeCamera(t);
      let scale = entry.from.scale + (entry.to.scale - entry.from.scale) * e;
      if (entry.dip > 0) scale *= 1 - entry.dip * Math.sin(Math.PI * e);
      const pose = {
        cx: entry.from.cx + (entry.to.cx - entry.from.cx) * e,
        cy: entry.from.cy + (entry.to.cy - entry.from.cy) * e,
        scale
      };
      const next = cameraPoseToView(pose, entry.size);
      if (!next) {
        cancel({ commit: false, reason: "invalid" });
        return;
      }
      host.view.x = next.x;
      host.view.y = next.y;
      host.view.k = next.k;
      host.hasCentered = true;
      entry.displayed = true;
      entry.displayedView = { x: next.x, y: next.y, k: next.k };
      applyTransient(entry.size);
      if (active !== entry) return;
      entry.raf = request(frame);
    };
    active = entry;
    entry.raf = request(frame);
    return true;
  }

  function revalidate() {
    const entry = active;
    if (!entry) return false;
    if (!host.root?.isConnected) {
      cancel({ commit: false, reason: "detach" });
      return true;
    }
    const check = host.deskCamera?.navigationTargetValid;
    if (typeof check === "function") {
      let valid = false;
      try { valid = check.call(host.deskCamera, entry.descriptor) === true; }
      catch { valid = false; }
      if (!valid) {
        cancel({ commit: true, reason: "target" });
        return true;
      }
    }
    return false;
  }

  /** Root ResizeObserver path: ignore the initial same-size callback, cancel on a real change. */
  function viewportResized(measured) {
    const entry = active;
    if (!entry) return false;
    const width = Number(measured?.width);
    const height = Number(measured?.height);
    if (!(width > 0) || !(height > 0)) return false;
    if (Math.abs(width - entry.size.width) <= 0.5
        && Math.abs(height - entry.size.height) <= 0.5) return false;
    cancel({
      commit: true,
      reason: "resize",
      viewportSize: { width, height }
    });
    return true;
  }

  return {
    navigate,
    cancel,
    revalidate,
    viewportResized,
    isActive: () => !!active
  };
}
