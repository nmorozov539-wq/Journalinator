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

export function createViewportController(host) {
  function applyTransform() {
    host.world.style.transform = `translate(${host.view.x}px, ${host.view.y}px) scale(${host.view.k})`;
    // Cork tile size is world-anchored: the base size is set once, CSS scales it by zoom, and
    // the tile origin follows pan. That keeps the texture locked to the board instead of
    // drifting or shimmering behind the cards.
    const cork = host.patternSize || 320;
    host.root.style.setProperty("--jn-board-cork-size", `${cork}px`);
    host.root.style.setProperty("--jn-board-zoom", String(host.view.k));
    host.root.style.setProperty("--jn-board-pattern-pos", `${host.view.x}px ${host.view.y}px`);
    host.root.classList.toggle("jn-far-zoom", host.view.k < 0.48);
    host._afterViewTransform();
  }

  function centerOnContent() {
    const positions = Object.values(host.layout.cards ?? {});
    if (!positions.length) return;
    const xs = positions.map(p => p.x), ys = positions.map(p => p.y);
    const x0 = Math.min(...xs), y0 = Math.min(...ys);
    const x1 = Math.max(...xs) + 220, y1 = Math.max(...ys) + 150;
    const rect = host.root.getBoundingClientRect();
    const k = Math.max(0.3, Math.min(1, rect.width / (x1 - x0 + 100), rect.height / (y1 - y0 + 100)));
    host.view.k = k || 1;
    host.view.x = (rect.width - (x1 - x0) * host.view.k) / 2 - x0 * host.view.k;
    host.view.y = (rect.height - (y1 - y0) * host.view.k) / 2 - y0 * host.view.k;
  }

  /**
   * Fits card bounds into the viewport (the "Fit all notes"/"Fit selection" toolbar action).
   *
   * Cards only: links, labels, stamps and thread pins deliberately do not widen the bounds, so a
   * long link cannot zoom the board out past the notes it connects. `ids` narrows the fit to a
   * selection; an empty/omitted value means every live card in `cardEls`. Rotated cards are
   * measured by their world-space AABB, with 60px of breathing room. Fit never magnifies past
   * 1.0 and shares the same 0.3 lower clamp as wheel zoom, so a single card stays readable.
   */
  function fitNotes(ids = null) {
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
    if (!boxes.length) return false;
    const rect = host.root.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return false;

    const padding = 60;
    const x0 = Math.min(...boxes.map(box => box.x)) - padding;
    const y0 = Math.min(...boxes.map(box => box.y)) - padding;
    const x1 = Math.max(...boxes.map(box => box.x + box.w)) + padding;
    const y1 = Math.max(...boxes.map(box => box.y + box.h)) + padding;
    const width = x1 - x0;
    const height = y1 - y0;
    const raw = Math.min(rect.width / width, rect.height / height);
    // The fit action is for locating cards, not for enlarging a lone note to fill the screen.
    host.viewUserInitiated = true;
    host.view.k = Math.min(1, Math.max(0.3, raw));
    host.view.x = (rect.width - width * host.view.k) / 2 - x0 * host.view.k;
    host.view.y = (rect.height - height * host.view.k) / 2 - y0 * host.view.k;
    host.hasCentered = true;
    applyTransform();
    host._syncFloatingToolbar();
    return true;
  }

  function setView(view = {}) {
    const x = Number(view.x), y = Number(view.y), k = Number(view.k ?? view.zoom);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(k) || k <= 0) {
      return { ...host.view };
    }
    host.view = { x, y, k: Math.max(0.1, Math.min(4, k)) };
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
    k = Math.min(2.2, Math.max(0.3, k));
    const rect = host.root.getBoundingClientRect();
    const px = clientX - rect.left, py = clientY - rect.top;
    host.viewUserInitiated = true;
    host.view.x = px - (px - host.view.x) * k / host.view.k;
    host.view.y = py - (py - host.view.y) * k / host.view.k;
    host.view.k = k;
    applyTransform();
    host._syncFloatingToolbar();
  }

  function toWorld(clientX, clientY, rect = null) {
    const bounds = rect ?? host.root.getBoundingClientRect();
    return {
      x: (clientX - bounds.left - host.view.x) / host.view.k,
      y: (clientY - bounds.top - host.view.y) / host.view.k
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
    const rect = host.root.getBoundingClientRect();
    const velocity = edgePanVelocity(host.lastPointer.x, host.lastPointer.y, rect);
    if (!velocity.x && !velocity.y) return;
    host.edgePanFrame = win.requestAnimationFrame(() => edgePanTick());
  }

  function edgePanTick() {
    host.edgePanFrame = null;
    // A detached canvas must never keep scrolling a camera nobody can see.
    if (!host.root.isConnected || !edgePanWanted() || !host.lastPointer) return;
    const rect = host.root.getBoundingClientRect();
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
    applyTransform, centerOnContent, fitNotes, setView, setTheme, toWorld, zoomAt,
    edgePanWanted, startEdgePan, edgePanTick, stopEdgePan
  };
}
