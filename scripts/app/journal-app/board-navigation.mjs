/**
 * Bottom-centered compact spatial board map for an active Journalinator workspace.
 *
 * The overlay is a sibling of the canvas body, owns no document-global ids or bindings, and
 * navigates only through the existing 17a camera/action seams. Board geometry is read solely on
 * bind, board changes and workspace resizes; camera frames and note edits never recompute it.
 */
import { t } from "../../i18n.mjs";
import { computeMapLayout } from "./board-map-layout.mjs";

export const BOARD_MAP_REVEAL_MS = 280;
export const BOARD_MAP_CLOSE_MS = 240;
export const BOARD_MAP_LEAVE_GRACE_MS = 240;

const MAP_SELECTOR = ".jn-board-map";
const CORE_SELECTOR = ".jn-board-map-core";
const SHELL_SELECTOR = ".jn-board-map-shell";
const STAGE_SELECTOR = ".jn-board-map-stage";
const TILE_SELECTOR = ".jn-board-map-tile";
const SVG_NS = "http://www.w3.org/2000/svg";
const SKETCH_STROKE_COUNT = 4;
const SKETCH_RETRACE_COUNT = 2;
const EDITABLE_SELECTOR = [
  "input", "textarea", "select", "option",
  "[contenteditable]:not([contenteditable='false'])",
  "prose-mirror", ".ProseMirror", ".editor-content"
].join(", ");
const ARROW_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

function escapeAttr(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

/** Shell markup for the single overlay. Safe to concatenate; contains no document-global ids. */
export function renderBoardMapHTML() {
  const label = escapeAttr(t("JN.BoardMap.Label"));
  const coreLabel = escapeAttr(t("JN.BoardMap.Core"));
  const stageLabel = escapeAttr(t("JN.BoardMap.Stage"));
  return `<div class="jn-board-map" data-jn-board-map aria-label="${label}">
    <button type="button" class="jn-board-map-core" aria-haspopup="true" aria-expanded="false"
      title="${coreLabel}" aria-label="${coreLabel}">
      <span class="jn-board-map-ring" aria-hidden="true"></span>
      <span class="jn-board-map-dot" aria-hidden="true"></span>
      <span class="jn-board-map-core-key" aria-hidden="true">0</span>
    </button>
    <div class="jn-board-map-shell" aria-hidden="true" inert>
      <div class="jn-board-map-shade" aria-hidden="true"></div>
      <div class="jn-board-map-stage" role="group" aria-label="${stageLabel}"></div>
    </div>
  </div>`;
}

function isEditableTarget(target) {
  return !!(target && typeof target.closest === "function" && target.closest(EDITABLE_SELECTOR));
}

function compareIds(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sameRect(a, b) {
  return !!a && !!b
    && ["x", "y", "w", "h"].every(key => Number.isFinite(Number(a[key]))
      && Number.isFinite(Number(b[key])) && Math.abs(Number(a[key]) - Number(b[key])) <= 1e-6);
}

function hashBoardId(value) {
  const text = String(value ?? "");
  let hash = 2166136261 >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) || 1;
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function formatPathNumber(value) {
  return Number(value.toFixed(2)).toString();
}

function quadraticPath(startX, startY, controlX, controlY, endX, endY) {
  return `M${formatPathNumber(startX)} ${formatPathNumber(startY)} Q${formatPathNumber(controlX)} ${formatPathNumber(controlY)} ${formatPathNumber(endX)} ${formatPathNumber(endY)}`;
}

/**
 * Deterministic hand-drawn pen paths in the tile's actual pixel dimensions.
 * The board ID seeds the imperfection, so a board keeps its own strokes across redraws,
 * while deviation magnitudes shrink on tiny tiles and extreme aspect ratios.
 */
export function boardMapSketchGeometry(boardId, width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { deviationScale: 0, strokes: [], retraces: [] };
  }
  const minSide = Math.min(w, h);
  const deviationScale = Math.max(0.28, Math.min(1, minSide / 42));
  const maxOvershoot = Math.min(1.7 * deviationScale, minSide * 0.09);
  const maxJitter = Math.min(0.85 * deviationScale, minSide * 0.045);
  const maxBow = Math.min(3.2 * deviationScale, minSide * 0.12);
  const maxRetraceOffset = Math.min(1.15 * deviationScale, minSide * 0.04);
  const random = seededRandom(hashBoardId(boardId));
  const sides = [
    { x: 0, y: 0, length: w, tx: 1, ty: 0, nx: 0, ny: -1 },
    { x: w, y: 0, length: h, tx: 0, ty: 1, nx: 1, ny: 0 },
    { x: w, y: h, length: w, tx: -1, ty: 0, nx: 0, ny: 1 },
    { x: 0, y: h, length: h, tx: 0, ty: -1, nx: -1, ny: 0 }
  ];
  const strokes = sides.map(side => {
    const overStart = maxOvershoot * (0.55 + random() * 0.85);
    const overEnd = maxOvershoot * (0.55 + random() * 0.85);
    const jitterStart = (random() * 2 - 1) * maxJitter;
    const jitterEnd = (random() * 2 - 1) * maxJitter;
    const bowSign = random() < 0.5 ? -1 : 1;
    const bow = bowSign * (0.35 + random() * 0.75) * maxBow;
    const skew = (random() * 2 - 1) * maxBow * 0.45;
    const startX = side.x + side.tx * (-overStart) + side.nx * jitterStart;
    const startY = side.y + side.ty * (-overStart) + side.ny * jitterStart;
    const endX = side.x + side.tx * (side.length + overEnd) + side.nx * jitterEnd;
    const endY = side.y + side.ty * (side.length + overEnd) + side.ny * jitterEnd;
    const controlX = (startX + endX) / 2 + side.tx * skew + side.nx * bow;
    const controlY = (startY + endY) / 2 + side.ty * skew + side.ny * bow;
    return quadraticPath(startX, startY, controlX, controlY, endX, endY);
  });
  const firstRetraceSide = Math.floor(random() * sides.length);
  const secondRetraceSide = (firstRetraceSide + 1
    + Math.floor(random() * (sides.length - 1))) % sides.length;
  const retraces = [firstRetraceSide, secondRetraceSide].map(sideIndex => {
    const side = sides[sideIndex];
    const span = 0.22 + random() * 0.34;
    const startRatio = random() * (1 - span);
    const endRatio = startRatio + span;
    const offsetSign = random() < 0.5 ? -1 : 1;
    const offset = offsetSign * (0.35 + random() * 0.65) * maxRetraceOffset;
    const bow = (random() * 2 - 1) * maxBow * 0.45;
    const skew = (random() * 2 - 1) * maxBow * 0.25;
    const startX = side.x + side.tx * (side.length * startRatio) + side.nx * offset;
    const startY = side.y + side.ty * (side.length * startRatio) + side.ny * offset;
    const endX = side.x + side.tx * (side.length * endRatio) + side.nx * offset;
    const endY = side.y + side.ty * (side.length * endRatio) + side.ny * offset;
    const controlX = (startX + endX) / 2 + side.tx * skew + side.nx * bow;
    const controlY = (startY + endY) / 2 + side.ty * skew + side.ny * bow;
    return quadraticPath(startX, startY, controlX, controlY, endX, endY);
  });
  return { deviationScale, strokes, retraces };
}

function createSketchPath(ownerDocument, className) {
  const path = ownerDocument.createElementNS(SVG_NS, "path");
  path.setAttribute("class", className);
  return path;
}

function createTileSketch(ownerDocument) {
  const svg = ownerDocument.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "jn-board-map-sketch");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("pointer-events", "none");
  const strokes = Array.from({ length: SKETCH_STROKE_COUNT },
    () => createSketchPath(ownerDocument, "jn-board-map-stroke"));
  const retraces = Array.from({ length: SKETCH_RETRACE_COUNT },
    () => createSketchPath(ownerDocument, "jn-board-map-retrace"));
  svg.append(...strokes, ...retraces);
  return { svg, strokes, retraces };
}

