import { sendLaser } from "../../socket/laser.mjs";
import { cardAtPointer } from "../canvas/input.mjs";
import { containsPoint } from "../../visual-boards.mjs";

const LASER_BUTTON = ".journalinator-laser";
const CONTROLS = "button, summary, [role='button'], input[type='checkbox'], input[type='radio']";
const CANVAS_CHROME = ".jn-note-controls, .jn-floating-toolbar, .jn-floating-popover, "
  + ".jn-context-menu, .jn-route-chooser, .jn-pin-popover";
const CONTROL_ATTRIBUTES = [
  "data-action", "data-group", "data-view", "data-theme-id", "data-selection-mode",
  "data-kind", "data-jn-focus-key", "data-stamp", "data-stamp-color", "data-stamp-corner"
];
const TRAIL_MS = 500;
const REMOTE_TIMEOUT_MS = 550;
const SEND_INTERVAL_MS = 40;
const KEEPALIVE_MS = 150;
const MAX_TRAIL_POINTS = 64;

function visible(element) {
  if (!element?.getClientRects().length || element.closest("[hidden], [aria-hidden='true']")) return false;
  return element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true })
    ?? element.ownerDocument.defaultView.getComputedStyle(element).visibility === "visible";
}

function controlKey(control, surface, board) {
  const identity = [];
  for (let element = control; element && element !== surface; element = element.parentElement) {
    if (element.matches(".jn-card, .journalinator-topbar, .jn-canvas")) break;
    const classes = [...element.classList]
      .filter(name => /^(jn-|journalinator-)/.test(name) && name !== "jn-laser-highlight").sort();
    const attributes = CONTROL_ATTRIBUTES.flatMap((name, index) =>
      element.hasAttribute(name) ? [[index, element.getAttribute(name)]] : []);
    if (element === control && element.hasAttribute("value")) {
      attributes.push([CONTROL_ATTRIBUTES.length, element.getAttribute("value")]);
    }
    if (classes.length || attributes.length) identity.push([element.localName, classes, attributes]);
  }
  if (!identity.length) return null;

  // Contextual controls should only match when the recipient is looking at the same item.
  const scope = control.closest(".jn-card")?.dataset.id
    ?? control.closest(".jn-context-menu")?.dataset.laserContext
    ?? (control.closest(".jn-note-controls") ? [
      ...(board?.editingNoteId ? [board.editingNoteId] : board?.getSelectedNoteIds() ?? [])
    ].sort() : null)
    ?? (control.closest(".jn-floating-toolbar, .jn-floating-popover") ? board?.selectedLinkId ?? "pen" : null);
  const key = JSON.stringify([scope, identity]);
  return key.length <= 512 ? key : null;
}

function controlAtKey(surface, board, key) {
  let match = null;
  for (const control of surface.querySelectorAll(CONTROLS)) {
    if (controlKey(control, surface, board) !== key || !visible(control)) continue;
    if (match) return null;
    match = control;
  }
  return match;
}

function sameTarget(a, b) {
  return a === b || (a && b && a.kind === b.kind
    && (a.kind === "control" ? a.key === b.key : a.x === b.x && a.y === b.y && a.noteId === b.noteId));
}

function userColor(user) {
  const color = String(user.color ?? "");
  return /^#[\da-f]{6}$/i.test(color) ? color : "#e26868";
}

function boardAtPoint(board, point) {
  const boards = board?.layout?.subBoards;
  if (!boards || !point) return null;
  let match = null;
  let area = Infinity;
  for (const [id, candidate] of Object.entries(boards)) {
    if (!containsPoint(candidate, point)) continue;
    const size = candidate.width * candidate.height;
    if (size < area) {
      match = id;
      area = size;
    }
  }
  return match;
}

function trailRuns(points) {
  const runs = [];
  let run = [];
  for (const point of points) {
    if (point.start && run.length) {
      runs.push(run);
      run = [];
    }
    run.push(point);
  }
  if (run.length) runs.push(run);
  return runs;
}

