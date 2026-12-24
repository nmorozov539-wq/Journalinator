/**
 * Canvas pin controller.
 *
 * Owns canonical pin projection/art sizing, attached and free board-pin rendering, pin
 * selection and group dragging, pin-link drawing/geometry, pin deletion planning and the
 * pin context/owner helpers that are not part of the pointer gesture state machine.
 *
 * It reads and writes the host's public canvas state (`pinLayer`, `pinInteraction`,
 * `pendingPinDrop`, `pinAliases`, `pinLinkEls`, `pinOverride`, `groupPinOverrides`,
 * `pendingGroupPinMoves`, `groupPinDropTimer`, `pinDragFrame`, `pinDragCancel`,
 * `selectedPinRef`, `selectedPinRefs`, `selectionMode`, `excludeMainPins`, `hoverPinRef`,
 * `snappedPinEl`, `pinSelectionStatus`, `layout`, `notes`, `cardEls`, `linksById`, `readOnly`,
 * `appearance`, `callbacks`, `root`, `view`, `pinLinksSvg`, `selectedLinkId`, `_boxMap`,
 * `_cardBox`, `_cardAnchor`, `_resolveLinkAppearance`, `_canonicalHostMarkup`,
 * `_mountCanonicalLink`, `_cancelPinInteraction`, `_setSelection`, `_warnReadOnly`,
 * `_warnLocked`, `isNoteLocked`, `links`) and calls a small, documented set of host seams.
 */
import {
  ANCHOR_MERGE_TOLERANCE, MAIN_ANCHOR_ID, anchorWorld, isMainAnchor, minorOnEdge,
  validAnchorId
} from "../../anchors.mjs";
import { readBoardPin, routePinRef } from "../../board/pin-merge.mjs";
import { readLinks } from "../../board/link-store.mjs";
import { updateAmberThreads } from "../../appearance/render/amber-art.mjs";
import { boardPinRef, pinRef, resolvePin } from "../../board-pins.mjs";
import { pinnedThreadPath, threadLayerSpecs } from "../../link-thread.mjs";
import { t } from "../../i18n.mjs";
import { layoutMotionPlacementValid, layoutMotionRejectionReason, planLayoutMotion } from "../../visual-boards.mjs";
import { beginLayoutMotionPreview, reconcileLayoutMotion, setMotionInvalidCards } from './motion-preview.mjs';
import { notifyMotionRejection } from './motion-notices.mjs';
import { threadClasses, threadStrokes, threadStyle, updateThreadTails } from "../../thread-render.mjs";
import { resolveAuthorColor, gameUserColor } from "../../author-colors.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

// Pin heads are board objects: their world size stays fixed so they shrink/grow naturally with
// the cards as the board zooms. Only the interaction target is compensated to remain usable on
// screen, and the link magnet follows that same screen-space radius.
export const PIN_WORLD_SIZE = 56;
export const PIN_SCREEN_HIT_SIZE = 20;
export const PIN_SCREEN_HIT_RADIUS = PIN_SCREEN_HIT_SIZE / 2;
export const PIN_APPEARANCE_STYLE = `.jn-canvas .jn-pin.jn-pin-appearance::before {`
  + ` background: none !important; border-color: transparent !important;`
  + ` box-shadow: none !important; }`;

/**
 * Prepare one card's exact rotated rectangle for point containment. The extent values are the
 * exact world-space AABB half-extents of the rotated rectangle, used only as a broadphase.
 */
export function occlusionShape(box) {
  if (!box || !(box.w > 0) || !(box.h > 0)) return null;
  const angle = -(box.rotation ?? 0) * Math.PI / 180;
  const halfW = box.w / 2;
  const halfH = box.h / 2;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    cx: box.x + halfW,
    cy: box.y + halfH,
    halfW,
    halfH,
    cos,
    sin,
    extentX: halfW * Math.abs(cos) + halfH * Math.abs(sin),
    extentY: halfW * Math.abs(sin) + halfH * Math.abs(cos)
  };
}

/** Exact strict rotated-rectangle containment matching the historical occlusion test. */
export function cardCoversPoint(shape, x, y) {
  const dx = x - shape.cx;
  const dy = y - shape.cy;
  if (Math.abs(dx) > shape.extentX || Math.abs(dy) > shape.extentY) return false;
  const localX = dx * shape.cos - dy * shape.sin;
  const localY = dx * shape.sin + dy * shape.cos;
  return Math.abs(localX) < shape.halfW && Math.abs(localY) < shape.halfH;
}

/**
 * Hash-cell broadphase for pin occlusion. Only occupied cells are stored and each card is
 * capped to a small number of cells (large cards go to one always-checked overflow list), so
 * sparse or huge boards never allocate or iterate a dense grid. Cards stay rank-ascending in
 * every bucket, letting a query stop as soon as it drops to or below the pin owner's z rank.
 */
export function createOcclusionIndex(cards) {
  const MAX_CELLS_PER_CARD = 16;
  const shapes = [];
  for (const card of cards ?? []) {
    const shape = occlusionShape(card?.box);
    if (!shape) continue;
    const rank = Number(card.rank);
    shapes.push({ id: card.id, rank: Number.isFinite(rank) ? rank : 0, ...shape });
  }
  shapes.sort((left, right) => left.rank - right.rank);
  let cellSize = 256;
  if (shapes.length) {
    const average = shapes.reduce((sum, shape) =>
      sum + Math.max(shape.extentX * 2, shape.extentY * 2), 0) / shapes.length;
    cellSize = Math.min(512, Math.max(64, Math.round(average || 256)));
  }
  const grid = new Map();
  const overflow = [];
  const cellKey = (gx, gy) => `${gx},${gy}`;
  for (const shape of shapes) {
    const gx0 = Math.floor((shape.cx - shape.extentX) / cellSize);
    const gx1 = Math.floor((shape.cx + shape.extentX) / cellSize);
    const gy0 = Math.floor((shape.cy - shape.extentY) / cellSize);
    const gy1 = Math.floor((shape.cy + shape.extentY) / cellSize);
    // Extreme / non-integer coordinates can round to numbers where ++ no longer advances.
    // Keep those cards in the always-checked overflow list instead of entering a stuck loop.
    if (!Number.isSafeInteger(gx0) || !Number.isSafeInteger(gx1)
        || !Number.isSafeInteger(gy0) || !Number.isSafeInteger(gy1)) {
      overflow.push(shape);
      continue;
    }
    const cells = (gx1 - gx0 + 1) * (gy1 - gy0 + 1);
    if (!Number.isFinite(cells) || cells <= 0 || cells > MAX_CELLS_PER_CARD) {
      overflow.push(shape);
      continue;
    }
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const key = cellKey(gx, gy);
        const bucket = grid.get(key);
        if (bucket) bucket.push(shape);
        else grid.set(key, [shape]);
      }
    }
  }
  function candidatesAt(x, y, minRank = -Infinity) {
    const out = [];
    const visit = list => {
      if (!list) return;
      for (let index = list.length - 1; index >= 0; index--) {
        const shape = list[index];
        if (shape.rank <= minRank) break;
        if (Math.abs(x - shape.cx) > shape.extentX
            || Math.abs(y - shape.cy) > shape.extentY) continue;
        out.push(shape);
      }
    };
    visit(overflow);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const gx = Math.floor(x / cellSize);
      const gy = Math.floor(y / cellSize);
      if (Number.isSafeInteger(gx) && Number.isSafeInteger(gy)) {
        visit(grid.get(cellKey(gx, gy)));
      }
    }
    return out;
  }
  return { cellSize, size: shapes.length, candidatesAt };
}