function updateTileSketch(tile, boardId, width, height) {
  const sketch = tile?.sketch;
  if (!sketch) return;
  const geometry = boardMapSketchGeometry(boardId, width, height);
  const { svg, strokes, retraces } = sketch;
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  strokes.forEach((path, index) => {
    path.setAttribute("d", geometry.strokes[index] ?? "");
  });
  retraces.forEach((path, index) => {
    path.setAttribute("d", geometry.retraces[index] ?? "");
  });
}

function rectFor(entry, index) {
  const rect = entry?.rect;
  const pick = (...values) => {
    for (const value of values) {
      const number = Number(value);
      if (Number.isFinite(number)) return number;
    }
    return Number.NaN;
  };
  const x = pick(entry?.x, rect?.x);
  const y = pick(entry?.y, rect?.y);
  const w = pick(entry?.w, entry?.width, rect?.w, rect?.width);
  const h = pick(entry?.h, entry?.height, rect?.h, rect?.height);
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)
      && w > 0 && h > 0) return { x, y, w, h };
  return { x: index * 1400, y: 0, w: 1200, h: 900 };
}

function readBoards(canvas) {
  if (!canvas) return [];
  let raw = null;
  try {
    if (typeof canvas.listBoardRects === "function") raw = canvas.listBoardRects();
    else if (typeof canvas.listBoards === "function") raw = canvas.listBoards();
  } catch (error) {
    console.error("Journalinator: board map list failed", error);
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const normalized = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawName = entry.name == null ? "" : String(entry.name);
    normalized.push({
      id,
      name: rawName.trim() ? rawName : t("JN.Board.DefaultName"),
      rect: rectFor(entry, index)
    });
  }
  const counts = new Map();
  for (const board of normalized) counts.set(board.name, (counts.get(board.name) ?? 0) + 1);
  return normalized.map(board => ({
    ...board,
    duplicate: (counts.get(board.name) ?? 0) > 1,
    // textContent escapes every displayed name; the stable ID stays in data-board-id.
    displayName: (counts.get(board.name) ?? 0) > 1
      ? t("JN.BoardMap.Duplicate", { name: board.name, id: board.id })
      : board.name
  }));
}