function block(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

export function createLaserController(host) {
  let root, surface, board, view, win, handlers, hook, layer, frame;
  let frameLayer = null;
  const controlFrames = new Map();
  let armed = false;
  let pointer = null;
  let suppressClick = false;
  let lastSent = null;
  let sentAt = -Infinity;
  const pointers = new Map();
  const highlighted = new Set();

  function schedule() {
    if (frame == null && win) frame = win.requestAnimationFrame(render);
  }

  function update(user, target, element = null) {
    let state = pointers.get(user.id);
    if (!state && !target && !element) return;
    if (!state) {
      state = { points: [], target: null, color: userColor(user) };
      pointers.set(user.id, state);
    }
    const now = win.performance.now();
    const previous = state.target;
    if (target?.kind === "board" && (previous?.kind !== "board" || previous.x !== target.x || previous.y !== target.y)) {
      if (state.points.length >= MAX_TRAIL_POINTS) state.points.shift();
      state.points.push({ x: target.x, y: target.y, at: now, start: previous?.kind !== "board" });
    }
    state.target = target;
    state.element = element;
    state.updated = now;
  }

  function sample(now, immediate = false) {
    const { x, y } = pointer;
    const hit = surface.ownerDocument.elementFromPoint(x, y);
    let target = null;
    let element = null;
    if (hit && surface.contains(hit)) {
      const control = hit.closest(CONTROLS);
      if (control && !control.closest(".jn-note-body") && visible(control)) {
        const key = controlKey(control, surface, board);
        element = control;
        if (key && controlAtKey(surface, board, key) === control) target = { kind: "control", key };
      } else if (board?.root.contains(hit) && !hit.closest(CANVAS_CHROME)) {
        const card = cardAtPointer(board, { target: hit, clientX: x, clientY: y });
        target = { kind: "board", ...board.viewport.toWorld(x, y), noteId: card?.dataset.id ?? null };
      }
    }

    update(game.user, target, element);
    if (view === "shared" && (immediate || now - sentAt >= SEND_INTERVAL_MS)
      && (!sameTarget(target, lastSent) || (target && now - sentAt >= KEEPALIVE_MS))) {
      sendLaser(target);
      lastSent = target;
      sentAt = now;
    }
  }

  function end() {
    if (!pointer) return;
    pointer = null;
    if (lastSent) sendLaser(null);
    lastSent = null;
    sentAt = -Infinity;
    update(game.user, null);
    schedule();
  }

  function setArmed(active) {
    const activating = active && !armed;
    if (active) {
      host._topbar?.prepareTool?.(board, 'laser');
      board?.visualBoards?.deactivate();
      board?.cancelNotePlacement?.();
      board?.deactivatePinTool?.();
      board?.cancelLinkTool?.();
      board?.input?.cancelPinInteraction();
    }
    armed = active;
    if (!active) end();
    if (activating) board?.root?.focus?.({ preventScroll: true });
    surface?.classList.toggle("jn-laser-armed", active);
    const button = surface?.querySelector(LASER_BUTTON);
    button?.classList.toggle("on", active);
    button?.setAttribute("aria-pressed", String(active));
  }

  function addHighlight(targets, element, color) {
    if (!visible(element) || !surface.contains(element)) return;
    if (!targets.has(element)) targets.set(element, []);
    targets.get(element).push(color);
  }

  function highlight(state, targets) {
    const target = state.target;
    if (state.element) {
      addHighlight(targets, state.element, state.color);
      return;
    }
    if (target?.kind === "control") {
      addHighlight(targets, controlAtKey(surface, board, target.key), state.color);
      return;
    }
    if (target?.kind !== "board") return;
    if (target.noteId) {
      addHighlight(targets, board?.cardEls.get(target.noteId), state.color);
      return;
    }
    const boardId = boardAtPoint(board, target);
    if (!boardId) return;
    const element = board?.visualBoards?.elements?.get(boardId)
      ?? [...(surface?.querySelectorAll?.(".jn-visual-board") ?? [])]
        .find(el => el.dataset.boardId === boardId);
    const name = board?.visualBoards?.nameEls?.get(boardId)
      ?? [...(surface?.querySelectorAll?.(".jn-board-name") ?? [])]
        .find(el => el.dataset.boardId === boardId);
    addHighlight(targets, element, state.color);
    addHighlight(targets, name, state.color);
  }

  function ensureFrameLayer() {
    const doc = root?.ownerDocument ?? surface?.ownerDocument;
    if (!doc?.body) return null;
    if (!frameLayer?.isConnected) {
      frameLayer = doc.createElement("div");
      frameLayer.className = "jn-laser-frames";
      frameLayer.setAttribute("aria-hidden", "true");
      frameLayer.style.cssText = "position:fixed;inset:0;z-index:2147483000;pointer-events:none;";
      doc.body.append(frameLayer);
    }
    return frameLayer;
  }

  function removeControlFrame(element) {
    const frameEl = controlFrames.get(element);
    if (frameEl) frameEl.remove();
    controlFrames.delete(element);
  }

  function clearControlFrames() {
    for (const frameEl of controlFrames.values()) frameEl.remove();
    controlFrames.clear();
    frameLayer?.remove();
    frameLayer = null;
  }

  function syncControlFrame(element, colors, layer) {
    let frameEl = controlFrames.get(element);
    if (!frameEl) {
      frameEl = element.ownerDocument.createElement("div");
      frameEl.className = "jn-laser-frame";
      frameEl.setAttribute("aria-hidden", "true");
      frameEl.style.cssText = "position:fixed;box-sizing:border-box;pointer-events:none;";
      layer.append(frameEl);
      controlFrames.set(element, frameEl);
    }
    const rect = element.getBoundingClientRect?.();
    if (!rect) return;
    const style = win?.getComputedStyle?.(element);
    const radius = style?.borderRadius || style?.getPropertyValue?.("border-top-left-radius") || "7px";
    const rings = [...new Set(colors)].map((color, i) => {
      const width = 5 + i * 3;
      return `0 0 0 ${width}px ${color}`;
    });
    frameEl.style.left = `${rect.left}px`;
    frameEl.style.top = `${rect.top}px`;
    frameEl.style.width = `${rect.width}px`;
    frameEl.style.height = `${rect.height}px`;
    frameEl.style.borderRadius = radius;
    frameEl.style.boxShadow = rings.join(", ");
  }

  function applyHighlights(targets) {
    for (const element of highlighted) {
      if (targets.has(element)) continue;
      element.classList.remove("jn-laser-highlight");
      element.style.removeProperty("--jn-laser-rings");
      highlighted.delete(element);
      removeControlFrame(element);
    }
    let layer = null;
    for (const [element, colors] of targets) {
      const scale = element.closest(".jn-world") ? board.view.k : 1;
      const rings = [...new Set(colors)].map((color, i) => {
        const width = 5 + i * 3;
        return `0 0 0 ${width / scale}px ${color}`;
      });
      element.style.setProperty("--jn-laser-rings", rings.join(", "));
      element.classList.add("jn-laser-highlight");
      highlighted.add(element);
      if (element.matches?.(CONTROLS)) {
        // Draw control highlights in a fixed overlay so panel/rail overflow cannot clip the frame.
        layer ??= ensureFrameLayer();
        if (layer) syncControlFrame(element, colors, layer);
      } else {
        removeControlFrame(element);
      }
    }
    for (const element of [...controlFrames.keys()]) {
      if (!targets.has(element) || !element.isConnected) removeControlFrame(element);
    }
    if (!controlFrames.size && frameLayer) {
      frameLayer.remove();
      frameLayer = null;
    }
  }

  function boardLayer() {
    if (!board?.root.isConnected) return null;
    if (!layer) {
      layer = surface.ownerDocument.createElement("canvas");
      layer.className = "jn-laser-layer";
      layer.setAttribute("aria-hidden", "true");
      board.root.append(layer);
    }
    const { clientWidth, clientHeight } = board.root;
    if (!clientWidth || !clientHeight) return null;
    const ratio = Math.min(win.devicePixelRatio || 1, 2);
    const width = Math.round(clientWidth * ratio);
    const height = Math.round(clientHeight * ratio);
    if (layer.width !== width) layer.width = width;
    if (layer.height !== height) layer.height = height;
    const ctx = layer.getContext("2d");
    if (!ctx) return null;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, clientWidth, clientHeight);
    return ctx;
  }

  function paint(ctx, state, now) {
    const { x, y, k } = board.view;
    ctx.strokeStyle = state.color;
    ctx.lineWidth = 3;
    ctx.lineCap = "butt";
    const alpha = at => Math.max(0, 0.8 * (1 - (now - at) / TRAIL_MS));
    const screen = point => ({ x: x + point.x * k, y: y + point.y * k, at: point.at });
    for (const run of trailRuns(state.points)) {
      const points = run.map(screen);
      if (points.length < 2) continue;
      if (points.length === 2) {
        ctx.globalAlpha = alpha(points[1].at);
        ctx.beginPath();
        ctx.moveTo(points[0].x, points[0].y);
        ctx.lineTo(points[1].x, points[1].y);
        ctx.stroke();
        continue;
      }
      let start = points[0];
      for (let i = 1; i < points.length - 1; i++) {
        const control = points[i];
        const next = points[i + 1];
        const end = { x: (control.x + next.x) / 2, y: (control.y + next.y) / 2 };
        ctx.globalAlpha = alpha(control.at);
        ctx.beginPath();
        ctx.moveTo(start.x, start.y);
        ctx.quadraticCurveTo(control.x, control.y, end.x, end.y);
        ctx.stroke();
        start = end;
      }
      const last = points.at(-1);
      ctx.globalAlpha = alpha(last.at);
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(last.x, last.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  function render(now) {
    frame = null;
    if (!surface?.isConnected) return;
    if (pointer) sample(now);
    const targets = new Map();
    let ctx;
    for (const [id, state] of pointers) {
      if (id !== game.user.id && now - state.updated > REMOTE_TIMEOUT_MS) state.target = null;
      state.points = state.points.filter(point => now - point.at < TRAIL_MS);
      if (state.target || state.element) highlight(state, targets);
      if (state.points.length || state.target?.kind === "board") {
        if (ctx === undefined) ctx = boardLayer();
        if (ctx) paint(ctx, state, now);
      } else if (!state.target && !state.element) pointers.delete(id);
    }
    if (ctx === undefined && layer) {
      layer.remove();
      layer = null;
    }
    applyHighlights(targets);
    if (pointer || pointers.size) schedule();
  }

  function reset() {
    setArmed(false);
    pointers.clear();
    applyHighlights(new Map());
    clearControlFrames();
    layer?.remove();
    layer = null;
    if (frame != null) win.cancelAnimationFrame(frame);
    frame = null;
  }

  function bind(nextRoot) {
    const nextSurface = nextRoot.querySelector(".journalinator-root");
    const nextView = host._currentView();
    const canvas = nextView === "shared" ? host._sharedCanvas() : host._privateWorkspace().canvas;
    const nextBoard = nextSurface?.contains(canvas.root) ? canvas : null;
    if (root && root !== nextRoot) dispose();
    if (surface && (view !== nextView || board !== nextBoard)) reset();
    surface = nextSurface;
    board = nextBoard;
    view = nextView;
    setArmed(armed && !!surface?.querySelector(LASER_BUTTON));
    if (root) return;

    root = nextRoot;
    win = root.ownerDocument.defaultView;
    handlers = new win.AbortController();
    const listen = (element, type, listener) => element.addEventListener(type, listener, {
      capture: true, signal: handlers.signal
    });
    listen(win, "pointerdown", event => {
      if (event.button !== 0 || !event.isPrimary) return;
      suppressClick = false;
      if (armed && surface?.contains(event.target)
          && event.target.closest('.journalinator-toolrail') && !event.target.closest(LASER_BUTTON)) {
        setArmed(false);
        return;
      }
      if (!armed || !surface?.contains(event.target) || event.target.closest(LASER_BUTTON)) return;
      if (event.target.closest(".jn-canvas") && (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)) {
        // Leave modifier-assisted canvas gestures available while the laser is armed.
        return;
      }
      suppressClick = true;
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
      block(event);
      sample(win.performance.now(), true);
      schedule();
    });
    listen(win, "pointermove", event => {
      if (!pointer || pointer.id !== event.pointerId) return;
      if (!(event.buttons & 1)) return end();
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      block(event);
    });
    listen(win, "pointerup", event => {
      if (!pointer || pointer.id !== event.pointerId || event.button !== 0) return;
      end();
      block(event);
    });
    listen(win, "pointercancel", event => {
      if (pointer && pointer.id === event.pointerId) end();
    });
    listen(win, "blur", end);
    listen(win, "click", event => {
      if (surface?.contains(event.target) && event.target.closest('.journalinator-toolrail')
          && !event.target.closest(LASER_BUTTON)) {
        suppressClick = false;
        if (armed) setArmed(false);
      }
      if (suppressClick && event.detail > 0) return block(event);
      if (surface?.contains(event.target) && event.target.closest(LASER_BUTTON)) {
        block(event);
        setArmed(!armed);
      }
    });
    listen(win, "dblclick", event => {
      if (suppressClick) block(event);
    });
    listen(win, "keydown", event => {
      if (!armed || event.key !== "Escape" || (!pointer && !root.contains(event.target))) return;
      block(event);
      setArmed(false);
    });
    hook = Hooks.on("journalinatorLaserPointer", (user, target) => {
      if (view !== "shared" || !board?.root.isConnected) return;
      update(user, target);
      schedule();
    });
  }

  function dispose() {
    reset();
    handlers?.abort();
    if (hook != null) Hooks.off("journalinatorLaserPointer", hook);
    hook = null;
    suppressClick = false;
    root = surface = board = win = null;
  }

  return {
    bind, dispose,
    deactivate: () => setArmed(false),
    toggle: () => setArmed(!armed),
    isArmed: () => armed
  };
}