export function createPinController(host) {
  // Stable node caches: a document refresh reconciles by id and only rebuilds/updates what
  // actually changed. Keeping identity also preserves hover/focus hit targets and drag state.
  const boardPinEls = new Map(); // pinId -> { el, artKey }
  // Keyed by the card DOM element so removing a card drops its tracked pin array with the node.
  const cardPinEls = new WeakMap(); // card element -> attached pin elements
  const pinLinkNodes = new Map(); // pinLinkId -> { group, signature, entry }

  /** Pins are an experimental world feature; an unset legacy setting still means enabled. */
  function pinsOn() {
    if (typeof host.pinsEnabled === "boolean") return host.pinsEnabled;
    try {
      return game.settings?.get?.("fvtt-journalinator", "pinsEnabled") !== false;
    } catch {
      return true;
    }
  }

  // --- Canonical pin appearance ---------------------------------------------------------------
  // The host resolves one PinSettings value per pin. Resolved art size/attachment stay
  // authoritative; the logical point (and therefore every anchor, pin reference and link
  // endpoint) never moves. Without callbacks/facade every pin keeps its existing CSS look.

  function pinRenderer() {
    const render = host.appearance?.renderers?.renderPin;
    return typeof render === "function" ? render : null;
  }

  function resolveAppearance(context) {
    const resolve = host.callbacks?.resolvePinAppearance;
    if (typeof resolve !== "function" || !pinRenderer()) return null;
    try {
      const value = resolve(context);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function resolveDefault() {
    const resolve = host.callbacks?.resolvePinDefault;
    if (typeof resolve !== "function" || !pinRenderer()) return null;
    try {
      const value = resolve();
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function renderCanonicalPin(appearance, point) {
    const render = pinRenderer();
    if (!render || !appearance) return null;
    try {
      return render({
        appearance,
        point: { x: point.x, y: point.y },
        zoom: host.view.k || 1,
        document: host.root.ownerDocument
      });
    } catch {
      return null;
    }
  }

  /** Paint a fresh drag image from the source appearance; never reuse SVG definition ids. */
  function createDragGhost(ref) {
    const source=[...host.pinLayer.querySelectorAll('[data-pin-ref]')]
      .find(pin=>pin.dataset.pinRef===ref);
    const ghost=host.root.ownerDocument.createElement('button');
    ghost.type='button';
    ghost.className=source?.className ?? 'jn-pin jn-pin-main jn-pin-style-enamel';
    ghost.classList.remove('jn-pin-selected','jn-pin-snap','jn-pin-merge-target','jn-pin-appearance');
    ghost.classList.add('jn-board-pin-control','jn-moving-pin');
    ghost.style.cssText=source?.style.cssText ?? '';
    ghost.style.visibility='';
    ghost.style.pointerEvents='none';
    ghost.setAttribute('aria-hidden','true');
    ghost.tabIndex=-1;
    const context=contextForElement(source);
    const appearance=context ? resolveAppearance(context) : null;
    if (appearance) applyCanonicalPin(ghost,appearance,{x:0,y:0});
    return ghost;
  }

  /**
   * Replace the legacy CSS head with the renderer's detached SVG. The button remains centered
   * on the logical point and owns the hit target; the art is a pointer-transparent child placed
   * by the definition's normalized attachment.
   */
  function applyCanonicalPin(pin, appearance, point) {
    const result = renderCanonicalPin(appearance, point);
    if (!result?.fragment || !result.artBox || !result.hitBox) return false;
    const doc = host.root.ownerDocument;
    const art = doc.createElementNS(SVG_NS, "svg");
    const artBox = result.artBox;
    art.setAttribute("class", "jn-pin-appearance-art");
    art.setAttribute("aria-hidden", "true");
    art.setAttribute("focusable", "false");
    art.setAttribute("viewBox", `${artBox.x} ${artBox.y} ${artBox.width} ${artBox.height}`);
    art.setAttribute("width", String(artBox.width));
    art.setAttribute("height", String(artBox.height));
    art.style.position = "absolute";
    art.style.overflow = "visible";
    art.style.pointerEvents = "none";
    art.style.width = `${artBox.width}px`;
    art.style.height = `${artBox.height}px`;
    art.append(result.fragment);

    pin.classList.add("jn-pin-appearance");
    if(appearance.playerColor) pin.style.setProperty('--jn-pin-color',appearance.playerColor);
    pin.dataset.pinDefinition = String(appearance.definitionId ?? "");
    pin.dataset.pinDefinitionId = String(appearance.definitionId ?? "");
    pin.dataset.pinPlayerId = appearance.playerId == null ? "" : String(appearance.playerId);
    pin.dataset.pinArtExtent = String(Math.min(artBox.width, artBox.height));
    pin.style.setProperty('--jn-pin-overview-size',`${Math.min(artBox.width,artBox.height)}px`);
    pin.dataset.pinArtOffsetX = String(artBox.x - point.x);
    pin.dataset.pinArtOffsetY = String(artBox.y - point.y);
    pin.append(art);
    sizeCanonicalPin(pin, result.hitBox.width, result.hitBox.height);
    return true;
  }

  function sizeCanonicalPin(pin, width, height) {
    pin.style.width = `${width}px`;
    pin.style.height = `${height}px`;
    pin.style.minWidth = "0";
    pin.style.minHeight = "0";
    const art = pin.querySelector(".jn-pin-appearance-art");
    if (!art) return;
    const offsetX = Number(pin.dataset.pinArtOffsetX) || 0;
    const offsetY = Number(pin.dataset.pinArtOffsetY) || 0;
    art.style.left = `${width / 2 + offsetX}px`;
    art.style.top = `${height / 2 + offsetY}px`;
  }

  /** Refresh only the zoom-dependent hit target; art size/position stay definition-authored. */
  function syncCanonicalSizes() {
    const k = host.view.k || 1;
    for (const pin of host.pinLayer.querySelectorAll(".jn-pin-appearance")) {
      const extent = Number(pin.dataset.pinArtExtent);
      if (!Number.isFinite(extent)) continue;
      const size = Math.max(PIN_SCREEN_HIT_SIZE / k, extent);
      sizeCanonicalPin(pin, size, size);
    }
  }

  function contextForElement(pin) {
    const ref = pin?.dataset?.pinRef ?? "";
    if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      const noteId = split > 2 ? ref.slice(2, split) : "";
      const anchorId = split > 2 ? ref.slice(split + 1) : "";
      if (!noteId || !anchorId) return null;
      return { attached: true, noteId, anchorId };
    }
    if (ref.startsWith("p:")) {
      const pinId = ref.slice(2);
      return { attached: false, pinId, noteId: host.layout.pins?.[pinId]?.noteId ?? "" };
    }
    return null;
  }

  /**
   * Paper pins live outside `.jn-card-main`, so the torn clip-path, paper glow and selection
   * outline never hide their hit areas. They are positioned in normalized card coordinates and
   * therefore rotate/resize with the card without any per-frame JavaScript.
   */
  function renderCardPins(el, note, cardData, attachment) {
    const previous = cardPinEls.get(el);
    if (previous) {
      for (const pin of previous) pin.remove();
      cardPinEls.delete(el);
    }
    const anchors = cardData?.anchors && typeof cardData.anchors === "object" ? cardData.anchors : {};
    const enabled = pinsOn();
    el.classList.toggle("jn-pins-disabled", !enabled);
    el.dataset.pinStyle = attachment.pinStyle || "default";
    if (!enabled) {
      return;
    }
    // Do not measure an anchor-less card here: tests and startup can bind late, and caching a
    // placeholder height before the card is laid out would place every later pin incorrectly.
    if (!Object.keys(anchors).length) return;
    const box = host._cardBox(note._id);
    const candidates = [];
    for (const [anchorId, anchor] of Object.entries(anchors)) {
      if (!validAnchorId(anchorId)) continue;
      if (!anchor || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) continue;
      const main = isMainAnchor(anchor);
      if (main && !attachment.mainPinEnabled) continue;
      const world = anchorWorld(box, { ...anchor, x: anchor.x, y: anchor.y, kind: main ? "main" : "minor" });
      if (!world) continue;
      candidates.push({ anchorId, anchor, main, world });
    }
    // A main pin wins over any coincident legacy anchor; otherwise the lexicographically first id
    // is canonical. Old boards can still contain several anchors at one physical point, so the
    // renderer paints one pin immediately instead of showing a stack until the next data cleanup.
    candidates.sort((left, right) =>
      Number(right.main) - Number(left.main) || left.anchorId.localeCompare(right.anchorId));
    const rendered = [];
    const styleKey = attachment.pinStyle || "default";
    const style = styleKey === "default" ? "enamel" : styleKey;
    const pins = [];
    for (const candidate of candidates) {
      const canonical = rendered.find(entry => Math.hypot(
        entry.world.x - candidate.world.x, entry.world.y - candidate.world.y) <= ANCHOR_MERGE_TOLERANCE);
      if (canonical) {
        host.pinAliases.set(`${note._id}\u0000${candidate.anchorId}`, canonical.anchorId);
        continue;
      }
      rendered.push(candidate);
      const { anchorId, anchor, main, world } = candidate;
      const pin = document.createElement("button");
      pin.type = "button";
      // There is one pin type: every attachment pin uses the same main-pin visual, including
      // anchors stored internally as `minor`. Anchor kind still drives behaviour, never styling.
      pin.className = `jn-pin jn-pin-main jn-pin-style-${style}`
        + (styleKey === "default" ? " jn-pin-style-default" : "");
      pin.dataset.noteId = note._id;
      pin.dataset.anchorId = anchorId;
      pin.dataset.pinRef = pinRef(note._id, anchorId);
      if (host.pinInteraction?.mode === "move" && host.pinInteraction.sourceRef === pin.dataset.pinRef
          || host.pendingPinDrop?.ref === pin.dataset.pinRef) {
        pin.style.visibility = "hidden";
      }
      pin.dataset.anchorKind = main ? "main" : "minor";
      pin.dataset.pinStyle = style;
      pin.dataset.pinStyleKey = styleKey;
      if (anchor.createdBy || note.system.authorId) {
        const creator = game.users?.get?.(anchor.createdBy || note.system.authorId);
        if (creator?.color) pin.style.setProperty("--jn-pin-color", creator.color);
      }
      pin.style.left = `${world.x}px`;
      pin.style.top = `${world.y}px`;
      const base = t(main ? "JN.Pin.Main" : "JN.Pin.Minor");
      pin.setAttribute("aria-label", base);
      const pinAppearance = resolveAppearance({
        attached: true, noteId: note._id, anchorId
      });
      if (pinAppearance) applyCanonicalPin(pin, pinAppearance, world);
      pins.push(pin);
    }
    if (pins.length) {
      host.pinLayer.append(...pins);
      cardPinEls.set(el, pins);
    }
  }

  function renderBoardPins() {
    const desired = new Set();
    for (const [id, data] of Object.entries(host.layout.pins ?? {})) {
      const owner = data.noteId ? host.cardEls.get(data.noteId) : null;
      if (data.noteId && !owner) {
        const stale = boardPinEls.get(id);
        if (stale) { stale.el.remove(); boardPinEls.delete(id); }
        continue;
      }
      desired.add(id);
      const world = owner ? anchorWorld(host._cardBox(data.noteId), { x: data.x, y: data.y }) : data;
      const creator = game.users?.get?.(data.createdBy || host.notesById.get(data.noteId)?.system?.authorId);
      const canonical = resolveAppearance({ attached: false, pinId: id });
      const hidden = (host.pinInteraction?.mode === "move"
          && host.pinInteraction.sourceRef === boardPinRef(id))
        || host.pendingPinDrop?.ref === boardPinRef(id);
      const artKey = JSON.stringify({ color: creator?.color ?? "", canonical });
      let record = boardPinEls.get(id);
      if (!record) {
        const pin = document.createElement("button");
        pin.type = "button";
        pin.className = "jn-pin jn-pin-main jn-pin-style-enamel jn-board-pin-control";
        pin.dataset.pinRef = boardPinRef(id);
        pin.setAttribute("aria-label", t("JN.Pin.Minor"));
        host.pinLayer.append(pin);
        record = { el: pin, artKey: null };
        boardPinEls.set(id, record);
      }
      const pin = record.el;
      const visibility = hidden ? "hidden" : "";
      if (pin.style.visibility !== visibility) pin.style.visibility = visibility;
      const noteId = data.noteId ?? "";
      if (pin.dataset.noteId !== noteId) pin.dataset.noteId = noteId;
      if (record.artKey === artKey) continue;
      record.artKey = null;
      pin.querySelector(".jn-pin-appearance-art")?.remove();
      pin.classList.remove("jn-pin-appearance");
      for (const key of ["pinDefinition", "pinDefinitionId", "pinPlayerId", "pinArtExtent",
        "pinArtOffsetX", "pinArtOffsetY"]) delete pin.dataset[key];
      for (const prop of ["width", "height", "min-width", "min-height", "--jn-pin-overview-size"]) {
        pin.style.removeProperty(prop);
      }
      if (creator?.color) pin.style.setProperty("--jn-pin-color", String(creator.color));
      else pin.style.removeProperty("--jn-pin-color");
      if (!canonical || applyCanonicalPin(pin, canonical, world)) record.artKey = artKey;
    }
    for (const [id, record] of [...boardPinEls]) {
      if (desired.has(id)) continue;
      record.el.remove();
      boardPinEls.delete(id);
    }
  }

  /** All selected pin refs, attached (`n:`) and free/board (`p:`), in stable order. */
  function selectionRefs() {
    const refs = new Set(host.selectedPinRefs);
    if (host.selectedPinRef) refs.add(host.selectedPinRef);
    return [...refs].filter(ref => point(ref));
  }

  function isMainRef(ref) {
    if (typeof ref !== "string" || !ref.startsWith("n:")) return false;
    const split = ref.indexOf(":", 2);
    if (split < 0) return false;
    const anchorId = ref.slice(split + 1);
    return anchorId === MAIN_ANCHOR_ID
      || isMainAnchor(host.layout.cards?.[ref.slice(2, split)]?.anchors?.[anchorId]);
  }

  function setSelection(refs, primary = null) {
    host.selectedPinRefs = new Set([...new Set(refs)].filter(ref => point(ref)));
    host.selectedPinRef = primary && host.selectedPinRefs.has(primary) ? primary : null;
    syncSelection();
  }

  /** Selected pins get a persistent ring and an accessible label explaining the delete keys. */
  function syncSelection() {
    const pins = host.pinLayer.querySelectorAll("[data-pin-ref]");
    const valid = new Set([...pins].map(pin => pin.dataset.pinRef));
    if (host.selectedPinRef && !valid.has(host.selectedPinRef)) host.selectedPinRef = null;
    // A hovered pin that a render removed must not keep owning Delete/Backspace through a stale
    // ref; otherwise the next press is swallowed as an empty no-op.
    if (host.hoverPinRef && !valid.has(host.hoverPinRef)) host.hoverPinRef = null;
    for (const ref of host.selectedPinRefs) {
      if (!valid.has(ref)) host.selectedPinRefs.delete(ref);
    }
    const selected = new Set(host.selectedPinRefs);
    if (host.selectedPinRef) selected.add(host.selectedPinRef);
    for (const pin of pins) {
      const isSelected = selected.has(pin.dataset.pinRef);
      const main = pin.dataset.anchorKind === "main";
      const label = isSelected
        ? t(main ? "JN.Pin.SelectedMain" : "JN.Pin.SelectedMinor")
        : t(main ? "JN.Pin.Main" : "JN.Pin.Minor");
      pin.classList.toggle("jn-pin-selected", isSelected);
      pin.setAttribute("aria-label", label);
      if (isSelected) pin.setAttribute("title", label);
      else pin.removeAttribute("title");
    }
    const status = host.pinSelectionStatus;
    if (status) {
      const count = [...selected].filter(ref => valid.has(ref)).length;
      status.hidden = host.selectionMode !== "pins" || count === 0;
      if (!status.hidden) status.textContent = t("JN.Pin.SelectionCount", { count });
    }
  }

  function setSelected(ref) {
    host.selectedPinRef = ref ?? null;
    if (ref) host.selectedPinRefs.clear();
    if (host.pinPopover?.mode === "pin" && ref && host.pinPopover.ref !== ref) {
      host.pinPopoverController.close();
    }
    syncSelection();
  }

  function clearSelection() {
    host.selectedPinRef = null;
    host.selectedPinRefs.clear();
    syncSelection();
  }

  /** Pins-only click: replace the selection, or add/remove one ref with Ctrl/Cmd. */
  function applyClick(ref, additive) {
    if (!ref || !point(ref)) return;
    // Excluded mains are not selectable through either click or box selection.
    if (host.selectionMode === "pins" && host.excludeMainPins && isMainRef(ref)) return;
    if (additive) {
      const refs = new Set(selectionRefs());
      if (refs.has(ref)) refs.delete(ref); else refs.add(ref);
      const list = [...refs];
      host._setSelection([], null, [], list);
      setSelection(list, refs.has(ref) ? ref : (list[0] ?? null));
      return;
    }
    host._setSelection([], null, [], [ref]);
    setSelection([ref], ref);
  }

  /**
   * Unique affected owners and free pins for a pin group drag. Two pins on one note contribute
   * that note once; free board pins move by the same world delta independently.
   */
  function groupOrigins(refs) {
    const origins = new Map();
    const freeOrigins = new Map();
    const ownerIds = new Set();
    for (const ref of refs) {
      const point_ = point(ref);
      if (!point_) continue;
      const noteId = ownerNoteId(ref);
      if (noteId && host.cardEls.has(noteId)) ownerIds.add(noteId);
      else if (ref.startsWith("p:")) freeOrigins.set(ref, { x: point_.x, y: point_.y,
        boardId: host.layout.pins?.[ref.slice(2)]?.boardId ?? null });
    }
    for (const noteId of ownerIds) {
      const box = host._cardBox(noteId);
      const stored = host.layout.cards?.[noteId] ?? {};
      origins.set(noteId, {
        x: box.x,
        y: box.y,
        storedX: Number.isFinite(stored.x) ? stored.x : box.x,
        storedY: Number.isFinite(stored.y) ? stored.y : box.y,
        boardId: stored.boardId ?? null,
        origin: stored.autoSizeOrigin ? { ...stored.autoSizeOrigin } : null
      });
    }
    const locked = host.readOnly || [...ownerIds].some(id => host.isNoteLocked(id));
    return { origins, freeOrigins, ownerIds, locked };
  }

  function selectionDrag(ref, ev) {
    const additive = ev.ctrlKey || ev.metaKey;
    const current = selectionRefs();
    const refs = additive
      ? [...new Set([...current, ref])]
      : (current.includes(ref) ? current : [ref]);
    const plan = groupOrigins(refs);
    return {
      type: "pin-selection",
      ref,
      refs,
      additive,
      sx: ev.clientX,
      sy: ev.clientY,
      moved: 0,
      ...plan
    };
  }

  function groupMotions(drag, dx, dy) {
    const motions = [];
    for (const [id, origin] of drag.origins) {
      motions.push({ kind: 'cards', id, x: origin.storedX + dx, y: origin.storedY + dy,
        expected: { x: origin.storedX, y: origin.storedY,
          boardId: origin.boardId, origin: origin.origin } });
    }
    for (const [ref, origin] of drag.freeOrigins) {
      motions.push({ kind: 'pins', id: ref.slice(2), x: origin.x + dx, y: origin.y + dy,
        expected: { x: origin.x, y: origin.y, boardId: origin.boardId } });
    }
    return motions;
  }

  function previewGroupDrag(drag, ev) {
    if (!drag || drag.locked) return;
    const dx = (ev.clientX - drag.sx) / host.view.k;
    const dy = (ev.clientY - drag.sy) / host.view.k;
    for (const [id, origin] of drag.origins) {
      const el = host.cardEls.get(id);
      if (!el) continue;
      el.style.left = `${origin.x + dx}px`;
      el.style.top = `${origin.y + dy}px`;
    }
    if (drag.freeOrigins.size) {
      host.groupPinOverrides = new Map([...drag.freeOrigins].map(([ref, origin]) => [
        ref, { x: origin.x + dx, y: origin.y + dy, nx: 0, ny: 0, movable: true }
      ]));
    }
    setMotionInvalidCards(host, [...drag.origins.keys()],
      !layoutMotionPlacementValid(host.layout, groupMotions(drag, dx, dy)));
    host.links.queueLinkDraw();
  }

  function restoreGroupDrag(drag) {
    if (!drag) return;
    setMotionInvalidCards(host, [...drag.origins.keys()], false);
    const changed=[];
    for (const [id,start] of drag.origins) {
      const current=host.layout.cards?.[id],el=host.cardEls.get(id);
      if (current?.x!==start.storedX || current?.y!==start.storedY
          || (current?.boardId ?? null)!==start.boardId) changed.push({kind:'cards',id});
      else if(el) {el.style.left=`${start.x}px`;el.style.top=`${start.y}px`;}
    }
    for (const [ref,start] of drag.freeOrigins) {
      const id=ref.slice(2),current=host.layout.pins?.[id];
      if (current?.x!==start.x || current?.y!==start.y || (current?.boardId ?? null)!==start.boardId)
        changed.push({kind:'pins',id});
      else host.groupPinOverrides.delete(ref);
    }
    if(changed.length) reconcileLayoutMotion(host,changed,null,{allowActive:true});
    else host.links.flushLinkDraw();
  }

  /**
   * One grouped move: owner notes are written through the canonical card-move batch, then free
   * pins move by the same world delta. Any lock/read-only/refused write restores all previews and
   * reports failure, never a partial success.
   */
  async function commitGroupDrag(drag, ev) {
    if (!drag) return false;
    setMotionInvalidCards(host, [...drag.origins.keys()], false);
    if (host.readOnly) {
      restoreGroupDrag(drag);
      host._warnReadOnly();
      return false;
    }
    if ([...drag.origins.keys()].some(id => host.isNoteLocked(id))) {
      restoreGroupDrag(drag);
      host._warnLocked();
      return false;
    }
    const dx = (ev.clientX - drag.sx) / host.view.k;
    const dy = (ev.clientY - drag.sy) / host.view.k;
    const moves = [];
    for (const [id, origin] of drag.origins) {
      const x = origin.storedX + dx;
      const y = origin.storedY + dy;
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        restoreGroupDrag(drag);
        return false;
      }
      moves.push({ noteId: id, x, y });
    }
    const freeTargets = new Map([...drag.freeOrigins].map(([ref, origin]) => [
      ref, { x: origin.x + dx, y: origin.y + dy }
    ]));
    const motions = moves.map(move => {
      const start = drag.origins.get(move.noteId);
      return { kind: 'cards', id: move.noteId, x: move.x, y: move.y,
        expected: { x: start.storedX, y: start.storedY,
          boardId: start.boardId, origin: start.origin } };
    });
    for (const [ref, target] of freeTargets) {
      const start = drag.freeOrigins.get(ref);
      motions.push({ kind: 'pins', id: ref.slice(2), x: target.x, y: target.y,
        expected: { x: start.x, y: start.y, boardId: start.boardId } });
    }
    if (!planLayoutMotion(host.layout, motions)) {
      setMotionInvalidCards(host, [...drag.origins.keys()], false);
      reconcileLayoutMotion(host,motions,null,{allowActive:true});
      notifyMotionRejection(motions,
        layoutMotionRejectionReason(host.layout, motions) ?? "invalid", "pins");
      return false;
    }
    previewGroupDrag(drag,ev);
    const previewToken=beginLayoutMotionPreview(host,motions);
    try {
      const result = host.callbacks.onLayoutMotion
        ? await host.callbacks.onLayoutMotion(motions)
        : await (async () => {
          const notes = await Promise.all(moves.map(move =>
            host.callbacks.onMoveCard?.(move.noteId, move.x, move.y)));
          if (notes.some(item => item === false)) return false;
          const pins = await Promise.all(motions.filter(motion => motion.kind === 'pins')
            .map(motion => host.callbacks.onBoardPinAction?.({ type:'move',
              ref:`p:${motion.id}`,noteId:'',x:motion.x,y:motion.y })));
          return pins.every(item => item !== false);
        })();
      if (result !== true) throw new Error('rejected');
      if (!planLayoutMotion(host.layout,motions)) reconcileLayoutMotion(host,motions,previewToken);
      else globalThis.setTimeout(()=>reconcileLayoutMotion(host,motions,previewToken),2000)?.unref?.();
      return true;
    } catch {
      const locked = moves.some(move => host.isNoteLocked(move.noteId));
      reconcileLayoutMotion(host,motions,previewToken);
      notifyMotionRejection(motions, locked ? "locked"
        : layoutMotionRejectionReason(host.layout, motions), "pins");
      return false;
    }
  }

  /** Connected pin links and note-link endpoints touching one removable pin ref. */
  function linkRefsFor(ref) {
    const links = new Set();
    for (const [id, link] of Object.entries(host.layout.pinLinks ?? {})) {
      if (link?.source === ref || link?.target === ref) links.add(`pin:${id}`);
    }
    const split = ref.startsWith("n:") ? ref.indexOf(":", 2) : -1;
    const noteId = split > 2 ? ref.slice(2, split) : "";
    const anchorId = split > 2 ? ref.slice(split + 1) : "";
    for (const note of host.notes ?? []) {
      for (const link of readLinks(note)) {
        if (link?.sourcePinRef === ref || link?.targetPinRef === ref
            || link?.routeAnchors?.some(entry => routePinRef(entry) === ref)) {
          links.add(`note:${note._id}:${link.id}`);
          continue;
        }
        if (!noteId || !anchorId) continue;
        if (note._id === noteId && link?.sourceAnchorId === anchorId
            || link?.targetId === noteId && link?.targetAnchorId === anchorId) {
          links.add(`note:${note._id}:${link.id}`);
        }
      }
    }
    return links;
  }

  /** Removable/main split and unique connected-link count for the current pin selection. */
  function deletionPlan() {
    const refs = selectionRefs();
    const removable = [];
    const main = [];
    for (const ref of refs) {
      if (isMainRef(ref) || point(ref)?.movable !== true) main.push(ref);
      else removable.push(ref);
    }
    const links = new Set();
    const affectedNoteIds = new Set();
    for (const ref of removable) {
      const noteId = ownerNoteId(ref);
      if (noteId) affectedNoteIds.add(noteId);
      for (const id of linkRefsFor(ref)) {
        links.add(id);
        const [kind, note] = id.split(":");
        if (kind === "note" && note) affectedNoteIds.add(note);
      }
    }
    return { refs, removable, main, connectedLinks: links.size, affectedNoteIds: [...affectedNoteIds] };
  }

  /** Host prompt entry point for Delete/Backspace on a pin selection. */
  function requestDeleteSelected() {
    const plan = deletionPlan();
    if (!plan.removable.length) {
      if (plan.main.length) ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
      return plan.main.length > 0;
    }
    if (typeof host.callbacks.onDeletePins === "function") {
      host.callbacks.onDeletePins(plan);
      return true;
    }
    if (plan.removable.length === 1 && !plan.main.length) {
      return deleteTargetPin(plan.removable[0]);
    }
    return false;
  }

  /** Grouped batch delete after the host confirmation. One callback, all refs at once. */
  async function deletePins(refs) {
    if (host.readOnly) {
      host._warnReadOnly();
      return false;
    }
    const list = [...new Set(Array.isArray(refs) ? refs : [])]
      .filter(ref => typeof ref === "string" && point(ref));
    if (!list.length) return false;
    if (list.some(ref => isMainRef(ref) || point(ref)?.movable !== true)) {
      ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
      return false;
    }
    const owners = [...new Set(list.map(ref => ownerNoteId(ref)).filter(Boolean))];
    const plan = deletionPlan();
    for (const id of plan.affectedNoteIds) owners.push(id);
    if ([...new Set(owners)].some(id => host.isNoteLocked(id))) {
      host._warnLocked();
      return false;
    }
    host._cancelPinInteraction();
    host.routes.clearRouteDrop();
    const batch = host.callbacks.onDeletePinsBatch;
    let write = null;
    try {
      write = typeof batch === "function"
        ? batch(list)
        : Promise.all(list.map(ref => host.callbacks.onBoardPinAction?.({ type: "delete", ref })));
    } catch {
      ui.notifications?.warn(t("JN.Pin.DeleteRejected"));
      return false;
    }
    try {
      const result = await Promise.resolve(write);
      if (result === false) {
        ui.notifications?.warn(t("JN.Pin.DeleteRejected"));
        return false;
      }
    } catch {
      ui.notifications?.warn(t("JN.Pin.DeleteRejected"));
      return false;
    }
    // Clear only after the grouped write was accepted, so a rejected batch leaves the
    // selection available for a retry.
    if (host.selectedPinRef && list.includes(host.selectedPinRef)) host.selectedPinRef = null;
    for (const ref of list) host.selectedPinRefs.delete(ref);
    if (host.hoverPinRef && list.includes(host.hoverPinRef)) host.hoverPinRef = null;
    syncSelection();
    return true;
  }

  function point(ref, boxes = null) {
    if (!readBoardPin(ref, host.layout, host.notesById)) return null;
    if (host.pinOverride?.ref === ref) return host.pinOverride.point;
    if (host.groupPinOverrides.has(ref)) return host.groupPinOverrides.get(ref);
    return resolvePin(ref, host.layout, boxes
      ?? host._boxMap());
  }

  const lastPinPoints = new WeakMap();
  let cardOrder = null;

  function invalidatePositionOrder() {
    cardOrder = null;
  }

  /** The DOM pin nodes created by the pin/card renderers, without querying the document. */
  function* renderedPins() {
    for (const record of boardPinEls.values()) {
      if (record?.el) yield record.el;
    }
    for (const el of host.cardEls?.values?.() ?? []) {
      const pins = cardPinEls.get(el);
      if (pins) yield* pins;
    }
  }

  function buildCardOrder() {
    const stack = [...host.world.querySelectorAll(".jn-card")]
      .map((el, order) => ({ id: el.dataset.id, order, z: Number(el.style.zIndex) || 0 }))
      .sort((a, b) => a.z - b.z || a.order - b.order);
    const ids = stack.map(card => card.id);
    cardOrder = { ids, ranks: new Map(ids.map((id, index) => [id, index])) };
    return cardOrder;
  }

  function currentCardOrder() {
    const order = cardOrder;
    if (!order || order.ids.length !== host.cardEls.size) return null;
    for (const id of order.ids) if (!host.cardEls.has(id)) return null;
    return order;
  }

  function cardsForOrder(order, boxes) {
    const cards = [];
    for (let rank = 0; rank < order.ids.length; rank++) {
      const id = order.ids[rank];
      const box = boxes.get(id);
      if (!box || !(box.w > 0) || !(box.h > 0)) continue;
      cards.push({ id, rank, box });
    }
    return cards;
  }

  function applyPinOcclusion(cards, pins) {
    const needingOcclusion = pins.reduce((count, entry) => count + Number(entry.check), 0);
    const useIndex = cards.length * needingOcclusion > 512;
    const index = useIndex ? createOcclusionIndex(cards) : null;
    const direct = useIndex ? null : cards.map(card => ({
      id: card.id, rank: card.rank, ...occlusionShape(card.box)
    }));
    for (const { pin, point: point_, ownerRank, check } of pins) {
      let covered = false;
      if (check) {
        if (index) {
          for (const card of index.candidatesAt(point_.x, point_.y, ownerRank)) {
            if (cardCoversPoint(card, point_.x, point_.y)) { covered = true; break; }
          }
        } else {
          for (let index = direct.length - 1; index >= 0; index--) {
            const card = direct[index];
            if (card.rank <= ownerRank) break;
            if (cardCoversPoint(card, point_.x, point_.y)) { covered = true; break; }
          }
        }
      }
      if (pin.classList.contains("jn-pin-occluded") !== covered) {
        pin.classList.toggle("jn-pin-occluded", covered);
      }
    }
  }

  /**
   * Align pin heads and occlusion with the settled card geometry. Called by link flushes with
   * dirty card/pin hints during live movement, where only affected pins need measuring; direct
   * callers and renders use the full pass (ordering/rank changes require the complete scan).
   */
  function syncPositions(options = {}) {
    const boxes = host._boxMap();
    if (options?.geometryOnly && options.dirtyCards instanceof Set
        && options.dirtyPins instanceof Set && options.previousBoxes instanceof Map) {
      const order = currentCardOrder();
      if (order) {
        syncPositionsIncremental(options.dirtyCards, options.dirtyPins,
          options.previousBoxes, boxes, order);
        return;
      }
    }
    syncPositionsFull(boxes);
  }

  function syncPositionsFull(boxes) {
    const order = buildCardOrder();
    const cards = cardsForOrder(order, boxes);
    const pins = [];
    for (const pin of renderedPins()) {
      const ref = pin.dataset.pinRef;
      const point_ = point(ref, boxes);
      if (!point_) { lastPinPoints.delete(pin); continue; }
      lastPinPoints.set(pin, { x: point_.x, y: point_.y });
      const left = `${point_.x}px`;
      const top = `${point_.y}px`;
      if (pin.style.left !== left) pin.style.left = left;
      if (pin.style.top !== top) pin.style.top = top;
      const ownerRank = order.ranks.get(pin.dataset.noteId);
      pins.push({
        pin, point: point_, ownerRank,
        check: ownerRank !== undefined && !pin.classList.contains("jn-moving-pin")
      });
    }
    applyPinOcclusion(cards, pins);
  }

  function syncPositionsIncremental(dirtyCards, dirtyPins, previousBoxes, boxes, order) {
    const overrides = new Set();
    if (host.pinOverride?.ref) overrides.add(host.pinOverride.ref);
    for (const ref of host.groupPinOverrides?.keys?.() ?? []) overrides.add(ref);
    const dirtyShapes = [];
    for (const id of dirtyCards) {
      const before = previousBoxes.get(id);
      const after = boxes.get(id);
      const prevShape = before && occlusionShape(before);
      const nextShape = after && occlusionShape(after);
      if (prevShape) dirtyShapes.push(prevShape);
      if (nextShape) dirtyShapes.push(nextShape);
    }
    const affected = [];
    for (const pin of renderedPins()) {
      const ref = pin.dataset.pinRef;
      if (!ref) continue;
      const ownerNote = pin.dataset.noteId ?? "";
      const ownerRank = order.ranks.get(ownerNote);
      const cached = lastPinPoints.get(pin);
      const pointDirty = dirtyCards.has(ownerNote) || dirtyPins.has(ref)
        || overrides.has(ref) || !cached;
      const point_ = pointDirty ? point(ref, boxes) : cached;
      if (!point_) { lastPinPoints.delete(pin); continue; }
      const changed = !cached || cached.x !== point_.x || cached.y !== point_.y;
      if (changed) {
        const left = `${point_.x}px`;
        const top = `${point_.y}px`;
        if (pin.style.left !== left) pin.style.left = left;
        if (pin.style.top !== top) pin.style.top = top;
        lastPinPoints.set(pin, { x: point_.x, y: point_.y });
      }
      const check = ownerRank !== undefined && !pin.classList.contains("jn-moving-pin");
      let candidate = false;
      if (check) {
        if (changed) candidate = true;
        else if (dirtyShapes.some(shape => Math.abs(point_.x - shape.cx) <= shape.extentX
            && Math.abs(point_.y - shape.cy) <= shape.extentY)) candidate = true;
      } else if (pin.classList.contains("jn-pin-occluded")) {
        candidate = true;
      }
      if (candidate) affected.push({ pin, point: point_, ownerRank, check });
    }
    if (!affected.length) return;
    const cards = affected.some(entry => entry.check) ? cardsForOrder(order, boxes) : [];
    applyPinOcclusion(cards, affected);
  }

  /** Point snapshot for board pins, including attached pins that move inside a stationary card. */
  function pointSnapshot(boxes = null) {
    const resolved = boxes ?? host._boxMap();
    const snapshot = new Map();
    for (const [id] of Object.entries(host.layout.pins ?? {})) {
      const ref = boardPinRef(id);
      const at = point(ref, resolved);
      if (at) snapshot.set(ref, { x: at.x, y: at.y });
    }
    return snapshot;
  }

  /** Board pins whose world point changed since the previous geometry pass. */
  function dirtyPinRefs(boxes, previous, currentSnapshot = null) {
    const current = currentSnapshot ?? pointSnapshot(boxes);
    const dirty = new Set();
    for (const [ref, at] of current) {
      const before = previous?.get(ref);
      if (!before || before.x !== at.x || before.y !== at.y) dirty.add(ref);
    }
    for (const ref of previous?.keys?.() ?? []) if (!current.has(ref)) dirty.add(ref);
    return dirty;
  }

  function pinLinkAffected(ref, dirtyCards, dirtyPins) {
    if (dirtyPins.has(ref)) return true;
    const owner = ownerNoteId(ref);
    return !!owner && dirtyCards.has(owner);
  }

  function pinLinkNoteAuthor(link) {
    const ref = link?.source;
    if (typeof ref !== "string") return "";
    if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      const noteId = split > 2 ? ref.slice(2, split) : "";
      return host.notesById?.get?.(noteId)?.system?.authorId ?? "";
    }
    if (ref.startsWith("p:")) {
      const pin = host.layout.pins?.[ref.slice(2)];
      return pin?.noteId ? (host.notesById?.get?.(pin.noteId)?.system?.authorId ?? "") : "";
    }
    return "";
  }

  function pinLinkThreadColor(link, canonical) {
    if (typeof canonical?.threadColor === "string" && canonical.threadColor) {
      return canonical.threadColor;
    }
    return resolveAuthorColor({
      creatorId: typeof link?.createdBy === "string" ? link.createdBy : "",
      noteAuthorId: pinLinkNoteAuthor(link),
      colorFor: gameUserColor,
      muted: true
    }).color;
  }

  function drawPinLinks(options = {}) {
    if (options?.geometryOnly && options.dirtyCards instanceof Set && options.dirtyPins instanceof Set) {
      const boxes = host._boxMap();
      const liveCardDrag = host.input?.isDraggingCard?.() === true;
      let complete = true;
      let seen = 0;
      for (const [id, link] of Object.entries(host.layout.pinLinks ?? {})) {
        if (!link) continue;
        seen += 1;
        const record = pinLinkNodes.get(id);
        if (!record) { complete = false; break; }
        if (!pinLinkAffected(link.source, options.dirtyCards, options.dirtyPins)
            && !pinLinkAffected(link.target, options.dirtyCards, options.dirtyPins)) continue;
        const start = point(link.source, boxes);
        const end = point(link.target, boxes);
        if (!start || !end) { complete = false; break; }
        const geometryKey = [start.x, start.y, end.x, end.y, record.entry.slack].join(",");
        const needsPaint = record.geometryKey !== geometryKey
          || (liveCardDrag ? record.amberHidden !== true : record.amberHidden === true);
        if (!needsPaint) continue;
        record.center = paintPinLink(record.entry, start, end, record.entry.slack,
          { amber: !liveCardDrag });
        record.geometryKey = geometryKey;
        record.amberHidden = liveCardDrag;
        const stored = host.linksById.get(id);
        if (stored) {
          stored.mx = record.center.x;
          stored.my = record.center.y;
        }
      }
      if (complete && seen === pinLinkNodes.size) return;
    }
    for (const [id, link] of host.linksById) if (link.boardPinLink) host.linksById.delete(id);
    const boxes = host._boxMap();
    const desired = new Set();
    for (const [id, link] of Object.entries(host.layout.pinLinks ?? {})) {
      const start = point(link.source, boxes), end = point(link.target, boxes);
      if (!start || !end) continue;
      desired.add(id);
      const canonical = host._resolveLinkAppearance({ noteId: null, linkId: id, boardPin: true, link });
      const cosmetics = host.links.cosmeticsFor(link);
      const threadColor = pinLinkThreadColor(link, canonical);
      const slack = canonical && Number.isFinite(Number(canonical.hang))
        ? Number(canonical.hang) : cosmetics.slack;
      const selected = host.selectedLinkId === id || host.selectedLinkIds.has(id);
      const signature = JSON.stringify({
        color: link.color ?? "", threadColor, material: cosmetics.material, thickness: cosmetics.thickness,
        pattern: cosmetics.pattern, ends: cosmetics.ends, secondaryColor: cosmetics.secondaryColor,
        canonical, selected
      });
      const geometryKey = [start.x, start.y, end.x, end.y, slack].join(",");
      let record = pinLinkNodes.get(id);
      if (!record || record.signature !== signature) {
        const { path: d, center, start: aimedStart, end: aimedEnd } = pinnedThreadPath(
          { ...start, nx: 0, ny: 0 }, { ...end, nx: 0, ny: 0 }, [], null, slack);
        const safeId = foundry.utils.escapeHTML(id);
        const specs = threadLayerSpecs(cosmetics.material, cosmetics.thickness);
        const strokes = threadStrokes({ d, cosmetics, start: aimedStart, end: aimedEnd });
        const markup = `<g data-pin-link="${safeId}"
          class="${threadClasses({ color: link.color, cosmetics, extra: [selected ? "jn-link-selected" : ""] })}"
          style="${threadStyle(specs, threadColor)}">
          ${host._canonicalHostMarkup(canonical, strokes)}
          </g>`;
        const wrapper = document.createElementNS(SVG_NS, "svg");
        wrapper.innerHTML = markup;
        const group = wrapper.firstElementChild;
        if (!group) continue;
        const hit = document.createElementNS(SVG_NS, "path");
        hit.classList.add("jn-pin-link-hit");
        hit.dataset.id = id;
        hit.setAttribute("d", d);
        record?.entry.hit.remove();
        host.pinLinkHits.append(hit);
        if (record?.group?.parentNode) record.group.replaceWith(group);
        else host.pinLinksSvg.append(group);
        if (canonical) {
          host._mountCanonicalLink(group, canonical, d, aimedStart, aimedEnd, { fallback: strokes });
        }
        record = { group, signature, geometryKey, center, amberHidden: false,
          entry: pinLinkEntry(group, hit, slack) };
        host.pinLinkEls.set(id, record.entry);
        pinLinkNodes.set(id, record);
      } else if (record.geometryKey !== geometryKey || record.amberHidden) {
        record.center = paintPinLink(record.entry, start, end, slack);
        record.entry.slack = slack;
        record.geometryKey = geometryKey;
        record.amberHidden = false;
      }
      host.linksById.set(id, { ...link, id, sourceId: null, boardPinLink: true,
        mx: record.center.x, my: record.center.y, canonicalSlack: slack });
    }
    for (const [id, record] of [...pinLinkNodes]) {
      if (desired.has(id)) continue;
      record.group.remove();
      record.entry.hit.remove();
      pinLinkNodes.delete(id);
      host.pinLinkEls.delete(id);
    }
  }

  function pinLinkEntry(group, hit, slack) {
    return {
      group,
      lines: [...group.querySelectorAll(".jn-thread-layer")],
      tails: [...group.querySelectorAll(".jn-thread-tail")],
      canonicalLayers: [...group.querySelectorAll(".jn-ap-link-layer, .jn-ap-link-accent-layer")],
      canonicalTails: [...group.querySelectorAll(".jn-ap-link-tail")],
      amberRopes: [...group.querySelectorAll(".jn-amber-rope")],
      hit,
      slack
    };
  }

  /**
   * Fast path for a live pin drag: only the paths of one pin link change, so reuse its group,
   * stroke paths, hit path and label instead of rebuilding every pin-link node.
   */
  function updatePinLinkGeometry(ref, boxes = null) {
    const resolved = boxes ?? host._boxMap();
    for (const [id, link] of Object.entries(host.layout.pinLinks ?? {})) {
      if (!link || link.source !== ref && link.target !== ref) continue;
      const record = pinLinkNodes.get(id);
      // A missing endpoint or element means the structure changed under the drag (for example
      // the pin was deleted); fall back to the complete draw rather than leaving stale markup.
      const start = point(link.source, resolved), end = point(link.target, resolved);
      if (!record || !start || !end) {
        drawPinLinks();
        return;
      }
      record.center = paintPinLink(record.entry, start, end, record.entry.slack);
      record.geometryKey = null;
      record.amberHidden = false;
      const stored = host.linksById.get(id);
      if (stored) {
        stored.mx = record.center.x;
        stored.my = record.center.y;
      }
    }
  }

  function paintPinLink(entry, start, end, slack, { amber = true } = {}) {
    const { path: d, center, start: aimedStart, end: aimedEnd } = pinnedThreadPath(
      { ...start, nx: 0, ny: 0 }, { ...end, nx: 0, ny: 0 }, [], null, slack);
    for (const line of entry.lines) line.setAttribute("d", d);
    for (const layer of entry.canonicalLayers ?? []) layer.setAttribute("d", d);
    if (amber) updateAmberThreads(entry.group, d);
    else for (const rope of entry.amberRopes ?? []) rope.style.display = "none";
    updateThreadTails(entry.tails, aimedStart, aimedEnd);
    updateThreadTails(entry.canonicalTails, aimedStart, aimedEnd);
    entry.hit?.setAttribute("d", d);
    return center;
  }

  /** The live selected pin first, then the live hovered pin. A stale ref never wins. */
  function deleteRef() {
    if (host.selectedPinRef && point(host.selectedPinRef)) return host.selectedPinRef;
    if (host.hoverPinRef && point(host.hoverPinRef)) return host.hoverPinRef;
    return null;
  }

  function deleteTargetPin(ref = deleteRef()) {
    if (!ref || !point(ref)?.movable || host.readOnly) return false;
    const pin = [...host.pinLayer.querySelectorAll("[data-pin-ref]")]
      .find(candidate => candidate.dataset.pinRef === ref);
    if (pin?.dataset.noteId && host.isNoteLocked(pin.dataset.noteId)) {
      host._warnLocked();
      return false;
    }
    host._cancelPinInteraction();
    // The deleted pin must not keep owning a later Delete press through the hover slot.
    if (host.hoverPinRef === ref) host.hoverPinRef = null;
    host.selectedPinRefs.delete(ref);
    setSelected(null);
    host.callbacks.onBoardPinAction?.({ type: "delete", ref });
    return true;
  }

  function ownerNoteId(ref) {
    if (typeof ref !== "string") return "";
    if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      return split > 2 ? ref.slice(2, split) : "";
    }
    if (ref.startsWith("p:")) return host.layout.pins?.[ref.slice(2)]?.noteId ?? "";
    return "";
  }

  function elementFor(noteId, anchorId) {
    const card = host.cardEls.get(noteId);
    const pins = card ? cardPinEls.get(card) : null;
    if (pins) {
      for (const pin of pins) {
        if (pin.dataset.anchorId === anchorId) return pin;
      }
    }
    return null;
  }

  /**
   * With pins enabled the DOM pin is the only visible endpoint marker. This also hides legacy
   * SVG endpoint dots (the old "small pin" leftovers) and resolves duplicate anchor ids to the
   * one rendered pin at that physical point.
   */
  function visibleEndpointPin(noteId, anchorId) {
    if (!pinsOn()) return false;
    if (anchorId) {
      const canonicalId = host.pinAliases.get(`${noteId}\u0000${anchorId}`) ?? anchorId;
      if (elementFor(noteId, canonicalId)) return true;
      if (isMainAnchor(host._cardAnchor(noteId, anchorId))
          && elementFor(noteId, MAIN_ANCHOR_ID)) return true;
    }
    return true;
  }

  function highlightSnapped(cardId, anchorId) {
    if (host.snappedPinEl && (host.snappedPinEl.dataset.noteId !== cardId
        || host.snappedPinEl.dataset.anchorId !== anchorId)) {
      host.snappedPinEl.classList.remove("jn-pin-snap");
      host.snappedPinEl = null;
    }
    if (!cardId || !anchorId) return;
    const pin = elementFor(cardId, anchorId);
    if (!pin || pin === host.snappedPinEl) return;
    host.snappedPinEl?.classList.remove("jn-pin-snap");
    pin.classList.add("jn-pin-snap");
    host.snappedPinEl = pin;
  }

  function cancelDragFrame() {
    if (host.pinDragFrame === null) return;
    host.pinDragCancel?.(host.pinDragFrame);
    host.pinDragFrame = null;
  }

  /** At most one local pin-drag repaint per frame; the ghost itself already follows the pointer. */
  function scheduleDragPaint() {
    if (host.pinDragFrame !== null) return;
    const view = host.root.ownerDocument.defaultView;
    if (!view?.requestAnimationFrame) {
      paintDrag();
      return;
    }
    host.pinDragCancel = view.cancelAnimationFrame.bind(view);
    host.pinDragFrame = view.requestAnimationFrame(() => {
      host.pinDragFrame = null;
      paintDrag();
    });
  }

  /** Local repaint for a live pin drag: only threads/pin links touching the moving pin. */
  function paintDrag() {
    const override = host.pinOverride;
    if (!override?.point) return;
    // The override is the source of truth for the drag; the hidden source element does not need
    // its own layout update. Avoid touching it so the pointer path stays layout-free.
    const boxes = host._boxMap();
    const links = host.links.linksTouchingPin(override.ref);
    if (links.length) host.links.updateLinkGeometry(links, boxes, false, null, { partial: true });
    updatePinLinkGeometry(override.ref, boxes);
  }

  return {
    pinsOn, pinRenderer, resolveAppearance, resolveDefault, renderCanonicalPin, createDragGhost,
    applyCanonicalPin, sizeCanonicalPin, syncCanonicalSizes, contextForElement,
    renderCardPins, renderBoardPins, selectionRefs, isMainRef, setSelection, syncSelection,
    setSelected, clearSelection, applyClick, groupOrigins, selectionDrag, previewGroupDrag,
    restoreGroupDrag, commitGroupDrag, linkRefsFor, deletionPlan, requestDeleteSelected,
    deletePins, point, syncPositions, pointSnapshot, dirtyPinRefs, drawPinLinks,
    updatePinLinkGeometry, deleteRef,
    deleteTargetPin, ownerNoteId, elementFor, visibleEndpointPin, highlightSnapped,
    cancelDragFrame, scheduleDragPaint, paintDrag, invalidatePositionOrder
  };
}