function geometrySignature(boards) {
  return JSON.stringify([...boards]
    .sort((a, b) => compareIds(a.id, b.id))
    .map(board => [board.id, board.rect.x, board.rect.y, board.rect.w, board.rect.h]));
}

function clearTimer(entry, id) {
  if (!id) return;
  try {
    if (entry?.view?.clearTimeout) entry.view.clearTimeout(id);
    else clearTimeout(id);
  } catch { /* best effort */ }
}

function cancelClose(entry) {
  if (!entry?.closeTimer) return;
  clearTimer(entry, entry.closeTimer);
  entry.closeTimer = null;
}

function cancelGuardTimer(entry) {
  if (!entry?.guardTimer) return;
  clearTimer(entry, entry.guardTimer);
  entry.guardTimer = null;
}

function clearKeyboardGuard(entry) {
  cancelGuardTimer(entry);
  entry.keyboardGuard = null;
}

function armKeyboardClickGuard(entry, element) {
  cancelGuardTimer(entry);
  const guard = { element };
  entry.keyboardGuard = guard;
  const run = () => {
    entry.guardTimer = null;
    if (entry.keyboardGuard === guard) entry.keyboardGuard = null;
  };
  entry.guardTimer = entry.view?.setTimeout
    ? entry.view.setTimeout(run, 0)
    : setTimeout(run, 0);
}

function consumeKeyboardClick(entry, event) {
  const guard = entry.keyboardGuard;
  if (!guard) return false;
  const control = event.target?.closest?.(`${CORE_SELECTOR}, ${TILE_SELECTOR}`);
  if (!control || control !== guard.element || !entry.nav.contains(control)) return false;
  event.preventDefault();
  event.stopPropagation();
  clearKeyboardGuard(entry);
  return true;
}

function updateModifierClasses(entry) {
  entry.nav?.classList.toggle("alt-held", !!entry.altHeld);
  entry.nav?.classList.toggle("is-keyboard", !!entry.keyboardBrowsing);
}

function matchesFocusVisible(element) {
  try {
    return element?.matches?.(":focus-visible") === true;
  } catch {
    return false;
  }
}

