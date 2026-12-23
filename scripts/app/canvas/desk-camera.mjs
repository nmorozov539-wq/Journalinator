/**
 * Desk camera geometry and opening framing.
 *
 * Owns the public board list, measured board/desk fitting and the one-time opening camera.
 * It reads the host's existing public state (`layout`, `cardEls`, `labelEls`, `notes`, `view`,
 * `hasCentered`, `viewport`, `callbacks`) and never writes layout data. All view changes go
 * through the existing viewport controller so transforms, zoom limits, toolbars and the host
 * `onViewChange` callback keep their established behavior.
 */
import { DEFAULT_BOARD_ID, normalizeBoards } from "../../visual-boards.mjs";
import { MAX_ZOOM, MIN_ZOOM, nativeZoomLimit } from "./viewport.mjs";
import { PIN_WORLD_SIZE } from "./pins.mjs";

/** Narrow screen-space breathing room around a fitted board or the whole desk. */
export const BOARD_FIT_MARGIN = 24;

const DEFAULT_CARD_WIDTH = 190;
const DEFAULT_CARD_HEIGHT = 70;
const DEFAULT_LABEL_SIZE = 14;

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
}

function isRect(rect) {
  return !!rect
    && Number.isFinite(rect.x) && Number.isFinite(rect.y)
    && Number.isFinite(rect.w) && Number.isFinite(rect.h)
    && rect.w >= 0 && rect.h >= 0;
}

function unionRects(rects) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const rect of rects) {
    if (!isRect(rect)) continue;
    x0 = Math.min(x0, rect.x);
    y0 = Math.min(y0, rect.y);
    x1 = Math.max(x1, rect.x + rect.w);
    y1 = Math.max(y1, rect.y + rect.h);
  }
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function sameRect(a, b) {
  return !!a && !!b && ['x', 'y', 'w', 'h'].every(key => {
    const left = Number(a[key]);
    const right = Number(b[key]);
    return Number.isFinite(left) && Number.isFinite(right)
      && Math.abs(left - right) <= 1e-6;
  });
}

function stableEntries(object) {
  return Object.entries(object ?? {}).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0);
}