export function createBoardNavigationController(host) {
  // Stable shortcut assignments live for the lifetime of this app controller, per workspace.
  const workspaceSlots = new Map();
  let mounted = null;

  function activeScope() {
    let view = "shared";
    try {
      view = host._currentView?.() === "private" ? "private" : "shared";
    } catch {
      view = "shared";
    }
    let canvas = null;
    let pageId = "";
    try {
      if (view === "private") {
        const workspace = host._privateWorkspace?.();
        canvas = workspace?.canvas ?? null;
        pageId = workspace?.page?.id ?? workspace?.workspace?.id ?? "active";
      } else {
        canvas = host._sharedCanvas?.() ?? null;
      }
    } catch {
      canvas = null;
    }
    const workspaceKey = view === "private" ? `private:${pageId || "active"}` : "shared";
    return { view, canvas, workspaceKey };
  }

  function sameWorkspace(captured, live) {
    return !!captured && !!live
      && captured.view === live.view
      && captured.canvas === live.canvas
      && captured.workspaceKey === live.workspaceKey;
  }

  function assignmentsFor(workspaceKey, boards) {
    let state = workspaceSlots.get(workspaceKey);
    if (!state) {
      state = { byId: new Map() };
      workspaceSlots.set(workspaceKey, state);
    }
    const liveIds = new Set(boards.map(board => board.id));
    for (const id of [...state.byId.keys()]) {
      if (!liveIds.has(id)) state.byId.delete(id);
    }
    const used = new Set(state.byId.values());
    const sortedIds = [...liveIds].sort(compareIds);
    for (const id of sortedIds) {
      if (state.byId.has(id)) continue;
      let slot = 0;
      for (let candidate = 1; candidate <= 9; candidate += 1) {
        if (!used.has(candidate)) { slot = candidate; break; }
      }
      if (slot) {
        state.byId.set(id, slot);
        used.add(slot);
      }
    }
    return state.byId;
  }

  function workspaceWidth(entry) {
    const root = entry.appRoot;
    const clientWidth = Number(root?.clientWidth);
    if (Number.isFinite(clientWidth) && clientWidth > 0) return clientWidth;
    const rect = root?.getBoundingClientRect?.();
    const width = Number(rect?.width);
    if (Number.isFinite(width) && width > 0) return width;
    const viewWidth = Number(entry.view?.innerWidth);
    return Number.isFinite(viewWidth) && viewWidth > 0 ? viewWidth : 1200;
  }

  function applyTargetClasses(entry) {
    if (!entry) return;
    const target = entry.target;
    for (const [id, tile] of entry.tiles) {
      const on = target?.kind === "board" && target.id === id;
      tile.button.classList.toggle("is-target", on);
      if (on) tile.button.setAttribute("aria-current", "true");
      else tile.button.removeAttribute("aria-current");
    }
    entry.core?.classList.toggle("is-target", target?.kind === "desk");
  }

  function clearTarget(entry) {
    if (!entry) return;
    entry.targetToken += 1;
    if (!entry.target) return;
    entry.target = null;
    applyTargetClasses(entry);
  }

  function setTarget(entry, target) {
    entry.target = target;
    entry.targetToken += 1;
    applyTargetClasses(entry);
    return entry.targetToken;
  }

  function validateTarget(entry, boards) {
    const target = entry.target;
    if (!target) return;
    if (target.kind === "board") {
      const board = boards.find(item => item.id === target.id);
      if (!board || !sameRect(board.rect, target.rect)) clearTarget(entry);
    } else if (target.kind === "desk") {
      if (target.signature !== geometrySignature(boards)) clearTarget(entry);
    }
  }

  function tileButtons(entry) {
    return [...entry.stage.querySelectorAll(TILE_SELECTOR)];
  }

  function boardIdForSlot(entry, slot) {
    for (const [id, assigned] of entry.slots) {
      if (assigned === slot && entry.boardById.has(id)) return id;
    }
    return "";
  }

  function syncMap(entry, { reason = "sync" } = {}) {
    if (!entry || entry.disposed || mounted !== entry) return false;
    const live = activeScope();
    if (entry.workspaceKey && entry.workspaceKey !== live.workspaceKey) {
      entry.target = null;
      entry.targetToken += 1;
      entry.layoutKey = null;
      entry.keyboardBrowsing = false;
      entry.altHeld = false;
      updateModifierClasses(entry);
    }
    entry.scope = live;
    entry.workspaceKey = live.workspaceKey;
    const boards = readBoards(live.canvas);
    entry.boards = boards;
    entry.boardById = new Map(boards.map(board => [board.id, board]));
    entry.slots = assignmentsFor(live.workspaceKey, boards);

    const label = t("JN.BoardMap.Label");
    const coreLabel = t("JN.BoardMap.Core");
    entry.nav.setAttribute("aria-label", label);
    entry.core.setAttribute("aria-label", coreLabel);
    entry.core.title = coreLabel;
    entry.stage.setAttribute("aria-label", t("JN.BoardMap.Stage"));
    if (!entry.emptyEl) {
      const empty = entry.ownerDocument.createElement("span");
      empty.className = "jn-board-map-empty";
      empty.setAttribute("role", "status");
      entry.stage.append(empty);
      entry.emptyEl = empty;
    }
    entry.emptyEl.textContent = t("JN.TopBar.NoBoards");
    entry.emptyEl.hidden = boards.length > 0;

    const width = workspaceWidth(entry);
    entry.width = width;
    const signature = JSON.stringify(boards.map(board => [
      board.id, board.name, board.rect.x, board.rect.y, board.rect.w, board.rect.h
    ]));
    const layoutKey = `${width}|${signature}`;
    if (entry.layoutKey === layoutKey) {
      applyTargetClasses(entry);
      return false;
    }
    entry.layoutKey = layoutKey;
    validateTarget(entry, boards);

    const layout = computeMapLayout(
      boards.map(board => ({
        id: board.id, name: board.name,
        x: board.rect.x, y: board.rect.y, w: board.rect.w, h: board.rect.h
      })),
      width
    );
    // Halve only the stage and tile coordinates/sizes; typography and hit chrome stay full size.
    const half = {
      W: layout.W / 2,
      H: layout.H / 2,
      tiles: layout.tiles.map(tile => ({
        x: tile.x / 2,
        y: tile.y / 2,
        w: tile.w / 2,
        h: tile.h / 2
      }))
    };
    entry.stage.style.width = `${half.W}px`;
    entry.stage.style.height = `${half.H}px`;
    entry.shell.style.width = `${half.W}px`;

    const nextIds = new Set(boards.map(board => board.id));
    for (const [id, tile] of [...entry.tiles]) {
      if (nextIds.has(id)) continue;
      if (entry.ownerDocument.activeElement === tile.button) {
        entry.suppressFocusOpen = true;
        try { entry.core.focus?.({ preventScroll: true }); } finally {
          entry.suppressFocusOpen = false;
        }
      }
      tile.button.remove();
      entry.tiles.delete(id);
    }

    boards.forEach((board, index) => {
      let tile = entry.tiles.get(board.id);
      if (!tile) {
        const button = entry.ownerDocument.createElement("button");
        button.type = "button";
        button.className = "jn-board-map-tile";
        button.dataset.boardId = board.id;
        const tip = entry.ownerDocument.createElement("span");
        tip.className = "jn-board-map-tip";
        tip.setAttribute("aria-hidden", "true");
        const key = entry.ownerDocument.createElement("span");
        key.className = "jn-board-map-key";
        key.setAttribute("aria-hidden", "true");
        const sketch = createTileSketch(entry.ownerDocument);
        button.append(sketch.svg, tip, key);
        tile = { button, tip, key, sketch };
        entry.tiles.set(board.id, tile);
      }
      const { button, tip, key } = tile;
      const slot = entry.slots.get(board.id);
      const displayName = board.displayName;
      tip.textContent = displayName;
      button.title = displayName;
      button.setAttribute("aria-label", slot
        ? t("JN.BoardMap.BoardShortcut", { name: displayName, shortcut: String(slot) })
        : t("JN.BoardMap.Board", { name: displayName }));
      if (slot) {
        key.textContent = String(slot);
        key.hidden = false;
      } else {
        key.textContent = "";
        key.hidden = true;
      }
      button.style.setProperty("--d", `${Math.min(index, 5) * 9}ms`);
      const rect = half.tiles[index];
      const widthText = rect.w.toFixed(2);
      const heightText = rect.h.toFixed(2);
      button.style.left = `${rect.x.toFixed(2)}px`;
      button.style.top = `${rect.y.toFixed(2)}px`;
      button.style.width = `${widthText}px`;
      button.style.height = `${heightText}px`;
      updateTileSketch(tile, board.id, Number(widthText), Number(heightText));
      button.tabIndex = entry.open ? 0 : -1;
    });

    // Keep stage DOM order aligned with the live board order without replacing stable nodes.
    let anchor = null;
    for (let index = boards.length - 1; index >= 0; index -= 1) {
      const button = entry.tiles.get(boards[index].id)?.button;
      if (!button) continue;
      if (button.parentNode !== entry.stage || button.nextSibling !== anchor) {
        entry.stage.insertBefore(button, anchor);
      }
      anchor = button;
    }
    applyTargetClasses(entry);
    return true;
  }

  function openMap(entry, { reason = "" } = {}) {
    if (!entry || entry.disposed) return;
    cancelClose(entry);
    syncMap(entry, { reason: "open" });
    if (entry.open) return;
    entry.open = true;
    entry.nav.classList.add("open");
    entry.shell.removeAttribute("inert");
    entry.shell.inert = false;
    entry.shell.setAttribute("aria-hidden", "false");
    entry.core.setAttribute("aria-expanded", "true");
    for (const tile of entry.tiles.values()) tile.button.tabIndex = 0;
    updateModifierClasses(entry);
  }

  function closeMap(entry, { blurPointerFocus = false } = {}) {
    cancelClose(entry);
    if (!entry || !entry.open) return;
    const active = entry.ownerDocument.activeElement;
    entry.open = false;
    entry.nav.classList.remove("open");
    if (active && active !== entry.core && entry.shell.contains(active)
        && typeof active.blur === "function") active.blur();
    if (blurPointerFocus && active === entry.core && entry.pointerFocus
        && typeof active.blur === "function") active.blur();
    entry.core.setAttribute("aria-expanded", "false");
    entry.shell.setAttribute("aria-hidden", "true");
    entry.shell.setAttribute("inert", "");
    entry.shell.inert = true;
    for (const tile of entry.tiles.values()) tile.button.tabIndex = -1;
    entry.keyboardBrowsing = false;
    entry.altHeld = false;
    entry.pointerFocus = false;
    updateModifierClasses(entry);
  }

  function scheduleClose(entry) {
    if (!entry?.open) return;
    cancelClose(entry);
    const run = () => {
      entry.closeTimer = null;
      if (!entry.open || entry.disposed) return;
      let hovered = entry.pointerInside;
      try { hovered = hovered || !!entry.nav.matches?.(":hover"); } catch { /* optional */ }
      if (hovered) return;
      const active = entry.ownerDocument.activeElement;
      if (entry.keyboardBrowsing && active && entry.nav.contains(active)) return;
      closeMap(entry, { blurPointerFocus: true });
    };
    entry.closeTimer = entry.view?.setTimeout
      ? entry.view.setTimeout(run, BOARD_MAP_LEAVE_GRACE_MS)
      : setTimeout(run, BOARD_MAP_LEAVE_GRACE_MS);
  }

  function activateCore(entry) {
    const live = activeScope();
    if (!sameWorkspace(entry.scope, live)) return false;
    const canvas = live.canvas;
    const canDesk = typeof canvas?.navigateDesk === "function"
      || typeof canvas?.fitDesk === "function";
    if (!canvas || !canDesk) {
      clearTarget(entry);
      return false;
    }
    const token = entry.boards.length
      ? setTarget(entry, { kind: "desk", signature: geometrySignature(entry.boards) })
      : (clearTarget(entry), entry.targetToken);
    if (host._actions?.invoke) {
      let pending;
      try {
        pending = host._actions.invoke("view.fitDesk", { source: "toolbar" });
      } catch (error) {
        console.error("Journalinator: fit desk failed", error);
        if (entry.targetToken === token) clearTarget(entry);
        return false;
      }
      if (pending && typeof pending.then === "function") {
        pending.then(result => {
          if (mounted !== entry || entry.targetToken !== token) return;
          if (result?.status && result.status !== "handled") clearTarget(entry);
        }).catch(() => {
          if (mounted === entry && entry.targetToken === token) clearTarget(entry);
        });
      }
      return true;
    }
    try {
      const ok = typeof canvas.navigateDesk === "function"
        ? canvas.navigateDesk() === true
        : canvas.fitDesk() === true;
      if (!ok && entry.targetToken === token) clearTarget(entry);
      return ok;
    } catch (error) {
      console.error("Journalinator: fit desk failed", error);
      if (entry.targetToken === token) clearTarget(entry);
      return false;
    }
  }

  function activateBoard(entry, boardId) {
    const live = activeScope();
    if (!sameWorkspace(entry.scope, live)) return false;
    const canvas = live.canvas;
    if (!canvas || !boardId
        || (typeof canvas.navigateBoard !== "function" && typeof canvas.fitBoard !== "function")) {
      return false;
    }
    // Re-read the live list so a deleted, moved or unknown target never forwards elsewhere.
    const boards = readBoards(canvas);
    const board = boards.find(item => item.id === boardId);
    if (!board) {
      if (entry.target?.kind === "board" && entry.target.id === boardId) clearTarget(entry);
      syncMap(entry, { reason: "stale" });
      return false;
    }
    const token = setTarget(entry, {
      kind: "board", id: boardId, rect: { ...board.rect }
    });
    if (host._actions?.invoke) {
      let pending;
      try {
        pending = host._actions.invoke("view.fitBoard", { source: "toolbar", boardId });
      } catch (error) {
        console.error("Journalinator: fit board failed", error);
        if (entry.targetToken === token) clearTarget(entry);
        return false;
      }
      if (pending && typeof pending.then === "function") {
        pending.then(result => {
          if (mounted !== entry || entry.targetToken !== token) return;
          if (result?.status && result.status !== "handled") clearTarget(entry);
        }).catch(() => {
          if (mounted === entry && entry.targetToken === token) clearTarget(entry);
        });
      }
      return true;
    }
    try {
      const ok = typeof canvas.navigateBoard === "function"
        ? canvas.navigateBoard(boardId) === true
        : canvas.fitBoard(boardId) === true;
      if (!ok && entry.targetToken === token) clearTarget(entry);
      return ok;
    } catch (error) {
      console.error("Journalinator: fit board failed", error);
      if (entry.targetToken === token) clearTarget(entry);
      return false;
    }
  }

  function onKeyUp(entry, event) {
    if (event.key !== "Alt") return;
    entry.altHeld = false;
    updateModifierClasses(entry);
  }

  function onKeyDown(entry, event, { allowPointerHover = false } = {}) {
    if (!entry || entry.disposed) return;
    const target = event.target;
    if (isEditableTarget(target)) return;
    if (entry.nav.isConnected === false) return;
    const active = entry.ownerDocument.activeElement;
    const focusInside = entry.nav.contains(active) || entry.nav.contains(target);
    // A hover-opened map is visibly available even though hovering never moves DOM focus.
    // Accept its navigation shortcuts while the pointer stays over the map.
    const hoverScope = allowPointerHover && entry.open && entry.pointerInside;
    if (!focusInside && !hoverScope) return;
    entry.keyboardModality = true;
    entry.pointerFocus = false;
    if (event.key === "Alt") {
      if (!entry.altHeld) {
        entry.altHeld = true;
        updateModifierClasses(entry);
      }
      return;
    }
    entry.keyboardBrowsing = true;
    updateModifierClasses(entry);
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key;
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (entry.open) {
        closeMap(entry);
        entry.suppressFocusOpen = true;
        try { entry.core.focus?.({ preventScroll: true }); } finally {
          entry.suppressFocusOpen = false;
        }
        entry.keyboardBrowsing = true;
        updateModifierClasses(entry);
      } else if (entry.ownerDocument.activeElement !== entry.core) {
        entry.suppressFocusOpen = true;
        try { entry.core.focus?.({ preventScroll: true }); } finally {
          entry.suppressFocusOpen = false;
        }
      }
      return;
    }
    if (ARROW_KEYS.has(key) || key === "Home" || key === "End") {
      event.preventDefault();
      event.stopPropagation();
      if (!entry.open) openMap(entry, { reason: "keyboard" });
      const buttons = tileButtons(entry);
      if (!buttons.length) return;
      const dir = key === "ArrowUp" || key === "ArrowLeft" ? -1
        : key === "ArrowDown" || key === "ArrowRight" ? 1 : 0;
      const current = buttons.indexOf(active);
      let next = 0;
      if (key === "End") next = buttons.length - 1;
      else if (key === "Home") next = 0;
      else if (active === entry.core || current < 0) next = dir < 0 ? buttons.length - 1 : 0;
      else next = (current + dir + buttons.length) % buttons.length;
      buttons[next]?.focus?.({ preventScroll: true });
      return;
    }
    const activation = key === "Enter" || key === "NumpadEnter" || event.code === "NumpadEnter"
      || key === " " || key === "Spacebar" || key === "Space" || event.code === "Space";
    if (activation) {
      const control = target?.closest?.(`${CORE_SELECTOR}, ${TILE_SELECTOR}`);
      if (!control || !entry.nav.contains(control)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || event.isComposing) return;
      armKeyboardClickGuard(entry, control);
      if (control === entry.core) {
        if (!entry.open) openMap(entry, { reason: "keyboard" });
        activateCore(entry);
      } else {
        activateBoard(entry, control.dataset.boardId);
      }
      return;
    }
    if (/^[1-9]$/.test(key)) {
      // Digits belong to the map only while it is open and hovered/focused; a closed
      // pointer- or Escape-focused core leaves number keys to the Foundry hotbar.
      if (!entry.open) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const boardId = boardIdForSlot(entry, Number(key));
      if (!boardId) return;
      activateBoard(entry, boardId);
      return;
    }
    if (key === "0") {
      if (!entry.open) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      activateCore(entry);
      return;
    }
  }

  function onViewportMaybe(entry) {
    if (!entry || entry.disposed || mounted !== entry) return;
    if (workspaceWidth(entry) === entry.width) return;
    syncMap(entry, { reason: "viewport" });
  }

  function bind(root) {
    dispose();
    const nav = root?.matches?.(MAP_SELECTOR) ? root : root?.querySelector?.(MAP_SELECTOR);
    const core = nav?.querySelector?.(CORE_SELECTOR);
    const shell = nav?.querySelector?.(SHELL_SELECTOR);
    const stage = shell?.querySelector?.(STAGE_SELECTOR);
    if (!nav || !core || !shell || !stage) return null;
    const ownerDocument = nav.ownerDocument;
    const view = ownerDocument?.defaultView ?? null;
    const appRoot = nav.closest?.(".journalinator-root") ?? nav.parentElement ?? root;
    const entry = {
      root, appRoot, nav, core, shell, stage, ownerDocument, view,
      listeners: [], tiles: new Map(), emptyEl: null,
      open: false, pointerInside: false, keyboardModality: true, pointerFocus: false,
      keyboardBrowsing: false, altHeld: false,
      closeTimer: null, guardTimer: null, keyboardGuard: null,
      suppressFocusOpen: false, target: null, targetToken: 0,
      scope: null, workspaceKey: "", boards: [], boardById: new Map(),
      slots: new Map(), width: null, layoutKey: null,
      resizeObserver: null, disposed: false
    };
    stage.replaceChildren();
    nav.classList.remove("open", "alt-held", "is-keyboard");
    shell.setAttribute("aria-hidden", "true");
    shell.setAttribute("inert", "");
    shell.inert = true;
    core.setAttribute("aria-expanded", "false");
    core.tabIndex = 0;

    const listen = (target, type, handler, options) => {
      if (!target?.addEventListener) return;
      target.addEventListener(type, handler, options);
      entry.listeners.push([target, type, handler, options]);
    };

    listen(nav, "pointerenter", () => {
      entry.pointerInside = true;
      if (entry.open) cancelClose(entry);
    });
    listen(nav, "pointerleave", () => {
      entry.pointerInside = false;
      if (entry.open) scheduleClose(entry);
    });
    listen(nav, "pointerdown", () => {
      entry.keyboardModality = false;
      entry.pointerFocus = true;
      entry.keyboardBrowsing = false;
      entry.pointerInside = true;
      cancelClose(entry);
      clearKeyboardGuard(entry);
      updateModifierClasses(entry);
    }, true);
    listen(core, "pointerenter", event => {
      entry.pointerInside = true;
      if (event.pointerType === "touch") return;
      entry.keyboardModality = false;
      entry.keyboardBrowsing = false;
      updateModifierClasses(entry);
      openMap(entry, { reason: "hover" });
    });
    listen(core, "focus", () => {
      if (entry.suppressFocusOpen) return;
      if (entry.keyboardModality || (!entry.pointerFocus && matchesFocusVisible(core))) {
        entry.keyboardBrowsing = true;
        entry.keyboardModality = true;
        updateModifierClasses(entry);
      }
      openMap(entry, { reason: "focus" });
    });
    listen(core, "click", event => {
      if (consumeKeyboardClick(entry, event)) return;
      event.stopPropagation();
      cancelClose(entry);
      if (!entry.open) openMap(entry, { reason: "click" });
      activateCore(entry);
    });
    listen(stage, "click", event => {
      if (consumeKeyboardClick(entry, event)) return;
      const tile = event.target?.closest?.(TILE_SELECTOR);
      if (!tile || tile.disabled || !stage.contains(tile)) return;
      event.stopPropagation();
      cancelClose(entry);
      activateBoard(entry, tile.dataset.boardId);
    });
    listen(nav, "focusin", event => {
      if (!entry.keyboardModality
          && (entry.pointerFocus || !matchesFocusVisible(event.target))) return;
      if (event.target !== core && !nav.contains(event.target)) return;
      entry.keyboardModality = true;
      entry.keyboardBrowsing = true;
      updateModifierClasses(entry);
    });
    // Modality observer only: Tab marks the next focused control as keyboard-driven without
    // consuming or rebinding any key outside the map.
    listen(ownerDocument, "keydown", event => {
      if (event.key !== "Tab") return;
      entry.keyboardModality = true;
      entry.pointerFocus = false;
    }, true);
    listen(nav, "focusout", event => {
      const related = event.relatedTarget;
      if (related && nav.contains(related)) return;
      entry.altHeld = false;
      entry.keyboardBrowsing = false;
      updateModifierClasses(entry);
      if (entry.open) scheduleClose(entry);
    });
    listen(nav, "keydown", event => onKeyDown(entry, event));
    // Hover opens the map without moving focus into it. Capture the map's navigation keys
    // before Foundry's window-level keybindings can run while the pointer remains over it.
    listen(ownerDocument, "keydown", event => {
      if (!entry.open || !entry.pointerInside || event.defaultPrevented || event.isComposing) return;
      if (entry.nav.contains(event.target)
          || entry.nav.contains(entry.ownerDocument.activeElement)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key;
      if (!(ARROW_KEYS.has(key) || key === "Home" || key === "End" || /^[0-9]$/.test(key))) return;
      onKeyDown(entry, event, { allowPointerHover: true });
    }, true);
    listen(nav, "keyup", event => onKeyUp(entry, event));
    listen(view, "blur", () => {
      entry.altHeld = false;
      entry.pointerInside = false;
      updateModifierClasses(entry);
      if (entry.open && !entry.keyboardBrowsing) scheduleClose(entry);
    });
    listen(view, "resize", () => onViewportMaybe(entry));
    listen(root, "journalinatorboardschange", event => {
      if (mounted !== entry) return;
      const live = activeScope();
      const canvasRoot = live.canvas?.root;
      if (entry.scope && sameWorkspace(entry.scope, live) && canvasRoot
          && event.target !== root && event.target !== canvasRoot
          && !canvasRoot.contains?.(event.target)) return;
      syncMap(entry, { reason: "boards" });
    });
    listen(root, "journalinatorcameraintervene", event => {
      if (mounted !== entry) return;
      const live = activeScope();
      const canvasRoot = live.canvas?.root;
      if (entry.scope && sameWorkspace(entry.scope, live) && canvasRoot
          && event.target !== root && event.target !== canvasRoot
          && !canvasRoot.contains?.(event.target)) return;
      // Manual camera takeover abandons the destination without rebuilding the map.
      clearTarget(entry);
    });

    if (typeof ResizeObserver === "function") {
      try {
        const observer = new ResizeObserver(() => onViewportMaybe(entry));
        observer.observe(appRoot);
        if (root && root !== appRoot && typeof root === "object") observer.observe(root);
        entry.resizeObserver = observer;
      } catch { entry.resizeObserver = null; }
    }

    mounted = entry;
    syncMap(entry, { reason: "bind" });
    updateModifierClasses(entry);
    return entry;
  }

  function refresh() {
    if (!mounted) return false;
    syncMap(mounted, { reason: "refresh" });
    return true;
  }

  function close({ restoreFocus = false } = {}) {
    const entry = mounted;
    if (!entry) return;
    closeMap(entry);
    if (restoreFocus && entry.core) {
      entry.suppressFocusOpen = true;
      try { entry.core.focus?.({ preventScroll: true }); } finally {
        entry.suppressFocusOpen = false;
      }
    }
  }

  function dispose() {
    const entry = mounted;
    mounted = null;
    if (!entry) return;
    entry.disposed = true;
    cancelClose(entry);
    clearKeyboardGuard(entry);
    for (const [target, type, handler, options] of entry.listeners) {
      target?.removeEventListener?.(type, handler, options);
    }
    entry.listeners.length = 0;
    entry.resizeObserver?.disconnect?.();
    entry.resizeObserver = null;
    entry.open = false;
    entry.pointerInside = false;
    entry.keyboardBrowsing = false;
    entry.altHeld = false;
    entry.nav.classList.remove("open", "alt-held", "is-keyboard");
    entry.core.setAttribute("aria-expanded", "false");
    entry.shell.setAttribute("aria-hidden", "true");
    entry.shell.setAttribute("inert", "");
    entry.shell.inert = true;
    for (const tile of entry.tiles.values()) tile.button.tabIndex = -1;
  }

  return { bind, refresh, dispose, close, isOpen: () => mounted?.open === true };
}