export function createDeskCamera(host) {
  function boards() {
    const normalized = normalizeBoards(host.layout?.subBoards);
    return Object.entries(normalized)
      .map(([id, board]) => ({
        id,
        name: board.name,
        rect: { x: board.x, y: board.y, w: board.width, h: board.height }
      }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  function listBoards() {
    return boards().map(({ id, name }) => ({ id, name }));
  }

  /** Stable [{id, name, rect}] snapshot for the compact spatial board map. */
  function listBoardRects() {
    return boards().map(({ id, name, rect }) => ({ id, name, rect: { ...rect } }));
  }

  function boardRectById(id) {
    if (typeof id !== "string" || !id) return null;
    const board = normalizeBoards(host.layout?.subBoards)[id];
    if (!board) return null;
    return { x: board.x, y: board.y, w: board.width, h: board.height };
  }

  /** Geometry-only signature for a desk overview; unrelated text/name edits stay stable. */
  function deskGeometrySignature() {
    const geometry = {
      boards: stableEntries(host.layout?.subBoards).map(([id, board]) => [
        id, board?.x, board?.y, board?.width, board?.height
      ]),
      cards: stableEntries(host.layout?.cards).map(([id, card]) => [
        id, card?.x, card?.y, card?.rotation, card?.boardId,
        card?.sizing?.mode, card?.sizing?.width, card?.sizing?.minHeight, card?.autoSizeOrigin ?? null
      ]),
      labels: stableEntries(host.layout?.labels).map(([id, label]) => [
        id, label?.x, label?.y, label?.size, label?.text ?? "", label?.stamp ?? null,
        label?.boardId, label?.noteId, label?.hidden
      ]),
      pins: stableEntries(host.layout?.pins).map(([id, pin]) => [
        id, pin?.x, pin?.y, pin?.boardId, pin?.noteId
      ])
    };
    return JSON.stringify(geometry);
  }

  /** Rotated world-space AABB for one rendered/stored card, matching fitNotes(). */
  function cardBounds(id) {
    const data = host.layout?.cards?.[id];
    if (!data && !host.cardEls?.has?.(id)) return null;
    let box = null;
    try {
      box = host._cardBox?.(id);
    } catch {
      box = null;
    }
    const x = Number.isFinite(box?.x) ? box.x : Number.isFinite(data?.x) ? data.x : 0;
    const y = Number.isFinite(box?.y) ? box.y : Number.isFinite(data?.y) ? data.y : 0;
    const w = Number.isFinite(box?.w) && box.w > 0 ? box.w : DEFAULT_CARD_WIDTH;
    const h = Number.isFinite(box?.h) && box.h > 0 ? box.h : DEFAULT_CARD_HEIGHT;
    const rotation = Number.isFinite(Number(box?.rotation)) ? Number(box.rotation)
      : Number.isFinite(Number(data?.rotation)) ? Number(data.rotation) : 0;
    const rad = rotation * Math.PI / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const rw = w * cos + h * sin;
    const rh = w * sin + h * cos;
    const cx = x + w / 2;
    const cy = y + h / 2;
    return { x: cx - rw / 2, y: cy - rh / 2, w: rw, h: rh };
  }

  function labelBounds(id, data) {
    if (!data || data.noteId || data.hidden) return null;
    const x = finiteNumber(data.x);
    const y = finiteNumber(data.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const size = Number.isFinite(Number(data.size)) && Number(data.size) > 0
      ? Number(data.size) : DEFAULT_LABEL_SIZE;
    const el = host.labelEls?.get?.(id);
    let w = 0, h = 0;
    if (el && Number(el.offsetWidth) > 0 && Number(el.offsetHeight) > 0) {
      w = Number(el.offsetWidth);
      h = Number(el.offsetHeight);
    } else if (data.stamp) {
      w = Math.max(size, 24);
      h = Math.max(size, 24);
    } else {
      const text = typeof data.text === "string" ? data.text : "";
      w = Math.max(size, text.length * size * 0.65);
      h = size * 1.35;
    }
    return { x, y, w, h };
  }

  function freePinBounds(pin) {
    if (!pin || pin.noteId) return null;
    const x = finiteNumber(pin.x);
    const y = finiteNumber(pin.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const radius = PIN_WORLD_SIZE / 2;
    return { x: x - radius, y: y - radius, w: PIN_WORLD_SIZE, h: PIN_WORLD_SIZE };
  }

  function boardFitBounds(boardId) {
    const board = boards().find(entry => entry.id === boardId);
    if (!board) return null;
    const rects = [board.rect];
    const cardIds = new Set([
      ...Object.keys(host.layout?.cards ?? {}),
      ...(host.cardEls?.keys?.() ?? [])
    ]);
    for (const id of cardIds) {
      if (host.layout?.cards?.[id]?.boardId !== boardId) continue;
      const bounds = cardBounds(id);
      if (bounds) rects.push(bounds);
    }
    for (const [id, label] of Object.entries(host.layout?.labels ?? {})) {
      if (label?.boardId !== boardId) continue;
      const bounds = labelBounds(id, label);
      if (bounds) rects.push(bounds);
    }
    for (const pin of Object.values(host.layout?.pins ?? {})) {
      if (pin?.boardId !== boardId) continue;
      const bounds = freePinBounds(pin);
      if (bounds) rects.push(bounds);
    }
    return unionRects(rects);
  }

  function deskRegions() {
    const regions = boards().map(board => board.rect);
    const cardIds = new Set([
      ...Object.keys(host.layout?.cards ?? {}),
      ...(host.cardEls?.keys?.() ?? [])
    ]);
    for (const id of cardIds) {
      const bounds = cardBounds(id);
      if (bounds) regions.push(bounds);
    }
    for (const [id, label] of Object.entries(host.layout?.labels ?? {})) {
      const bounds = labelBounds(id, label);
      if (bounds) regions.push(bounds);
    }
    for (const pin of Object.values(host.layout?.pins ?? {})) {
      const bounds = freePinBounds(pin);
      if (bounds) regions.push(bounds);
    }
    return regions;
  }

  function fitBoard(id, { notify = true } = {}) {
    if (typeof id !== "string" || !id) return false;
    const bounds = boardFitBounds(id);
    if (!bounds) return false;
    // Like Fit Desk, framing one large board may legitimately dip below the ordinary wheel
    // floor so every frame edge and the full margin remain inside the viewport.
    return host.viewport.fitBounds(bounds, {
      padding: 0, margin: BOARD_FIT_MARGIN, minZoom: 0, notify
    });
  }

  function deskFitBounds() {
    return unionRects(deskRegions());
  }

  function fitZoomForBounds(bounds, rect, margin = BOARD_FIT_MARGIN) {
    if (!isRect(bounds) || !(bounds.w > 0) || !(bounds.h > 0)
        || !(rect?.width > 0) || !(rect?.height > 0)) return null;
    const screenMargin = Number.isFinite(Number(margin)) ? Math.max(0, Number(margin)) : 0;
    const marginX = Math.min(screenMargin, Math.max(0, (rect.width - 1) / 2));
    const marginY = Math.min(screenMargin, Math.max(0, (rect.height - 1) / 2));
    const usableWidth = Math.max(Number.EPSILON, rect.width - marginX * 2);
    const usableHeight = Math.max(Number.EPSILON, rect.height - marginY * 2);
    const raw = Math.min(usableWidth / bounds.w, usableHeight / bounds.h);
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }

  function fitDesk() {
    const bounds = deskFitBounds();
    if (!bounds) return false;
    // Fit Desk may dip below the ordinary wheel floor to frame very distant boards. The
    // viewport still caps the maximum at the per-DPR native limit.
    return host.viewport.fitBounds(bounds, {
      padding: 0, margin: BOARD_FIT_MARGIN, minZoom: 0
    });
  }

  /** Pure camera target for an explicit board navigation command. */
  function boardNavigationTarget(id) {
    if (typeof id !== "string" || !id) return null;
    const board = boardRectById(id);
    if (!board) return null;
    const bounds = boardFitBounds(id);
    if (!bounds) return null;
    const target = host.viewport.fitBoundsTarget?.(bounds, {
      padding: 0, margin: BOARD_FIT_MARGIN, minZoom: 0
    });
    if (!target) return null;
    return { kind: "board", id, target, bounds, boardRect: board };
  }

  /** Pure camera target for an explicit desk-overview navigation command. */
  function deskNavigationTarget() {
    const bounds = deskFitBounds();
    if (!bounds) return null;
    const target = host.viewport.fitBoundsTarget?.(bounds, {
      padding: 0, margin: BOARD_FIT_MARGIN, minZoom: 0
    });
    if (!target) return null;
    return { kind: "desk", target, bounds, signature: deskGeometrySignature() };
  }

  /**
   * Pure camera target for focusing one note: bring sub-100% zooms up to 100% (capped by
   * the display's native zoom), otherwise keep the current zoom; if the card does not fit
   * at that zoom, zoom out just enough to fit it while keeping it centered.
   */
  function noteNavigationTarget(noteId) {
    if (typeof noteId !== "string" || !noteId) return null;
    const bounds = cardBounds(noteId);
    if (!isRect(bounds) || !(bounds.w > 0) || !(bounds.h > 0)) return null;
    const max = nativeZoomLimit(host.root?.ownerDocument?.defaultView?.devicePixelRatio ?? 1);
    const current = Number(host.view?.k);
    const baseline = Math.min(MAX_ZOOM, max);
    const preferred = Math.min(max, Math.max(baseline,
      Number.isFinite(current) && current > 0 ? current : baseline));
    const target = host.viewport.fitBoundsTarget?.(bounds, {
      padding: 0, margin: 0, maxZoom: preferred
    });
    if (!target || !Number.isFinite(target.x) || !Number.isFinite(target.y)
        || !Number.isFinite(target.k) || !(target.k > 0)) return null;
    return { kind: "note", id: noteId, target, bounds: { ...bounds } };
  }

  /**
   * Descriptor validity after document updates: only the target frame/desk/note geometry matters.
   * Unrelated notes, other boards and renames keep an active travel alive.
   */
  function navigationTargetValid(descriptor) {
    if (!descriptor || typeof descriptor !== "object") return false;
    if (descriptor.kind === "board") {
      const current = boardRectById(descriptor.id);
      return !!current && sameRect(current, descriptor.boardRect);
    }
    if (descriptor.kind === "desk") {
      return typeof descriptor.signature === "string"
        && descriptor.signature === deskGeometrySignature();
    }
    if (descriptor.kind === "note") {
      if (typeof descriptor.id !== "string" || !descriptor.id) return false;
      if (!host.layout?.cards?.[descriptor.id] && !host.cardEls?.has?.(descriptor.id)) return false;
      const current = cardBounds(descriptor.id);
      return isRect(current) && isRect(descriptor.bounds)
        && sameRect(current, descriptor.bounds);
    }
    return false;
  }

  function measuredViewport() {
    const rect = host.viewport.measure?.() ?? host.root?.getBoundingClientRect?.();
    if (!rect) return null;
    const width = Number(rect.width);
    const height = Number(rect.height);
    const left = Number.isFinite(Number(rect.left)) ? Number(rect.left) : 0;
    const top = Number.isFinite(Number(rect.top)) ? Number(rect.top) : 0;
    if (!(width > 0 && height > 0)) return null;
    return { left, top, width, height, right: left + width, bottom: top + height };
  }

  function touchesDeskAt(x, y, k, rect) {
    const visible = {
      x: -x / k,
      y: -y / k,
      w: rect.width / k,
      h: rect.height / k
    };
    return deskRegions().some(region => isRect(region)
      && region.x <= visible.x + visible.w && visible.x <= region.x + region.w
      && region.y <= visible.y + visible.h && visible.y <= region.y + region.h);
  }

  function restoreStoredView(raw, rect) {
    if (!raw || typeof raw !== "object") return false;
    const x = finiteNumber(raw.x);
    const y = finiteNumber(raw.y);
    const kRaw = raw.k !== undefined ? raw.k : raw.zoom;
    const k = finiteNumber(kRaw);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(k) || !(k > 0)) {
      return false;
    }
    const max = nativeZoomLimit(host.root?.ownerDocument?.defaultView?.devicePixelRatio ?? 1);
    const ordinaryMin = Math.min(MIN_ZOOM, max);
    const storedWidth = finiteNumber(raw.width);
    const storedHeight = finiteNumber(raw.height);
    const savedWidth = storedWidth > 0 ? storedWidth : rect.width;
    const savedHeight = storedHeight > 0 ? storedHeight : rect.height;
    const sameSize = (!(storedWidth > 0) || Math.abs(storedWidth - rect.width) <= 0.5)
      && (!(storedHeight > 0) || Math.abs(storedHeight - rect.height) <= 0.5);
    // A Fit Desk overview may legitimately sit below the ordinary wheel floor. Its minimum is
    // derived from the current desk bounds and margin, so corrupted tiny zooms are rejected.
    const fitRaw = fitZoomForBounds(deskFitBounds(), rect);
    const overviewMin = fitRaw !== null ? Math.min(ordinaryMin, fitRaw) : ordinaryMin;
    const minAllowed = overviewMin > 0 ? overviewMin * (1 - 1e-6) : overviewMin;
    if (k < ordinaryMin) {
      if (!sameSize || k < minAllowed) {
        // A stale overview (different window size or zoom below the current desk minimum)
        // is replaced by a fresh measured Fit Desk framing.
        if (fitDesk()) return true;
        return false;
      }
      const restoredK = Math.min(max, Math.max(overviewMin, k));
      const centerX = (savedWidth / 2 - x) / k;
      const centerY = (savedHeight / 2 - y) / k;
      const nextX = restoredK === k ? x : rect.width / 2 - centerX * restoredK;
      const nextY = restoredK === k ? y : rect.height / 2 - centerY * restoredK;
      if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) return false;
      if (!touchesDeskAt(nextX, nextY, restoredK, rect)) {
        if (fitDesk()) return true;
        return false;
      }
      host.setView({ x: nextX, y: nextY, k: restoredK }, { minZoom: overviewMin });
      return true;
    }
    const clampedK = Math.min(max, Math.max(ordinaryMin, k));
    // x/y are CSS offsets for the stored viewport size. Preserve the world point under the
    // viewport center across both a window-size change and a clamped restore zoom.
    const centerX = (savedWidth / 2 - x) / k;
    const centerY = (savedHeight / 2 - y) / k;
    const nextX = sameSize && clampedK === k ? x : rect.width / 2 - centerX * clampedK;
    const nextY = sameSize && clampedK === k ? y : rect.height / 2 - centerY * clampedK;
    if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) return false;
    if (!touchesDeskAt(nextX, nextY, clampedK, rect)) return false;
    host.setView({ x: nextX, y: nextY, k: clampedK });
    return true;
  }

  /**
   * Runs once the measured viewport is available while !hasCentered. Restores a usable stored
   * camera, otherwise fits the default/first valid board, otherwise keeps the legacy content
   * fallback for desks without valid boards. A collapsed zero-size viewport returns early and
   * leaves the initial framing pending for the next measured pass.
   */
  function ensureInitialFrame() {
    if (host.hasCentered) return true;
    const rect = measuredViewport();
    if (!rect) return false;
    let stored = null;
    if (typeof host.callbacks?.loadCamera === "function") {
      try {
        stored = host.callbacks.loadCamera();
      } catch {
        stored = null;
      }
    }
    if (stored && restoreStoredView(stored, rect)) return true;
    const list = boards();
    if (list.length) {
      const preferred = list.find(board => board.id === DEFAULT_BOARD_ID) ?? list[0];
      if (fitBoard(preferred.id, { notify: false })) return true;
    }
    // Legacy note-only fallback keeps its original positive client-size gate. A stub bounding
    // rect without real layout must not recenter content before pins and geometry are measured.
    if (host.notes?.length
        && host.root?.clientWidth > 0 && host.root?.clientHeight > 0) {
      host.viewport.centerOnContent();
      host.hasCentered = true;
      host.viewport.applyTransform();
      return true;
    }
    return false;
  }

  return {
    listBoards, listBoardRects, fitBoard, fitDesk, boardFitBounds, deskRegions,
    boardNavigationTarget, deskNavigationTarget, noteNavigationTarget, navigationTargetValid,
    restoreStoredView, ensureInitialFrame
  };
}
