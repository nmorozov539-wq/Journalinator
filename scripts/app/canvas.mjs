import {
  CARD_SIDES, MAX_THREAD_PINS, THREAD_PIN_RADIUS, cardEdgeAt, cardPointAnchor, moveThreadPin, threadAttachment, validThreadPin
} from "../card-ports.mjs";
import {
  ANCHOR_MERGE_TOLERANCE, MAIN_ANCHOR_ID, anchorWorld, cardNormalizedPoint, isMainAnchor,
  minorOnEdge, nearestAnchor, nearestMinorAnchor, validAnchorId
} from "../anchors.mjs";
import { boardPinRef, pinRef, resolvePin } from "../board-pins.mjs";
import {
  pinnedThreadPath, THREAD_PRESETS, threadLayerSpecs, ThreadMotion
} from "../link-thread.mjs";
import { threadClasses, threadStrokes, threadStyle, updateThreadTails } from "../thread-render.mjs";
import { literalColor, normalizeHex } from "../appearance/schema.mjs";
import {
  applyPenPreset, normalizePen, PEN_STYLE_KEYS, penCreateFields, removePenPreset,
  updatePenStyle, wheelAdjust, wheelSteps
} from "../link-pen.mjs";
import { bindPresetList, renderPresetList } from "./pen-presets-ui.mjs";
import { edgePanVelocity } from "../edge-pan.mjs";
import { LINK_COLOR_SLOTS, normalizeLinkColor } from "../link-colors.mjs";
import PatchNotesPanel from "./patch-notes.mjs";
import { t } from "../i18n.mjs";
import { resolveAttachment, resolveLinkCosmetics } from "../presentation.mjs";
import { tearPoints, tearPolygon, tearSeed } from "../tear.mjs";
import { MAX_ROUTE_ANCHORS } from "../route-notes.mjs";
import { DEFAULT_STAMP_CORNER, isStampCorner, STAMP_COLORS, STAMP_CORNERS, STAMP_IDS, stampUrl } from "../stamps.mjs";
import { getNoteEditor, getNotePreview, noteIsLocked } from "../edit-session.mjs";
import { requestEditReply } from "../socket.mjs";
import {
  AUTO_MAX_WIDTH, AUTO_MIN_HEIGHT, autoSizeCacheKey, autoSizing, clampManualSizing,
  computeAutoSize, createDomMeasure
} from "../sizing/measure.mjs";
import { originFromBox, translateForAutoOrigin, validAutoOrigin } from "../sizing/geometry.mjs";
import { createCardView } from "./card-view.mjs";
import { paintBackground } from "./background-painter.mjs";
import { noteSearchLabel } from "./note-search.mjs";
import { createSelectionBar } from "./selection-bar.mjs";

const DRAG_THRESHOLD = 5;
const SVG_NS = "http://www.w3.org/2000/svg";
// Canonical pins paint their own SVG head; only the legacy fill/rim/shadow is suppressed so
// hover, focus and snap outlines keep their existing CSS behaviour. Scoped here instead of
// styles/* so legacy pins keep their current pixel art.
const PIN_APPEARANCE_STYLE = `.jn-canvas .jn-pin.jn-pin-appearance::before {`
  + ` background: none !important; border-color: transparent !important;`
  + ` box-shadow: none !important; }`;
// Pin heads are board objects: their world size stays fixed so they shrink/grow naturally with
// the cards as the board zooms. Only the interaction target is compensated to remain usable on
// screen, and the link magnet follows that same screen-space radius.
const PIN_WORLD_SIZE = 14;
const PIN_SCREEN_HIT_SIZE = 20;
const PIN_SCREEN_HIT_RADIUS = PIN_SCREEN_HIT_SIZE / 2;
// A pin pick-up and move is a double press, so the browser also emits a native dblclick at the
// release point. That point can look like empty canvas once the pin has moved or been hidden.
// Board menus are ignored for a short window after any pin gesture.
const BOARD_MENU_PIN_GRACE_MS = 500;
let threadMaskSequence = 0;
const LINK_COLOR_OPTIONS = ["", ...LINK_COLOR_SLOTS];
// The runtime may publish full-look link presets later. Until it does, the three approved
// structural looks are synthesized here as sealed presets with theme-neutral literal dyes.
const BUILTIN_LINK_PRESET_DYES = Object.freeze({
  color: { type: "literal", value: "#b85d4d" },
  secondaryColor: { type: "literal", value: "#c7a45e" }
});
const BUILTIN_LINK_PRESET_IDS = Object.freeze(["journalinator:link-fine", "journalinator:link-standard",
  "journalinator:link-double"]);
const CARD_CORNERS = Object.freeze([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]);
const PATCH_NOTES_SELECTOR = ".jn-patch-notes, .jn-patch-notes-button";
// Screen-level UI that must keep its own pointer/click/keyboard behaviour. `.jn-note-editor`
// contains the whole in-place editor (toolbar, source, menus, hint), so one ancestor check
// protects every editor control from card selection, dragging and pointer capture.
const PROTECTED_UI_SELECTOR = [
  ".jn-note-editor",
  ".jn-note-controls",
  ".jn-note-popover",
  ".jn-source",
  ".jn-recovery",
  ".jn-history-overlay",
  ".jn-history-dialog",
  ".jn-image-dialog",
  ".jn-floating-toolbar",
  ".jn-floating-popover",
  ".jn-pin-popover",
  ".jn-selection-bar",
  ".jn-lock-unlock"
].join(", ");

function isProtectedUiTarget(target) {
  return !!target?.closest?.(PROTECTED_UI_SELECTOR);
}
// Screen-space radius for "dropped on a thread". Converted through zoom so it feels the same
// near and far; no snapping happens before the explicit mode chooser is confirmed.
const ROUTE_DROP_RADIUS = 18;

/**
 * Distance from a world point to the existing thread geometry, using the hit path's quadratic
 * (`Q`, the current hanging curve) and cubic (`C`, older saved geometry) commands. This is only called while a card drag is live and once on drop; it never rebuilds
 * the SVG or writes to the DOM.
 */
function threadPathTokens(d) {
  if (typeof d !== "string" || !d) return [];
  return d.match(/[MCQ]|-?\d*\.?\d+(?:[eE][-+]?\d+)?/g) ?? [];
}

function distanceToThreadPath(d, point) {
  return distanceToThreadTokens(threadPathTokens(d), point);
}

function distanceToThreadTokens(tokens, point) {
  if (!tokens.length) return Infinity;
  const distanceSq = (x, y) => (x - point.x) ** 2 + (y - point.y) ** 2;
  let cursor = null;
  let minimum = Infinity;
  let index = 0;
  while (index < tokens.length) {
    const command = tokens[index++];
    if (command === "M") {
      const x = Number(tokens[index++]);
      const y = Number(tokens[index++]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      cursor = { x, y };
      minimum = Math.min(minimum, distanceSq(x, y));
      continue;
    }
    if (command === "Q") {
      const control = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
      const end = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
      if (!cursor || ![control.x, control.y, end.x, end.y].every(Number.isFinite)) {
        cursor = cursor ?? end;
        continue;
      }
      const start = cursor;
      const steps = 14;
      for (let step = 0; step <= steps; step++) {
        const t = step / steps;
        const u = 1 - t;
        const x = u * u * start.x + 2 * u * t * control.x + t * t * end.x;
        const y = u * u * start.y + 2 * u * t * control.y + t * t * end.y;
        minimum = Math.min(minimum, distanceSq(x, y));
      }
      cursor = end;
      continue;
    }
    if (command !== "C") break;
    const c1 = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
    const c2 = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
    const end = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
    if (!cursor || !Number.isFinite(end.x) || !Number.isFinite(end.y)) {
      cursor = cursor ?? end;
      continue;
    }
    const start = cursor;
    const steps = 14;
    for (let step = 0; step <= steps; step++) {
      const t = step / steps;
      const u = 1 - t;
      const x = u * u * u * start.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * end.x;
      const y = u * u * u * start.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * end.y;
      minimum = Math.min(minimum, distanceSq(x, y));
    }
    cursor = end;
  }
  return Math.sqrt(minimum);
}

// A26 multi-link bulk is intentionally out of scope for this canvas: selection is a single
// `selectedLinkId`, so choosing another thread replaces it and the link popover edits one link.
// (Multi-note cosmetic batches remain supported through `selectedNoteIds`.)
const LINK_TOOL_GROUPS = Object.freeze({
  presets: { icon: "fa-wand-magic-sparkles", label: "JN.Link.Presets" },
  color: { icon: "fa-palette", label: "JN.Link.Color.default" },
  thickness: { icon: "fa-grip-lines", label: "JN.Link.Thickness" },
  slack: { icon: "fa-wind", label: "JN.Link.Slack" },
  material: { icon: "fa-layer-group", label: "JN.Link.Material" },
  pattern: { icon: "fa-bars-staggered", label: "JN.Link.Pattern" },
  ends: { icon: "fa-scissors", label: "JN.Link.Ends" },
  actions: { icon: "fa-ellipsis", label: "JN.Link.Actions" }
});
// The pen (the style new threads start with) has every look control, but no per-link actions.
const PEN_TOOL_GROUPS = Object.freeze(Object.fromEntries(
  Object.entries(LINK_TOOL_GROUPS).filter(([group]) => group !== "actions")));

/**
 * The note canvas: pan/zoom viewport, absolutely-positioned cards, free text labels, and now
 * drawn links between cards. Owns its own DOM subtree and pan/zoom state persistently —
 * JournalApp re-renders its chrome on every document-sync hook, but this instance is created
 * once and just has its contents refreshed via update(), so panning/zooming never resets
 * because someone else edited a note.
 *
 * Updates are sent on drag/resize END only (spec §8.1) — no live streaming, and no "held by"
 * pick-up marker yet (that arrives with the lock system in Phase 4).
 */
export default class JournalCanvas {
  constructor(callbacks) {
    this.callbacks = callbacks;
    // Hosts/tests may inject the lease command seam; production keeps the socket adapter.
    this.requestEditReply = typeof callbacks.requestEditReply === "function"
      ? callbacks.requestEditReply
      : requestEditReply;
    this.threadMaskId = "jn-thread-mask-" + ++threadMaskSequence;
    this.view = { x: 0, y: 0, k: 1 };
    this.hasCentered = false;
    this.viewUserInitiated = false;
    this.notes = [];
    this.notesById = new Map();
    this.layout = { cards: {}, labels: {}, viewport: null };
    this.cardEls = new Map();
    this.cardSizes = new Map();
    // Cards rendered before their DOM is connected cannot be measured. They stay here until a
    // connected refresh measures the finished card, so a decoded placeholder size is never
    // mistaken for a real one.
    this.unmeasuredCards = new Set();
    this.labelEls = new Map();
    this.linksById = new Map();
    // Link pen (the look new threads start with) and the transient state of wheel/edge-pan input.
    this.pen = normalizePen(null);
    this.lastPointer = null;
    this.edgePanFrame = null;
    this.wheelEdit = null;
    this.wheelHint = null;
    this.wheelHintTimer = null;
    this.previewGeometry = null;
    this.threads = new Map();
    this.linkSignature = null;
    this.linkCosmeticsCache = new WeakMap();
    this.linkGroupEls = new Map();
    this.linkHitEls = new Map();
    this.maskShapeEls = new Map();
    this.pinDrag = null;
    this.pinTool = false;
    this.pinInteraction = null;
    this.lastPinGestureAt = 0;
    this.selectedPinRef = null;
    this.selectedPinRefs = new Set();
    // Pins-only selection is a viewer mode; attached pins stay stable pin refs instead of
    // selecting their owning note. All mode preserves the historical note-owned selection.
    this.selectionMode = "all";
    this.excludeMainPins = false;
    this.hoverPinRef = null;
    this.pinOverride = null;
    this.groupPinOverrides = new Map();
    this.pendingGroupPinMoves = new Map();
    this.groupPinDropTimer = null;
    this.pendingPinDrop = null;
    // A pin drag repaints only the threads and pin links touching the moving pin, once per
    // frame. The ghost itself is positioned in the pointer event so it never trails the cursor.
    this.pinDragFrame = null;
    this.pinDragCancel = null;
    // In-place handles for the pin-link SVG. Keeping them lets a drag update path data without
    // re-parsing the whole pin-link markup.
    this.pinLinkEls = new Map();
    // Render-time alias for old duplicate anchors: link endpoint dots resolve to the one pin
    // actually painted at that physical point until the data cleanup rewrites the ids.
    this.pinAliases = new Map();
    this.pinsEnabled = null; // null = read the world setting; boolean lets JournalApp/tests override
    this.pinTarget = null;
    this.snappedPinEl = null;
    // Screen-space selected-pin / future-pin editor. Kept out of undo and object geometry.
    this.pinPopover = null;
    this.pinPopoverElement = null;
    this.movingThreads = new Set();
    // Automatic sizing state. Views are the same objects used for the rendered body; the
    // dirty set coalesces all invalidations (input, fonts, images, resize) into one geometry
    // pass per animation frame. Automatic results are never persisted.
    this.cardViews = new Map();
    this.cardRenderKeys = new Map();
    this.boxMapCache = null;
    this.autoSizes = new Map();
    this.autoOrigins = new Map();
    this.sizingDirty = new Set();
    this.autoPreviewIds = new Set();
    this.manualPreviewIds = new Set();
    this.fontVersion = 0;
    this.imageVersion = 0;
    this.sizingListeners = null;
    this.sizingDisposed = false;
    this.threadFrame = null;
    this.threadTime = null;
    this.zoomFrame = null;
    this.selectedNoteId = null;
    this.selectedLabelIds = new Set();
    this.selectedNoteIds = new Set();
    this.selectedLinkId = null;
    this.lastLinkClick = null;
    this.linkDrawTimer = null;
    this.cardResizeObserver = null;
    // Screen-space overlays are clamped to the canvas. Their bounds are re-applied when the
    // window or the canvas root changes size, with listeners owned by the canvas lifecycle.
    this.rootResizeObserver = null;
    this.windowResize = null;
    this.linkPlacement = null;
    // Dropping a single note near a thread previews the target link. The chooser is built only
    // on pointerup, in screen space, so a pan or a plain drag never opens a menu.
    this.routeDrop = null;
    this.routeDragNoteId = null;
    this.routeChooser = null;
    this.routeChooserTarget = null;
    this.routeChooserDismiss = null;
    this.routeChooserReturnFocus = null;
    this.routePreview = null;
    this.routePreviewPin = null;
    // Thread fade is a class toggle on the existing mask silhouettes: hover/editing never
    // rebuilds paths or the SVG.
    this.hoverNoteId = null;
    this.focusedNoteId = null;
    this.dimMatch = () => true; // (note) => does it match the active search/filters?
    this.readOnly = false; // no active GM: allow selecting/reading but no writes
    // Stage 2 appearance: the facade and its resolved background are supplied by the host.
    // Until both arrive the legacy CSS board (::before/::after) stays authoritative.
    this.appearance = null;
    this.backgroundAppearance = null;
    this.backgroundPainter = null;
    this.backgroundPaint = null;
    this.backgroundPaintKey = null;
    this.backgroundPaintFor = null;
    this.backgroundAppearanceSignature = null;
    this.backgroundRenderer = null;

    this.root = document.createElement("div");
    this.root.className = "jn-canvas";
    // Canvas 2 paints the selected cork material; there is no dot/grid presentation.
    this.root.dataset.boardPattern = "stylized";
    this.patternSize = 320;
    // Programmatic focus keeps canvas keyboard shortcuts scoped to an intentional canvas click
    // without adding the canvas itself to Foundry's normal Tab order.
    this.root.tabIndex = -1;
    this.root.innerHTML = `
      <div class="jn-background" aria-hidden="true"></div>
      <div class="jn-world">
        <svg class="jn-link-hits" aria-hidden="true"></svg>
        <svg class="jn-links"></svg>
        <svg class="jn-pin-links" aria-hidden="true"></svg>
        <div class="jn-pin-layer"></div>
      </div>
      <div class="jn-selection-box"></div>
      <div class="jn-context-menu"></div>
      <div class="jn-floating-toolbar" role="toolbar" aria-orientation="vertical" aria-label="${t("JN.Toolbar.Title")}" hidden></div>
      <div class="jn-floating-popover" role="dialog" aria-label="${t("JN.Toolbar.Title")}" hidden></div>
      <div class="jn-pin-popover" role="dialog" aria-label="${t("JN.Pin.Appearance")}" hidden></div>
      <div class="jn-pin-selection-status" role="status" aria-live="polite" hidden></div>
      <div class="jn-link-placement-hint" role="status" hidden></div>
    `;
    {
      const style = document.createElement("style");
      style.textContent = PIN_APPEARANCE_STYLE;
      this.root.appendChild(style);
    }
    this.backgroundLayer = this.root.querySelector(".jn-background");
    // Screen-space and input-transparent even before the coordinated stylesheet rule lands.
    this.backgroundLayer.style.position = "absolute";
    this.backgroundLayer.style.left = "0";
    this.backgroundLayer.style.top = "0";
    this.backgroundLayer.style.right = "0";
    this.backgroundLayer.style.bottom = "0";
    this.backgroundLayer.style.zIndex = "0";
    this.backgroundLayer.style.overflow = "hidden";
    this.backgroundLayer.style.pointerEvents = "none";
    this.world = this.root.querySelector(".jn-world");
    this.svg = this.root.querySelector(".jn-links");
    this.pinLinksSvg = this.root.querySelector(".jn-pin-links");
    this.pinLayer = this.root.querySelector(".jn-pin-layer");
    this.linkHits = this.root.querySelector(".jn-link-hits");
    this.selectionBox = this.root.querySelector(".jn-selection-box");
    this.contextMenu = this.root.querySelector(".jn-context-menu");
    this.linkPlacementHint = this.root.querySelector(".jn-link-placement-hint");
    this.floatingToolbar = this.root.querySelector(".jn-floating-toolbar");
    this.floatingPopover = this.root.querySelector(".jn-floating-popover");
    this.pinPopoverElement = this.root.querySelector(".jn-pin-popover");
    this.pinSelectionStatus = this.root.querySelector(".jn-pin-selection-status");
    this.floatingPopoverId = `jn-floating-popover-${threadMaskSequence}`;
    this.floatingPopover.id = this.floatingPopoverId;
    this.floatingToolbarSignature = "none";
    this.floatingPopoverDismiss = null;
    this.floatingPopoverKeydown = null;
    this.floatingPopoverReturnFocus = null;
    // Kept while the popover is open so a viewport/root resize can re-clamp it without
    // guessing where the trigger went.
    this.floatingPopoverAnchor = null;
    // Production uses a real offscreen card; tests inject a deterministic measure function.
    this.ownsMeasure = typeof callbacks?.measure !== "function"
      && typeof callbacks?.measure?.textWidth !== "function"
      && typeof callbacks?.measure?.heightAtWidth !== "function";
    this.measure = callbacks?.measure ?? createDomMeasure({ document: this.root.ownerDocument });
    this.patchNotes = new PatchNotesPanel();
    this.patchNotes.appendTo(this.root);
    this.editingNoteId = null;
    this.selectionBar = createSelectionBar({
      t,
      onEdit: id => this.#requestEdit(id, null),
      onAddImage: ids => this.callbacks.onAddImage?.(ids),
      onStamp: (ids, trigger) => this.openStampPicker(ids[0], trigger),
      onLayout: (ids, layout) => this.callbacks.onSetLayout?.(ids, layout),
      onAppearance: (ids, patch) => this.callbacks.onSetAppearance?.(ids, patch),
      ...(typeof this.callbacks.resolveNoteAppearance === "function"
        ? { resolveNoteAppearance: id => this.callbacks.resolveNoteAppearance(id) }
        : {}),
      ...(typeof this.callbacks.onUpdateNoteAppearance === "function"
        ? {
            onUpdateNoteAppearance: (ids, patch, context) =>
              this.callbacks.onUpdateNoteAppearance(ids, patch, context)
          }
        : {}),
      onChooseBackground: ids => this.callbacks.onChooseBackground?.(ids),
      onAuto: ids => {
        // Apply the automatic dimensions locally before the write round-trip so the toggle
        // responds in the same frame; a rejected/failed write is corrected on the next update.
        this.#previewAutomatic(ids);
        return this.callbacks.onAutoSize?.(ids);
      },
      onHistory: id => this.callbacks.onHistory?.(id),
      onSend: id => this.callbacks.onSendNote?.(id),
      onCopy: ids => this.callbacks.onCopyNotes?.(ids),
      onDelete: ids => this.callbacks.onDeleteNotes?.(ids),
      onLocked: () => ui.notifications?.warn(t("JN.Selection.LockedGroup"))
    });
    this.root.appendChild(this.selectionBar.element);

    this.#bindPointerEvents();
    this.#bindSizingEvents();
  }

  /**
   * Connects or disconnects the canonical appearance paint path. The host supplies the
   * appearance facade and the background value it already resolved; the canvas never resolves
   * a target or reads a setting itself. Passing null/undefined restores the legacy CSS board.
   */
  setAppearance(appearance = null, backgroundResolved = null) {
    this.appearance = appearance ?? null;
    this.backgroundAppearance = backgroundResolved ?? null;
    this.backgroundAppearanceSignature = backgroundResolved
      ? JSON.stringify(backgroundResolved) : null;
    this.backgroundRenderer = appearance?.renderers?.renderBackground ?? null;
    this.backgroundPaint = null;
    this.backgroundPaintKey = null;
    this.backgroundPaintFor = null;
    this.selectionBar?.setAppearance?.(this.appearance);
    if (this.appearance && this.backgroundAppearance) {
      // CSS uses this attribute to hide the legacy ::before/::after board layers.
      this.root.dataset.jnAppearance = "on";
      this.#paintBackground();
    } else {
      delete this.root.dataset.jnAppearance;
      this.#disposeBackgroundPainter();
    }
    return this;
  }

  /**
   * Viewer selection mode. "pins" makes every pin (attached or free) its own selectable object;
   * "all" keeps the historical behavior where an attached pin selects its owner note.
   * Entering Pins only ends placement gestures and clears incompatible object selections.
   */
  setSelectionMode({ mode, excludeMainPins } = {}) {
    const next = mode === "pins" ? "pins" : "all";
    const changed = next !== this.selectionMode;
    this.selectionMode = next;
    this.excludeMainPins = next === "pins" ? !!excludeMainPins : false;
    if (changed) {
      if (next === "pins") this.#enterPinsSelectionMode();
      else this.#clearPinSelection();
    } else if (next === "pins" && this.excludeMainPins) {
      // The viewer just excluded mains while some were selected; drop only those refs.
      const refs = this.#pinSelectionRefs().filter(ref => !this.#isMainPinRef(ref));
      this.#setPinSelection(refs, refs[0] ?? null);
    }
    this.#syncPinSelection();
    this.#syncFloatingToolbar();
    return this;
  }

  /** Clears every incompatible object and any armed pin/link gesture when Pins only starts. */
  #enterPinsSelectionMode() {
    this.#cancelPinInteraction();
    this.cancelLinkTool();
    this.#clearRouteDrop();
    this.#closePinPopover();
    if (this.pinTool) this.deactivatePinTool();
    this.#setSelection([], null, [], []);
  }

  /** Placement wins over Pins only: arming a tool publishes the switch back to the host. */
  #leavePinsSelectionMode() {
    if (this.selectionMode !== "pins") return false;
    this.selectionMode = "all";
    this.#syncPinSelection();
    this.callbacks.onSelectionModeChange?.("all");
    return true;
  }

  /**
   * Explicit selected-pin appearance command for host UI (for example a toolbar dropdown).
   * Tapping a pin never calls this automatically; it is opt-in and read-only aware.
   */
  openPinAppearance(ref, anchor = null) {
    if (!ref || this.readOnly) return false;
    const pin = [...this.pinLayer.querySelectorAll("[data-pin-ref]")]
      .find(candidate => candidate.dataset.pinRef === ref) ?? anchor;
    const context = this.#pinContextForElement(pin);
    if (!context) return false;
    const resolved = this.#resolvePinAppearance(context);
    if (!resolved) return false;
    return this.#openPinPopover({
      mode: "pin",
      context,
      contexts: [{ ref, context, resolved, pin }],
      anchor: pin ?? anchor,
      ref,
      resolved
    });
  }

  /** Opens the Pin dropdown for the current selection, or the future-pin default with none. */
  openPinDefaults(anchor) {
    if (this.readOnly) return false;
    const refs = this.#pinSelectionRefs();
    if (refs.length) return this.openPinSelectionAppearance(anchor);
    const resolved = this.#resolvePinDefault();
    if (!resolved) return false;
    return this.#openPinPopover({
      mode: "default",
      anchor: anchor ?? null,
      resolved
    });
  }

  /** Opens the Pin dropdown for every selected pin ref without altering the selection. */
  openPinSelectionAppearance(anchor = null) {
    if (this.readOnly) return false;
    const contexts = [];
    for (const ref of this.#pinSelectionRefs()) {
      const pin = [...this.pinLayer.querySelectorAll("[data-pin-ref]")]
        .find(candidate => candidate.dataset.pinRef === ref);
      const context = this.#pinContextForElement(pin);
      if (!context) continue;
      contexts.push({ ref, context, pin,
        resolved: this.#resolvePinAppearance(context) });
    }
    const display = contexts.find(item => item.resolved)?.resolved ?? null;
    if (!contexts.length || !display) return false;
    return this.#openPinPopover({
      mode: "pin",
      contexts,
      ref: contexts.length === 1 ? contexts[0].ref : null,
      anchor: anchor ?? contexts[0].pin,
      resolved: display
    });
  }

  /** Host cleanup: remove both listeners and the screen-space editor. */
  closePinPopover() {
    this.#closePinPopover();
  }

  /**
   * The renderer takes screen pixels, so the viewport is the canvas's own client box. Detached
   * or zero-sized roots fall back to their border box and finally to 1px, never to a guess.
   */
  #backgroundViewport() {
    let width = Number(this.root.clientWidth) || 0;
    let height = Number(this.root.clientHeight) || 0;
    if (!(width > 0) || !(height > 0)) {
      const rect = this.root.getBoundingClientRect?.();
      if (!(width > 0)) width = Number(rect?.width) || 0;
      if (!(height > 0)) height = Number(rect?.height) || 0;
    }
    const zoom = this.view.k || 1;
    return {
      width: width > 0 ? width : 1,
      height: height > 0 ? height : 1,
      // The renderer multiplies pan by zoom; pass world pan so the texture phase
      // matches the screen-space legacy pattern (view.x/y are screen pixels).
      panX: this.view.x / zoom,
      panY: this.view.y / zoom,
      zoom
    };
  }

  /** Paint the resolved commands into the dedicated screen-space layer. */
  #paintBackground() {
    if (!this.appearance || !this.backgroundAppearance || !this.backgroundLayer) return;
    const render = this.appearance.renderers?.renderBackground;
    if (typeof render !== "function") return;
    const viewport = this.#backgroundViewport();
    const key = `${viewport.width}|${viewport.height}|${viewport.zoom}`;
    if (this.backgroundPaint && this.backgroundPaintKey === key
        && this.backgroundPaintFor === this.backgroundAppearance
        && this.backgroundRenderer === render) {
      // Panning changes only texture/picture phase; reuse the static geometry instead of
      // running the renderer (and its clone/freeze) every frame.
      this.backgroundPainter?.update(this.#panBackgroundPaint(viewport));
      return;
    }
    const paint = render({ appearance: this.backgroundAppearance, viewport });
    if (!paint) return;
    this.backgroundPaint = paint;
    this.backgroundPaintKey = key;
    this.backgroundPaintFor = this.backgroundAppearance;
    if (!this.backgroundPainter) {
      this.backgroundPainter = paintBackground(this.backgroundLayer, paint);
    } else {
      this.backgroundPainter.update(paint);
    }
  }

  /** Rewrite only viewport-dependent offsets on a cached background description. */
  #panBackgroundPaint(viewport) {
    const modulo = (value, size) => size ? ((value % size) + size) % size : 0;
    const zoom = viewport.zoom || 1;
    const commands = (Array.isArray(this.backgroundPaint.commands)
      ? this.backgroundPaint.commands : []).map(command => {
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
    return { ...this.backgroundPaint, commands };
  }

  #disposeBackgroundPainter() {
    this.backgroundPainter?.dispose?.();
    this.backgroundPainter = null;
    this.backgroundPaint = null;
    this.backgroundPaintKey = null;
    this.backgroundPaintFor = null;
  }

  // --- Canonical note appearance ------------------------------------------------------------
  // The host resolves one NoteSettings value per note and supplies the renderNote adapter. The
  // renderer owns the body/paper subtree only; the card root, in-place editor, selection/resize
  // chrome, pins and stamps stay host-owned. Without both seams the legacy card render is exact.

  #noteRenderer() {
    const render = this.appearance?.renderers?.renderNote;
    return typeof render === "function" ? render : null;
  }

  #resolveNoteAppearance(noteId) {
    const resolve = this.callbacks?.resolveNoteAppearance;
    if (typeof resolve !== "function" || !this.#noteRenderer()) return null;
    try {
      const value = resolve(noteId);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  /**
   * Fold the renderer's detached paper into the card's existing paper element. The card keeps
   * one in-flow `.jn-card-paper` rectangle, its `.jn-note-body` listener and the source editor;
   * only material/effect style and the rendered body subtree move.
   */
  #applyCanonicalNotePaper(paper, view) {
    if (!paper) return;
    const rendererPaper = view?.paper ?? null;
    if (!rendererPaper) {
      paper.classList.remove("jn-ap-note-paper");
      paper.removeAttribute("data-jn-appearance-paper");
      paper.removeAttribute("style");
      for (const node of paper.querySelectorAll(
        ":scope > [data-jn-appearance-texture], :scope > [data-jn-appearance-image]"
      )) node.remove();
      return;
    }

    // Paint layers are re-created from the renderer paper on every appearance render.
    for (const node of paper.querySelectorAll(
      ":scope > [data-jn-appearance-texture], :scope > [data-jn-appearance-image]"
    )) node.remove();

    paper.classList.add("jn-ap-note-paper");
    paper.setAttribute("data-jn-appearance-paper", "");
    // Keep only the visual recipe inline. Sizing belongs to the host root/min-height seam, and
    // the paper always stretches across the root so paper, hit area and chrome share a rect.
    paper.setAttribute("style", rendererPaper.getAttribute("style") ?? "");
    paper.style.setProperty("width", "100%");
    paper.style.setProperty("flex", "1 1 auto");
    paper.style.removeProperty("height");
    paper.style.removeProperty("min-height");
    paper.style.removeProperty("max-height");
    // Card rotation overrides material tilt. When the card is unrotated, the
    // canonical tilt is the only rotation and stays on the paper; otherwise the
    // root owns rotation so paper/hit/selection/resize share one rectangle.
    const transform = rendererPaper.style.transform;
    const cardRotation = Number(view?.rotation) || 0;
    const tilt = /rotate\(\s*(-?[\d.]+)deg\s*\)/i.exec(transform ?? "");
    const card = paper.closest?.(".jn-card");
    if (!cardRotation && tilt && card) {
      // Rotate the root, not the paper: selection outline, hit area and resize
      // handle must keep sharing the visible paper rectangle.
      card.style.setProperty("--jn-note-rotation", `${tilt[1]}deg`);
    }
    paper.style.removeProperty("transform");

    const body = paper.querySelector(":scope > .jn-note-body");
    const paintLayers = [...rendererPaper.children]
      .filter(node => node.matches?.("[data-jn-appearance-texture], [data-jn-appearance-image]"));
    for (const layer of paintLayers) paper.insertBefore(layer, body ?? paper.firstChild);

    if (body) body.setAttribute("data-jn-appearance-body", "");
  }

  #applyNoteDiagnostics(el, view) {
    if (!el) return;
    if (!view?.canonical && !view?.diagnostics?.length) {
      el.querySelector(".jn-card-appearance-diagnostic")?.remove();
      delete el.dataset.jnRenderer;
      delete el.dataset.jnRendererRequested;
      delete el.dataset.jnNoteDiagnostic;
      delete el.dataset.jnNoteMaterial;
      return;
    }
    el.dataset.jnRenderer = view.effectiveRendererId ?? "";
    if (view.requestedRendererId) el.dataset.jnRendererRequested = view.requestedRendererId;
    else delete el.dataset.jnRendererRequested;
    if (view.diagnostics?.length) {
      el.dataset.jnNoteDiagnostic = view.diagnostics.map(entry => entry.code ?? "diagnostic").join(",");
    } else {
      delete el.dataset.jnNoteDiagnostic;
    }
    let notice = el.querySelector(".jn-card-appearance-diagnostic");
    if (!view.diagnostics?.length) {
      notice?.remove();
      return;
    }
    if (!notice) {
      notice = el.ownerDocument.createElement("div");
      notice.className = "jn-card-appearance-diagnostic";
      notice.setAttribute("role", "status");
      notice.setAttribute("aria-live", "polite");
      const paper = el.querySelector(".jn-card-paper");
      if (paper?.nextSibling) el.insertBefore(notice, paper.nextSibling);
      else el.appendChild(notice);
    }
    const first = view.diagnostics[0] ?? null;
    const noticeText = entry => {
      if (entry?.reason === "incomplete-profile") return t("JN.Note.ProfileIncompleteNotice");
      return entry?.message ?? entry?.code ?? "";
    };
    notice.dataset.code = first?.code ?? "diagnostic";
    if (first?.reason) notice.dataset.reason = first.reason;
    else delete notice.dataset.reason;
    notice.textContent = noticeText(first);
    notice.title = view.diagnostics
      .map(entry => [noticeText(entry), entry?.code ?? ""].filter(Boolean).join(": "))
      .join("\n");
  }

  // --- Canonical link appearance ------------------------------------------------------------
  // The host resolves one LinkSettings value per link. The canvas never resolves a target,
  // reads a setting or substitutes a stored definition ID; when the callback or renderer is
  // absent the legacy thread renderer stays authoritative.

  #linkRenderer() {
    const render = this.appearance?.renderers?.renderLink;
    return typeof render === "function" ? render : null;
  }

  /** Resolve one link's canonical look, or null when the host has not cut this surface over. */
  #resolveLinkAppearance({ noteId, linkId, boardPin = false, link = null }) {
    const resolve = this.callbacks?.resolveLinkAppearance;
    if (typeof resolve !== "function" || !this.#linkRenderer()) return null;
    try {
      const value = resolve({ noteId, linkId, boardPin, link });
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  /** Resolve the current pen style through its canonical look, if the host supplies one. */
  #resolvePenAppearance(style = null) {
    const resolve = this.callbacks?.resolvePenAppearance;
    if (typeof resolve !== "function" || !this.#linkRenderer()) return null;
    try {
      const value = resolve(style ?? this.#getPen().current);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  /** Detached canonical strokes for one path; null means the legacy renderer must paint. */
  #renderCanonicalLink(appearance, path, start = null, end = null) {
    const render = this.#linkRenderer();
    if (!render || !appearance) return null;
    try {
      const result = render({
        appearance, path, start, end, document: this.root.ownerDocument
      });
      return result?.fragment ?? null;
    } catch {
      return null;
    }
  }

  /** The stroke placeholder is replaced by the rendered fragment inside the host group. */
  #canonicalStrokeMount() {
    return `<g class="jn-ap-link-mount"></g>`;
  }

  #canonicalHostMarkup(appearance, strokes) {
    return appearance ? this.#canonicalStrokeMount() : strokes;
  }

  /** Replace a string-built placeholder with the detached renderer output after innerHTML. */
  #mountCanonicalLink(host, appearance, path, start, end, { maskId = null, fallback = null } = {}) {
    const mount = host?.querySelector?.(".jn-ap-link-mount");
    const fragment = this.#renderCanonicalLink(appearance, path, start, end);
    if (!mount) return null;
    if (!fragment) {
      // Optional adapters are trusted, but a thrown renderer must not make a link vanish.
      if (fallback) {
        mount.insertAdjacentHTML("beforebegin", fallback);
        mount.remove();
      }
      return null;
    }
    const group = fragment.firstElementChild;
    if (!group) return null;
    // Host-only state stays on the renderer group: the shared mask and the CSS hooks used by
    // selection/fade/drop-target. Endpoint pins remain siblings and are never masked.
    group.classList.add("jn-link-strokes");
    if (maskId) group.setAttribute("mask", `url(#${maskId})`);
    mount.replaceWith(fragment);
    return group;
  }

  /** Canonical links keep the legacy hit/tail update behaviour without rebuilding the group. */
  #applyCanonicalGeometry(thread, path, start, end) {
    if (!thread) return;
    thread.canonicalLayers?.forEach(layer => layer.setAttribute("d", path));
    updateThreadTails(thread.canonicalTails, start, end);
    thread.lines?.forEach(line => line.setAttribute("d", path));
    updateThreadTails(thread.tails, start, end);
  }

  /** Resolved LinkSettings in the human-editable field shape used by the inspector. */
  #canonicalValues(appearance) {
    return {
      materialId: appearance?.materialId ?? "journalinator:link-linen",
      thickness: Number(appearance?.thickness) || 2.6,
      hang: Number.isFinite(Number(appearance?.hang)) ? Number(appearance.hang) : 0.09,
      color: this.#colorHex(appearance?.color),
      secondaryColor: this.#colorHex(appearance?.secondaryColor),
      pattern: appearance?.pattern ?? "continuous",
      ends: appearance?.ends ?? "standard"
    };
  }

  /** Accepts a resolved hex string or a ColorValue; the inspector always shows a hex. */
  #colorHex(value, fallback = "#000000") {
    if (typeof value === "string") return normalizeHex(value) ?? fallback;
    if (value?.type === "literal") return normalizeHex(value.value) ?? fallback;
    return fallback;
  }

  #canonicalColor(value) {
    if (typeof value === "string") return literalColor(value);
    if (value?.type === "literal") return literalColor(value.value);
    if (value?.type === "swatch") return value;
    if (value?.type === "palette") return value;
    return null;
  }

  /** Only the writable LinkSettings fields cross the callback boundary. */
  #canonicalFields(fields = {}) {
    const output = {};
    if (typeof fields.materialId === "string") output.materialId = fields.materialId;
    if (Number.isFinite(Number(fields.thickness))) output.thickness = Number(fields.thickness);
    if (Number.isFinite(Number(fields.hang))) output.hang = Number(fields.hang);
    if (Object.hasOwn(fields, "color")) {
      const color = this.#canonicalColor(fields.color);
      if (color) output.color = color;
    }
    if (Object.hasOwn(fields, "secondaryColor")) {
      const color = this.#canonicalColor(fields.secondaryColor);
      if (color) output.secondaryColor = color;
    }
    if (["continuous", "interrupted", "alternating"].includes(fields.pattern)) {
      output.pattern = fields.pattern;
    }
    if (["standard", "loose"].includes(fields.ends)) output.ends = fields.ends;
    return output;
  }

  /** Canonical map for the legacy pen store: colors stay slots until a pen write callback exists. */
  #penFieldsFromCanonical(fields = {}) {
    const output = {};
    if (typeof fields.materialId === "string") {
      output.material = /link-double$/.test(fields.materialId) ? "double" : "linen";
    }
    if (Number.isFinite(Number(fields.thickness))) output.thickness = Number(fields.thickness);
    if (Number.isFinite(Number(fields.hang))) output.slack = Number(fields.hang);
    if (["continuous", "interrupted", "alternating"].includes(fields.pattern)) {
      output.pattern = fields.pattern;
    }
    if (["standard", "loose"].includes(fields.ends)) output.ends = fields.ends;
    // Literal colors cannot be represented by the legacy pen slot vocabulary. Keep the current
    // slot rather than silently rewriting an arbitrary dye to a closest slot.
    if (typeof fields.color === "string") output.color = fields.color;
    if (typeof fields.secondaryColor === "string") output.secondaryColor = fields.secondaryColor;
    return output;
  }

  /** Raw saved material ID, used only to keep an unavailable row visible. */
  #storedMaterialId(link) {
    const value = link?.appearance?.values?.link?.materialId;
    return typeof value === "string" && value ? value : null;
  }

  #linkAppearanceContext(link) {
    const boardPin = !!link?.boardPinLink;
    return {
      noteId: boardPin ? null : (link?.sourceId ?? null),
      linkId: link?.id ?? null,
      boardPin,
      link
    };
  }

  #updateCanonicalLink(link, values, fields = {}) {
    const update = this.callbacks?.onUpdateLinkAppearance;
    if (typeof update !== "function") return;
    // A canonical write is a complete snapshot: writing one field alone would make the
    // resolver ignore the link's remaining legacy cosmetics.
    const next = { ...(values ?? {}), ...(fields ?? {}) };
    const storedMaterial = this.#storedMaterialId(link);
    if (storedMaterial && !Object.hasOwn(fields ?? {}, "materialId")) {
      next.materialId = storedMaterial;
    }
    const canonical = this.#canonicalFields(next);
    if (!Object.keys(canonical).length) return;
    try {
      const result = update(this.#linkAppearanceContext(link), canonical);
      // A failed write is surfaced by the host; the inspector must not create a second UI.
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // Keep the current look; no local fallback is written.
    }
  }

  #builtInLinkPresets() {
    const label = id => t(`JN.Link.Preset.${id[0].toUpperCase()}${id.slice(1)}`);
    return ["fine", "standard", "double"].map((id, index) => {
      const style = THREAD_PRESETS[id];
      return {
        id: BUILTIN_LINK_PRESET_IDS[index],
        label: label(id),
        builtIn: true,
        values: {
          link: {
            materialId: style.material === "double"
              ? "journalinator:link-double" : "journalinator:link-linen",
            thickness: style.thickness,
            hang: style.slack,
            color: { ...BUILTIN_LINK_PRESET_DYES.color },
            secondaryColor: { ...BUILTIN_LINK_PRESET_DYES.secondaryColor },
            pattern: "continuous",
            ends: "standard"
          }
        }
      };
    });
  }

  /** Runtime full-look presets plus the three sealed built-ins, without duplicate IDs. */
  #linkPresets() {
    const runtime = this.appearance?.presets?.list?.() ?? [];
    const presets = [];
    const seen = new Set();
    const builtInLabels = new Set();
    for (const preset of runtime) {
      if (!preset?.values?.link || seen.has(preset.id)) continue;
      seen.add(preset.id);
      const builtIn = String(preset.id).startsWith("journalinator:");
      if (builtIn) builtInLabels.add(String(preset.label ?? "").trim().toLowerCase());
      presets.push({
        id: preset.id,
        label: preset.label ?? preset.id,
        builtIn,
        values: preset.values,
        version: preset.version ?? 1,
        unset: Array.isArray(preset.unset) ? preset.unset : []
      });
    }
    for (const preset of this.#builtInLinkPresets()) {
      if (seen.has(preset.id) || builtInLabels.has(preset.label.trim().toLowerCase())) continue;
      seen.add(preset.id);
      presets.unshift(preset);
    }
    return presets;
  }

  #personalLinkPresetId() {
    const userId = String(globalThis.game?.user?.id ?? "local").toLowerCase();
    const prefix = `user-${userId}:link-`;
    let index = 1;
    const used = new Set((this.appearance?.presets?.list?.() ?? []).map(preset => preset?.id));
    while (used.has(`${prefix}${index}`)) index += 1;
    return { id: `${prefix}${index}`, index };
  }

  /**
   * The complete writable LinkSettings already stored on the link, or null when the link only
   * has legacy cosmetics. A preset copies this snapshot; endpoints, geometry, owners and
   * authority never live under `appearance.values.link`.
   */
  #storedLinkPresetValues(link) {
    const stored = link?.appearance?.values?.link;
    if (!stored || typeof stored !== "object") return null;
    const fields = this.#canonicalFields(stored);
    const required = ["materialId", "thickness", "hang", "color", "secondaryColor", "pattern", "ends"];
    return required.every(key => fields[key] !== undefined) ? fields : null;
  }

  /** Re-render one note's card (preview/lease changes) without touching the rest of the board. */
  refreshNote(noteId) {
    const note = this.notesById.get(noteId);
    if (!note || !this.cardEls.has(noteId)) return false;
    const el = this.cardEls.get(noteId);
    const stamp = el.querySelector(":scope > .jn-card-stamps > .jn-stamp");
    const width = this.root.clientWidth > 0 ? this.root.clientWidth : null;
    this.#renderCard(note, stamp ?? null, width);
    this.cardRenderKeys.set(noteId, this.#cardRenderKey(note, stamp ?? null, width));
    this.#syncSelectionBar();
    this.#syncFloatingToolbar();
    this.#syncPinSelection();
    this.refreshGeometry();
    return true;
  }

  setView(view = {}) {
    const x = Number(view.x), y = Number(view.y), k = Number(view.k ?? view.zoom);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(k) || k <= 0) {
      return { ...this.view };
    }
    this.view = { x, y, k: Math.max(0.1, Math.min(4, k)) };
    this.hasCentered = true;
    this.viewUserInitiated = true;
    this.#applyTransform();
    return { ...this.view };
  }

  update(notes, layout, { dimMatch, deferGeometry = false } = {}) {
    this.boxMapCache = null;
    // A document update is authoritative: drop local-only Auto/manual previews. If the write
    // landed, the layout card now says auto/manual; if it failed, the card's sizing is restored.
    const previewReset = new Set([...this.autoPreviewIds, ...this.manualPreviewIds]);
    if (this.autoPreviewIds.size) this.autoPreviewIds.clear();
    if (this.manualPreviewIds.size) this.manualPreviewIds.clear();
    this.notes = notes;
    this.notesById = new Map(notes.map(note => [note._id, note]));
    this.layout = layout ?? { cards: {}, labels: {} };
    if (this.pendingGroupPinMoves.size) {
      for (const [ref, target] of [...this.pendingGroupPinMoves]) {
        const pin = ref.startsWith("p:") ? this.layout.pins?.[ref.slice(2)] : null;
        const saved = pin && !pin.noteId
          && Math.abs(pin.x - target.x) < 1e-9 && Math.abs(pin.y - target.y) < 1e-9;
        if (saved || !pin) {
          this.pendingGroupPinMoves.delete(ref);
          this.groupPinOverrides.delete(ref);
        }
      }
      if (!this.pendingGroupPinMoves.size) {
        this.groupPinOverrides.clear();
        if (this.groupPinDropTimer !== null) {
          globalThis.clearTimeout(this.groupPinDropTimer);
          this.groupPinDropTimer = null;
        }
      }
    }
    const pending = this.pendingPinDrop;
    if (pending) {
      const id = pending.ref.startsWith("p:") ? pending.ref.slice(2) : "";
      const savedPin = id && this.layout.pins?.[id];
      const legacyGone = pending.ref.startsWith("n:") && (() => {
        const split = pending.ref.indexOf(":", 2);
        return split >= 0 && !this.layout.cards?.[pending.ref.slice(2, split)]
          ?.anchors?.[pending.ref.slice(split + 1)];
      })();
      if (legacyGone || savedPin && savedPin.noteId === pending.noteId
          && Math.abs(savedPin.x - pending.x) < 1e-9
          && Math.abs(savedPin.y - pending.y) < 1e-9) this.#clearPendingPinDrop();
    }
    if (dimMatch) this.dimMatch = dimMatch;
    for (const id of this.selectedLabelIds) {
      if (!this.layout.labels?.[id]) this.selectedLabelIds.delete(id);
    }
    // A deleted note must not remain selected; Enter-to-edit and the selection API read these.
    for (const id of [...this.selectedNoteIds]) {
      if (!this.notesById.has(id)) this.selectedNoteIds.delete(id);
    }
    if (this.selectedNoteId && !this.notesById.has(this.selectedNoteId)) this.selectedNoteId = null;

    const attached = new Map();
    const seenLabels = new Set();
    for (const [id, data] of Object.entries(this.layout.labels ?? {})) {
      if (data.noteId) {
        const url = stampUrl(data.stamp);
        if (!url) continue;
        const previous = attached.get(data.noteId);
        if (previous && (data.hidden || !previous.classList.contains("jn-stamp-private"))) continue;
        const image = this.#stampImage(id, data, url);
        image.classList.toggle("jn-stamp-private", !!data.hidden);
        attached.set(data.noteId, image);
      } else {
        seenLabels.add(id);
        this.#renderLabel(id, data);
      }
    }
    const seenCards = new Set();
    const availableWidth = this.root.clientWidth > 0 ? this.root.clientWidth : null;
    const pinsByNote = new Map();
    const labelsByNote = new Map();
    for (const [id, pin] of Object.entries(this.layout.pins ?? {})) {
      if (!pin?.noteId) continue;
      if (!pinsByNote.has(pin.noteId)) pinsByNote.set(pin.noteId, []);
      pinsByNote.get(pin.noteId).push([id, pin]);
    }
    for (const [id, label] of Object.entries(this.layout.labels ?? {})) {
      if (!label?.noteId) continue;
      if (!labelsByNote.has(label.noteId)) labelsByNote.set(label.noteId, []);
      labelsByNote.get(label.noteId).push([id, label]);
    }
    for (const note of notes) {
      seenCards.add(note._id);
      const stamp = attached.get(note._id) ?? null;
      const renderKey = this.#cardRenderKey(note, stamp, availableWidth, pinsByNote, labelsByNote);
      if (!deferGeometry && !previewReset.has(note._id) && this.cardEls.has(note._id)
          && this.cardRenderKeys.get(note._id) === renderKey
          && !this.unmeasuredCards.has(note._id)) {
        continue;
      }
      for (const key of [...this.pinAliases.keys()]) {
        if (key.startsWith(`${note._id}\u0000`)) this.pinAliases.delete(key);
      }
      this.#renderCard(note, stamp, availableWidth);
      this.cardRenderKeys.set(note._id, renderKey);
    }
    for (const [id, el] of [...this.cardEls]) {
      if (!seenCards.has(id)) {
        this.cardResizeObserver?.unobserve(el);
        el.remove();
        this.cardEls.delete(id);
        this.cardSizes.delete(id);
        this.unmeasuredCards.delete(id);
        this.cardViews.delete(id);
        this.cardRenderKeys.delete(id);
        this.autoSizes.delete(id);
        this.autoOrigins.delete(id);
        this.sizingDirty.delete(id);
        this.autoPreviewIds.delete(id);
        this.manualPreviewIds.delete(id);
      }
    }
    for (const pin of this.pinLayer.querySelectorAll("[data-anchor-id]")) {
      if (!seenCards.has(pin.dataset.noteId)) pin.remove();
    }
    this.#renderBoardPins();
    this.#syncPinSelection();
    this.#syncPinPopover();

    for (const [id, el] of [...this.labelEls]) {
      if (!seenLabels.has(id)) { el.remove(); this.labelEls.delete(id); }
    }
    if (this.linkPlacement?.source && !this.cardEls.has(this.linkPlacement.source.id)) this.cancelLinkTool();
    if (this.hoverNoteId && !this.cardEls.has(this.hoverNoteId)) this.hoverNoteId = null;
    if (this.focusedNoteId && !this.cardEls.has(this.focusedNoteId)) this.focusedNoteId = null;
    const chooserTarget = this.routeChooserTarget;
    if (chooserTarget && (!this.cardEls.has(chooserTarget.noteId)
        || !this.linksById.has(chooserTarget.linkId))) {
      this.#closeRouteChooser();
    }

    if (!deferGeometry) this.refreshGeometry();
    else for (const id of this.cardEls.keys()) this.unmeasuredCards.add(id);
    this.#syncFloatingToolbar();
  }

  refreshGeometry() {
    this.boxMapCache = null;
    // A deferred render (the app builds the canvas detached, then reconnects it) must measure
    // the finished cards on the connected pass. Do not let a detached fallback or a stale cache
    // position pins after remount, even when an existing ResizeObserver sees no size change.
    if (this.unmeasuredCards.size) {
      for (const id of this.unmeasuredCards) this.cardSizes.delete(id);
    }
    if (!this.hasCentered && this.notes.length && this.root.clientWidth && this.root.clientHeight) {
      this.#centerOnContent();
      this.hasCentered = true;
    }
    // Size/position every dirty card before pins and threads read the boxes, so the whole
    // board uses one coherent geometry pass.
    this.#applyAutoGeometry(this.root.clientWidth > 0 ? this.root.clientWidth : null);
    this.#applyTransform();
    this.#flushLinkDraw();
    // Bind the overlay resize observer before the card observer so UI tests that stub the
    // global ResizeObserver still receive card-size callbacks (the card observer is created last).
    this.#bindGeometryResize();
    if (!this.cardResizeObserver && typeof ResizeObserver === "function") {
      this.cardResizeObserver = new ResizeObserver(entries => {
        // Drop only the cards that actually changed size; a plain drag keeps its cached box.
        if (!entries?.length) this.cardSizes.clear();
        else for (const entry of entries) {
          const id = entry.target?.dataset?.id;
          if (!id) continue;
          this.cardSizes.delete(id);
          // Content-driven size changes (font swap, image decode, editor growth) must be
          // re-measured. The applied result is stable, so this cannot loop indefinitely.
          this.autoSizes.delete(id);
          this.sizingDirty.add(id);
        }
        this.#queueLinkDraw();
      });
      for (const card of this.cardEls.values()) this.cardResizeObserver.observe(card, { box: "border-box" });
    }
  }

  /**
   * Screen-space overlays stay inside the canvas when the app window or canvas root resizes.
   * Both listeners belong to the canvas instance and are removed in disconnectGeometry().
   */
  #bindGeometryResize() {
    const view = this.root.ownerDocument.defaultView;
    if (view && !this.windowResize) {
      this.windowResize = () => {
        this.#repositionFloatingPopoverOnResize();
        this.#paintBackground();
      };
      view.addEventListener("resize", this.windowResize);
    }
    if (!this.rootResizeObserver && typeof ResizeObserver === "function") {
      this.rootResizeObserver = new ResizeObserver(() => {
        this.#repositionFloatingPopoverOnResize();
        this.#paintBackground();
      });
      this.rootResizeObserver.observe(this.root, { box: "border-box" });
    }
  }

  #unbindGeometryResize() {
    if (this.windowResize) {
      this.root.ownerDocument.defaultView?.removeEventListener("resize", this.windowResize);
      this.windowResize = null;
    }
    this.rootResizeObserver?.disconnect();
    this.rootResizeObserver = null;
  }

  #repositionFloatingPopoverOnResize() {
    this.#syncSelectionBar();
    if (this.floatingPopover.hidden) return;
    const anchor = this.floatingPopoverAnchor;
    const rootRect = this.root.getBoundingClientRect();
    if (!anchor?.isConnected || !this.root.isConnected
        || rootRect.width <= 0 || rootRect.height <= 0) {
      this.#closeFloatingPopover();
      return;
    }
    this.#positionFloatingPopover(anchor, this.floatingPopover);
  }

  disconnectGeometry() {
    this.dispose();
    this.cardResizeObserver?.disconnect();
    this.cardResizeObserver = null;
    this.#unbindGeometryResize();
    if (this.groupPinDropTimer !== null) {
      globalThis.clearTimeout(this.groupPinDropTimer);
      this.groupPinDropTimer = null;
    }
    this.pendingGroupPinMoves.clear();
    this.groupPinOverrides.clear();
    if (this.linkDrawTimer !== null) this.linkDrawCancel?.(this.linkDrawTimer);
    this.linkDrawTimer = null;
    this.#closeFloatingPopover();
    this.#closePinPopover();
    this.floatingToolbar.hidden = true;
    this.floatingToolbar.replaceChildren();
    this.floatingToolbarSignature = "none";
    if (this.threadFrame !== null) this.root.ownerDocument.defaultView.cancelAnimationFrame(this.threadFrame);
    if (this.zoomFrame !== null) this.root.ownerDocument.defaultView.cancelAnimationFrame(this.zoomFrame);
    this.threadFrame = this.threadTime = null;
    this.zoomFrame = null;
    this.#stopEdgePan();
    this.root.ownerDocument.defaultView?.clearTimeout(this.wheelHintTimer);
    if (this.wheelEdit?.timer) this.root.ownerDocument.defaultView?.clearTimeout(this.wheelEdit.timer);
    this.wheelEdit = null;
    this.threads.clear();
    this.pinDrag = null;
    this.#cancelPinDragFrame();
    this.#cancelPinInteraction();
    this.#clearPendingPinDrop();
    this.pinTarget = null;
    this.snappedPinEl = null;
    this.movingThreads.clear();
    this.#closeRouteChooser();
    this.#clearRouteDrop();
    this.sizingListeners?.abort?.();
    this.sizingListeners = null;
    this.sizingDisposed = true;
    if (this.ownsMeasure) this.measure?.dispose?.();
  }

  /** Releases canvas-owned appearance paint nodes; safe to call more than once. */
  dispose() {
    this.#disposeBackgroundPainter();
    this.#closePinPopover();
  }

  setDimMatch(dimMatch) {
    this.dimMatch = dimMatch;
    for (const note of this.notes ?? []) {
      this.cardEls.get(note._id)?.classList.toggle("jn-dimmed", !dimMatch(note));
    }
    this.#drawLinks();
    this.#syncFloatingToolbar();
  }

  #warnReadOnly() {
    ui.notifications?.warn(t("JN.TopBar.Offline"));
  }

  /** True when another client (or another tab) currently owns the editing lease. */
  #isLocked(noteId) {
    return noteIsLocked(noteId);
  }

  #linkLocked(link) {
    return !!link && (
      (typeof link.sourceId === "string" && this.#isLocked(link.sourceId))
      || (typeof link.targetId === "string" && this.#isLocked(link.targetId))
    );
  }

  /** Public lock check used by JournalApp before mounting the editor. */
  isNoteLocked(noteId) {
    return this.#isLocked(noteId);
  }

  /** Structural identity for skipping unchanged card DOM during a document update. */
  #cardRenderKey(note, stamp, availableWidth = null, pinsByNote = null, labelsByNote = null) {
    const appearance = this.#resolveNoteAppearance(note._id);
    const stampAppearance = typeof this.callbacks.resolveStampAppearance === "function"
      ? this.callbacks.resolveStampAppearance(note._id) : null;
    const preview = this.#isLocked(note._id) ? getNotePreview(note._id) : null;
    const system = note.system ?? {};
    const card = this.layout.cards?.[note._id] ?? null;
    const attachedPins = pinsByNote ? (pinsByNote.get(note._id) ?? []) : [];
    const attachedLabels = labelsByNote ? (labelsByNote.get(note._id) ?? []) : [];
    const pinAppearances = Object.keys(card?.anchors ?? {}).map(anchorId =>
      JSON.stringify(this.#resolvePinAppearance?.({ attached: true, noteId: note._id, anchorId }) ?? null));
    const lock = this.#isLocked(note._id) ? getNoteEditor(note._id) : null;
    const author = game.users?.get?.(system.authorId);
    const stampKey = stamp
      ? `${stamp.dataset?.stampLabelId ?? ""}:${stamp.dataset?.sealCorner ?? ""}:${stamp.getAttribute?.("style") ?? ""}`
      : "";
    return [
      system.body ?? "",
      system.revision ?? 0,
      system.layout ?? "",
      JSON.stringify(system.skin ?? {}),
      JSON.stringify(system.template ?? null),
      JSON.stringify(system.attachment ?? null),
      appearance?.key ?? (appearance ? JSON.stringify(appearance) : ""),
      JSON.stringify(stampAppearance),
      JSON.stringify(pinAppearances),
      preview?.sequence ?? "",
      preview?.body ?? "",
      JSON.stringify(card),
      JSON.stringify(attachedPins),
      JSON.stringify(attachedLabels),
      Number.isFinite(availableWidth) ? String(availableWidth) : "full",
      this.fontVersion,
      this.imageVersion,
      this.#isLocked(note._id) ? 1 : 0,
      lock?.userName ?? "",
      lock?.leaseToken ?? "",
      this.editingNoteId === note._id ? 1 : 0,
      this.readOnly ? 1 : 0,
      this.dimMatch(note) ? 1 : 0,
      this.selectedNoteIds.has(note._id) || this.selectedNoteId === note._id ? 1 : 0,
      author?.color ?? "",
      stampKey
    ].join("|");
  }

  #renderCard(note, stamp, availableWidth = null) {
    const cardData = this.layout.cards?.[note._id] ?? { x: 0, y: 0, rotation: 0 };
    const locked = this.#isLocked(note._id);
    const editing = this.editingNoteId === note._id;
    const preview = locked ? getNotePreview(note._id) : null;
    const sanitizer = globalThis.foundry?.utils?.cleanHTML;
    const appearance = this.#resolveNoteAppearance(note._id);
    const width = availableWidth ?? (this.root.clientWidth > 0 ? this.root.clientWidth : null);
    const view = createCardView(note, {
      readOnly: this.readOnly || locked,
      preview,
      card: cardData,
      sanitizer: typeof sanitizer === "function" ? sanitizer : undefined,
      t,
      appearance,
      renderNote: appearance ? this.#noteRenderer() : null,
      document: this.root.ownerDocument,
      measure: this.measure,
      availableWidth: width
    });

    let el = this.cardEls.get(note._id);
    if (!el) {
      el = document.createElement("div");
      el.className = "jn-card";
      el.dataset.id = note._id;
      el.tabIndex = 0;
      el.innerHTML = `
        <div class="jn-lock-badge" role="status" hidden>
          <i class="fa-solid fa-lock" aria-hidden="true"></i>
          <span class="jn-lock-text"></span>
          <button type="button" class="jn-lock-unlock" hidden></button>
        </div>
        <div class="jn-card-paper">
          <div class="jn-note-body"></div>
        </div>
        <div class="jn-card-stamps"></div>
        <svg class="jn-card-canonical-stamp" aria-hidden="true"></svg>
        <b class="jn-card-resize"></b>
      `;
      el.querySelector(".jn-lock-unlock").addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        void this.#confirmUnlock(note._id);
      });
      // R2: a placeholder is an entry point into the editor. It must be handled before the
      // canvas double-click path so a single click selects that slot for replacement.
      el.querySelector(".jn-note-body").addEventListener("click", event => {
        const placeholder = event.target.closest?.("[data-jn-placeholder]");
        if (!placeholder) return;
        event.preventDefault();
        event.stopPropagation();
        const id = el.dataset.id;
        if (this.readOnly) return this.#warnReadOnly();
        if (this.#isLocked(id)) return this.#warnLocked();
        const slot = placeholder.dataset.jnPlaceholder;
        if (!slot) return;
        this.#requestEdit(id, { clientX: event.clientX, clientY: event.clientY }, { slot });
      });
      this.world.appendChild(el);
      this.cardEls.set(note._id, el);
      this.cardResizeObserver?.observe(el, { box: "border-box" });
    }
    // Capture the prior rendered box before replacing size/content. It is only used to
    // initialize a missing autoSizeOrigin once, never written back on each frame.
    const previousBox = this.#cardBox(note._id);

    el.className = [
      ...view.classes,
      this.selectedNoteIds.has(note._id) || note._id === this.selectedNoteId ? "selected" : "",
      locked ? "jn-being-edited" : "",
      editing ? "jn-editing" : "",
      this.dimMatch(note) ? "" : "jn-dimmed"
    ].filter(Boolean).join(" ");

    for (const [property, value] of Object.entries(view.cssVars)) {
      el.style.setProperty(property, value);
    }
    // The board geometry code and selection outline still read the short token.
    el.style.setProperty("--jn-rotation", view.cssVars["--jn-note-rotation"]);

    if (!view.canonical && view.skin.torn) {
      el.style.setProperty("--jn-tear", tearPolygon(note._id));
      el.dataset.tearSeed = String(tearSeed(note._id));
    } else {
      el.style.removeProperty("--jn-tear");
      delete el.dataset.tearSeed;
    }

    // Any render can change the paper's intrinsic size, so the next geometry pass re-measures.
    this.cardSizes.delete(note._id);
    this.cardViews.set(note._id, view);

    const author = game.users.get(note.system.authorId);
    el.style.setProperty("--jn-author-color", author?.color ?? "#8d8d97");

    // Fold the canonical paper material/effects into the one host paper rectangle. This never
    // touches the card root, source surface, selection outline or resize handle.
    this.#applyCanonicalNotePaper(el.querySelector(".jn-card-paper"), view);
    this.#applyNoteDiagnostics(el, view);

    // Never rebuild the rendered body under an open editor: a remote update must not reset the
    // caret, selection, IME composition or undo history. The read body is simply hidden by CSS.
    const content = el.querySelector(".jn-note-body");
    if (!editing && content.innerHTML !== view.html) content.innerHTML = view.html;
    if (view.effectiveLayout === "profile") {
      const portrait = content.querySelector("img");
      if (portrait) portrait.classList.add("jn-profile-portrait");
    }
    // Measure/apply size and origin-derived position before pins consume the box.
    this.#applyCardSizing(note, cardData, view, el, { previousBox, availableWidth: width });

    const badge = el.querySelector(".jn-lock-badge");
    badge.hidden = !locked;
    if (locked) {
      const lease = getNoteEditor(note._id);
      const name = String(lease?.userName ?? "").trim();
      el.querySelector(".jn-lock-text").textContent = name
        ? t("JN.Lock.Editing", { name })
        : t("JN.Lock.SomeoneEditing");
      const unlock = el.querySelector(".jn-lock-unlock");
      unlock.hidden = !game.user?.isGM;
      unlock.textContent = t("JN.Lock.Unlock");
      unlock.setAttribute("aria-label", t("JN.Lock.UnlockNote", { name: name || t("JN.Lock.Someone") }));
    }

    const stampSlot = el.querySelector(".jn-card-stamps");
    el.dataset.jnLegacyStamp = stamp ? "1" : "0";
    if (stamp) el.dataset.sealCorner = stamp.dataset.sealCorner;
    else delete el.dataset.sealCorner;
    stampSlot.replaceChildren(...(stamp ? [stamp] : []));
    // The canonical slot is decoration only: it sits outside the paper/body, never contributes
    // to measurement and is skipped while a projected legacy label still owns the visual.
    this.#paintCanonicalStamp(note, el, { legacyStamp: !!stamp });
    // Pin projection measures the finished paper. Measuring before the body above was populated
    // cached a placeholder, leaving links on an auto-sized note far from its pin.
    this.#renderCardPins(el, note, cardData, resolveAttachment(note));
  }

  /**
   * Sizing/geometry listeners. Input, image decode and font readiness all invalidate cached
   * automatic results; the dirty set is flushed by the existing one-frame link draw scheduler.
   */
  #bindSizingEvents() {
    const view = this.root.ownerDocument.defaultView;
    const Abort = view?.AbortController ?? globalThis.AbortController;
    const controller = Abort ? new Abort() : null;
    this.sizingListeners = controller;
    const options = controller ? { signal: controller.signal, capture: true } : true;
    this.root.addEventListener("input", ev => {
      const card = ev.target?.closest?.(".jn-card");
      const id = card?.dataset?.id;
      if (!id || !this.cardEls.has(id)) return;
      this.autoSizes.delete(id);
      this.sizingDirty.add(id);
      this.#queueLinkDraw();
    }, options);
    const mediaChanged = ev => {
      const ownerId = ev?.target?.closest?.(".jn-card")?.dataset?.id ?? "";
      if (ownerId && this.cardEls.has(ownerId)) {
        // Only the owning card's measurement changes; keep the rest of the board cached.
        this.cardSizes.delete(ownerId);
        this.autoSizes.delete(ownerId);
        this.sizingDirty.add(ownerId);
        this.#queueLinkDraw();
        this.scheduleGeometry();
        return;
      }
      this.imageVersion += 1;
      this.#invalidateAllAutoSizing();
    };
    this.root.addEventListener("load", ev => {
      if (ev.target?.tagName === "IMG") mediaChanged(ev);
    }, options);
    this.root.addEventListener("error", ev => {
      if (ev.target?.tagName === "IMG") mediaChanged(ev);
    }, options);

    const doc = this.root.ownerDocument;
    const fonts = doc.fonts;
    const fontReady = () => {
      if (this.sizingDisposed) return;
      this.fontVersion += 1;
      this.#invalidateAllAutoSizing();
    };
    if (fonts?.ready?.then) Promise.resolve(fonts.ready).then(fontReady, () => {});
    if (typeof fonts?.addEventListener === "function") {
      fonts.addEventListener("loadingdone", fontReady);
      controller.signal.addEventListener("abort",
        () => fonts.removeEventListener("loadingdone", fontReady), { once: true });
    }
  }

  #invalidateAllAutoSizing() {
    this.autoSizes.clear();
    for (const id of this.cardEls.keys()) this.sizingDirty.add(id);
    this.#queueLinkDraw();
  }

  /** The editor's textarea is the freshest body while typing; readers use the preview view. */
  #viewForAutoSize(note, view, el, availableWidth = null) {
    if (this.editingNoteId !== note?._id) return view;
    const input = el?.querySelector?.(".jn-source-input");
    if (!input || typeof input.value !== "string") return view;
    const cardData = this.layout.cards?.[note._id] ?? null;
    const sanitizer = globalThis.foundry?.utils?.cleanHTML;
    const appearance = this.#resolveNoteAppearance(note._id);
    return createCardView(note, {
      readOnly: false,
      preview: { body: input.value },
      card: cardData,
      sanitizer: typeof sanitizer === "function" ? sanitizer : undefined,
      t,
      appearance,
      renderNote: appearance ? this.#noteRenderer() : null,
      document: this.root.ownerDocument,
      measure: this.measure,
      availableWidth: Number.isFinite(availableWidth) && availableWidth > 0
        ? availableWidth : (this.root.clientWidth > 0 ? this.root.clientWidth : null)
    });
  }

  /**
   * Content height of the mounted in-place source, independent of the card's current
   * minimum height. The mirror is in flow and includes its 20 px padding, so this can be
   * used directly as a paper-height floor. Returns 0 when no editor is mounted or layout
   * cannot be measured (detached/jsdom cards).
   */
  #editorContentHeight(note, el) {
    if (!note || this.editingNoteId !== note._id) return 0;
    const inner = el?.querySelector?.(".jn-source-mirror-inner");
    const mirror = inner ?? el?.querySelector?.(".jn-source-mirror");
    const height = Number(mirror?.offsetHeight ?? 0);
    return Number.isFinite(height) && height > 0 ? Math.ceil(height) : 0;
  }

  #computeAutoSize(note, view, availableWidth = null) {
    const available = Number.isFinite(availableWidth) && availableWidth > 0
      ? availableWidth
      : (this.root.clientWidth > 0 ? this.root.clientWidth : undefined);
    // Canonical output supplies its own measured proposal (renderer policy, rendered height).
    // It is a proposal only: the existing auto/manual/origin seam still owns persistence.
    if (view?.canonical && view.measurement) {
      const key = [
        "canonical", view.measurement.key ?? "",
        available ?? "full", this.fontVersion, this.imageVersion
      ].join("|");
      const cached = this.autoSizes.get(note._id);
      if (cached?.key === key) return { ...cached.size };
      const proposal = view.measurement;
      const width = Math.min(AUTO_MAX_WIDTH, Math.max(1,
        Number.isFinite(proposal.width) ? proposal.width : 220));
      let height = Math.max(AUTO_MIN_HEIGHT,
        Number.isFinite(proposal.height) ? proposal.height : AUTO_MIN_HEIGHT);
      if (proposal.measured !== true) {
        // No real height was available (delayed image/font, test adapter). Keep the readable
        // legacy content height rather than clipping a long note at the policy floor.
        const fallbackMeasure = typeof this.measure === "function"
          ? payload => {
              const result = this.measure(payload);
              return result === null || result === undefined ? undefined : result;
            }
          : this.measure;
        const fallback = computeAutoSize({
          parsed: view.parsed,
          layout: view.effectiveLayout ?? view.parsed.effectiveLayout,
          skin: view.skin,
          measure: fallbackMeasure,
          availableWidth: available,
          html: view.html
        });
        height = Math.max(height, fallback.height);
      }
      const bounded = { width, height };
      this.autoSizes.set(note._id, { key, size: bounded });
      return { ...bounded };
    }
    const key = autoSizeCacheKey({
      parsed: view.parsed,
      layout: view.parsed.effectiveLayout,
      skin: view.skin,
      availableWidth: available,
      fontVersion: this.fontVersion,
      imageVersion: this.imageVersion
    });
    const cached = this.autoSizes.get(note._id);
    if (cached?.key === key) return { ...cached.size };
    const size = computeAutoSize({
      parsed: view.parsed,
      // A selected-but-invalid Profile renders Plain, so its dimensions follow Plain steps.
      layout: view.parsed.effectiveLayout,
      skin: view.skin,
      measure: this.measure,
      availableWidth: available,
      html: view.html
    });
    const bounded = {
      width: Math.min(AUTO_MAX_WIDTH, Math.max(1, size.width)),
      height: Math.max(AUTO_MIN_HEIGHT, size.height)
    };
    this.autoSizes.set(note._id, { key, size: bounded });
    return { ...bounded };
  }

  #autoOriginFor(noteId, cardData, previousBox, width, height, rotation) {
    const baseX = Number.isFinite(cardData?.x) ? cardData.x : 0;
    const baseY = Number.isFinite(cardData?.y) ? cardData.y : 0;
    if (validAutoOrigin(cardData?.autoSizeOrigin)) {
      const origin = { x: cardData.autoSizeOrigin.x, y: cardData.autoSizeOrigin.y };
      this.autoOrigins.set(noteId, { origin, baseX, baseY });
      return origin;
    }
    const known = this.autoOrigins.get(noteId);
    if (known && known.baseX === baseX && known.baseY === baseY) return known.origin;
    const fallback = previousBox && previousBox.w > 0 && previousBox.h > 0
      ? previousBox
      : {
        x: baseX,
        y: baseY,
        w: width,
        h: height,
        rotation
      };
    const origin = originFromBox(fallback, rotation);
    this.autoOrigins.set(noteId, { origin, baseX, baseY });
    return origin;
  }

  /**
   * Applies one card's geometry. Automatic mode derives x/y from the stable origin and the
   * final rendered box; manual mode keeps the normal top-left and only grows vertically.
   * The caller owns cache invalidation and the surrounding refresh of pins/threads.
   */
  #applyCardSizing(note, cardData, view, el, { previousBox = null, mode = null, availableWidth = null } = {}) {
    if (!note || !el || !view) return false;
    // Only schema-v2 notes own measured sizing. Old test/import cards keep their measured box
    // and stored top-left; they are never rendered in a real v2 world and must not gain an
    // automatic origin or persisted dimensions.
    const managed = typeof note.system?.body === "string" || note.system?.schemaVersion === 2;
    if (!managed) {
      el.classList.remove("jn-sized");
      el.style.left = `${Number.isFinite(cardData?.x) ? cardData.x : 0}px`;
      el.style.top = `${Number.isFinite(cardData?.y) ? cardData.y : 0}px`;
      const measuredW = el.offsetWidth > 0 ? el.offsetWidth
        : Number.isFinite(cardData?.width) && cardData.width > 0 ? cardData.width : 220;
      const measuredH = el.offsetHeight > 0 ? el.offsetHeight
        : Number.isFinite(cardData?.height) && cardData.height > 0 ? cardData.height : AUTO_MIN_HEIGHT;
      if (el.isConnected) {
        this.cardSizes.set(note._id, { w: measuredW, h: measuredH });
        this.unmeasuredCards.delete(note._id);
      } else {
        this.unmeasuredCards.add(note._id);
      }
      this.sizingDirty.delete(note._id);
      return true;
    }
    // While a resize gesture is live (or its write is in flight), keep the user's inline
    // manual dimensions even if a ResizeObserver or document update arrives.
    if (!mode && this.manualPreviewIds.has(note._id)) {
      const width = el.offsetWidth > 0 ? el.offsetWidth
        : Number.parseFloat(el.style.width) || 220;
      const height = el.offsetHeight > 0 ? el.offsetHeight
        : Number.parseFloat(el.style.minHeight) || AUTO_MIN_HEIGHT;
      if (el.isConnected) {
        this.cardSizes.set(note._id, { w: width, h: height });
        this.unmeasuredCards.delete(note._id);
      }
      this.sizingDirty.delete(note._id);
      return true;
    }
    const requested = mode === "auto" || (!mode && this.autoPreviewIds.has(note._id))
      ? autoSizing()
      : cardData?.sizing;
    const manual = requested?.mode === "manual"
      ? clampManualSizing(requested)
      : null;
    const rotation = Number.isFinite(cardData?.rotation) ? cardData.rotation : view.rotation ?? 0;

    let width;
    let minimumHeight;
    if (manual) {
      width = manual.width;
      minimumHeight = manual.minHeight;
      el.classList.add("jn-sized");
    } else {
      const renderedView = this.#viewForAutoSize(note, view, el, availableWidth);
      const auto = this.#computeAutoSize(note, renderedView, availableWidth);
      width = auto.width;
      minimumHeight = auto.height;
      el.classList.remove("jn-sized");
    }
    el.style.width = `${width}px`;
    // While editing, the source mirror owns the true content height. In automatic mode this
    // normally matches the measured preview; in manual mode it is the only thing that can grow
    // the card, so long edits never become an internal textarea scrollbar or get clipped.
    const editorHeight = this.#editorContentHeight(note, el);
    if (editorHeight > minimumHeight) minimumHeight = editorHeight;
    el.style.minHeight = `${minimumHeight}px`;

    // Read the finished box once. With real layout this includes any content that grows past
    // the minimum; detached/jsdom cards fall back to the requested dimensions.
    const measuredW = el.offsetWidth > 0 ? el.offsetWidth : width;
    const measuredH = el.offsetHeight > 0 ? el.offsetHeight : minimumHeight;

    let x;
    let y;
    if (manual) {
      x = Number.isFinite(cardData?.x) ? cardData.x : 0;
      y = Number.isFinite(cardData?.y) ? cardData.y : 0;
    } else {
      const origin = this.#autoOriginFor(note._id, cardData, previousBox, width, minimumHeight, rotation);
      const next = translateForAutoOrigin({ origin, w: measuredW, h: measuredH, rotation });
      x = next.x;
      y = next.y;
    }
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;

    if (el.isConnected) {
      this.cardSizes.set(note._id, { w: measuredW, h: measuredH });
      this.unmeasuredCards.delete(note._id);
    } else {
      this.unmeasuredCards.add(note._id);
    }
    this.sizingDirty.delete(note._id);
    this.boxMapCache = null;
    return true;
  }

  /** One dirty-card sizing pass; called at the start of refreshGeometry. */
  #applyAutoGeometry(availableWidth = null) {
    if (!this.sizingDirty.size) return;
    for (const id of [...this.sizingDirty]) {
      const note = this.notesById.get(id);
      const el = this.cardEls.get(id);
      const view = this.cardViews.get(id);
      if (!note || !el || !view || this.manualPreviewIds.has(id)) {
        this.sizingDirty.delete(id);
        continue;
      }
      this.#applyCardSizing(note, this.layout.cards?.[id] ?? {}, view, el, { availableWidth });
      this.#paintCanonicalStamp(note, el, { legacyStamp: el.dataset.jnLegacyStamp === "1" });
    }
  }

  /** Local immediate automatic preview while the setCardSizing write is in flight. */
  #previewAutomatic(ids) {
    const requested = Array.isArray(ids) ? ids : [];
    for (const id of requested) {
      const note = this.notesById.get(id);
      const el = this.cardEls.get(id);
      const view = this.cardViews.get(id);
      if (!note || !el || !view) continue;
      this.manualPreviewIds.delete(id);
      this.autoPreviewIds.add(id);
      this.autoSizes.delete(id);
      this.sizingDirty.add(id);
      this.#applyCardSizing(note, this.layout.cards?.[id] ?? {}, view, el, { mode: "auto" });
      this.#paintCanonicalStamp(note, el, { legacyStamp: el.dataset.jnLegacyStamp === "1" });
    }
    this.#queueLinkDraw();
  }

  /** Pins are an experimental world feature; an unset legacy setting still means enabled. */
  #pinsOn() {
    if (typeof this.pinsEnabled === "boolean") return this.pinsEnabled;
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

  #pinRenderer() {
    const render = this.appearance?.renderers?.renderPin;
    return typeof render === "function" ? render : null;
  }

  #resolvePinAppearance(context) {
    const resolve = this.callbacks?.resolvePinAppearance;
    if (typeof resolve !== "function" || !this.#pinRenderer()) return null;
    try {
      const value = resolve(context);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  #resolvePinDefault() {
    const resolve = this.callbacks?.resolvePinDefault;
    if (typeof resolve !== "function" || !this.#pinRenderer()) return null;
    try {
      const value = resolve();
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  #renderCanonicalPin(appearance, point) {
    const render = this.#pinRenderer();
    if (!render || !appearance) return null;
    try {
      return render({
        appearance,
        point: { x: point.x, y: point.y },
        zoom: this.view.k || 1,
        document: this.root.ownerDocument
      });
    } catch {
      return null;
    }
  }

  /**
   * Replace the legacy CSS head with the renderer's detached SVG. The button remains centered
   * on the logical point and owns the hit target; the art is a pointer-transparent child placed
   * by the definition's normalized attachment.
   */
  #applyCanonicalPin(pin, appearance, point) {
    const result = this.#renderCanonicalPin(appearance, point);
    if (!result?.fragment || !result.artBox || !result.hitBox) return false;
    const doc = this.root.ownerDocument;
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
    pin.dataset.pinDefinition = String(appearance.definitionId ?? "");
    pin.dataset.pinDefinitionId = String(appearance.definitionId ?? "");
    pin.dataset.pinPlayerId = appearance.playerId == null ? "" : String(appearance.playerId);
    pin.dataset.pinArtExtent = String(Math.min(artBox.width, artBox.height));
    pin.dataset.pinArtOffsetX = String(artBox.x - point.x);
    pin.dataset.pinArtOffsetY = String(artBox.y - point.y);
    pin.append(art);
    this.#sizeCanonicalPin(pin, result.hitBox.width, result.hitBox.height);
    return true;
  }

  #sizeCanonicalPin(pin, width, height) {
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
  #syncCanonicalPinSizes() {
    const k = this.view.k || 1;
    for (const pin of this.pinLayer.querySelectorAll(".jn-pin-appearance")) {
      const extent = Number(pin.dataset.pinArtExtent);
      if (!Number.isFinite(extent)) continue;
      const size = Math.max(PIN_SCREEN_HIT_SIZE / k, extent);
      this.#sizeCanonicalPin(pin, size, size);
    }
  }

  #pinContextForElement(pin) {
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
      return { attached: false, pinId, noteId: this.layout.pins?.[pinId]?.noteId ?? "" };
    }
    return null;
  }

  // --- Selected-pin / future-pin popover -------------------------------------------------------
  // Screen-space, owned by the canvas root. Writes are immediate object writes; this surface
  // never stores x/y, attachment or anchor identity and never participates in undo.

  #pinPopoverDefinitions() {
    const list = this.appearance?.definitions?.list;
    if (typeof list !== "function") return [];
    try {
      const values = list({ kind: "pin" });
      return Array.isArray(values) ? values.filter(definition => definition?.id) : [];
    } catch {
      return [];
    }
  }

  #pinDefinitionLabel(definition) {
    if (!definition) return "";
    if (definition.labelKey) return t(definition.labelKey);
    return String(definition.label ?? definition.id ?? "");
  }

  #pinStoredForContext(context) {
    const resolve = this.callbacks?.resolvePinStored;
    if (typeof resolve !== "function") return null;
    try {
      const value = resolve(context);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  #pinDefaultStored() {
    const resolve = this.callbacks?.resolvePinDefaultStored;
    if (typeof resolve !== "function") return null;
    try {
      const value = resolve();
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  #pinValueKey(value) {
    if (Array.isArray(value)) return `[${value.map(item => this.#pinValueKey(item)).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.keys(value).sort().map(key =>
        `${JSON.stringify(key)}:${this.#pinValueKey(value[key])}`).join(",")}}`;
    }
    return JSON.stringify(value ?? null);
  }

  #pinPresets() {
    const list = this.appearance?.presets?.list?.();
    if (!Array.isArray(list)) return [];
    return list.filter(preset => preset?.values?.pin
      && typeof preset.id === "string" && !preset.id.startsWith("journalinator:"));
  }

  #pinPersonalPresetId() {
    const userId = String(globalThis.game?.user?.id ?? "local").toLowerCase();
    const prefix = `user-${userId}:pin-`;
    let index = 1;
    const used = new Set((this.appearance?.presets?.list?.() ?? []).map(preset => preset?.id));
    while (used.has(`${prefix}${index}`)) index += 1;
    return `${prefix}${index}`;
  }

  #pinCardPlayerState(state) {
    const entries = state.mode === "default"
      ? [{
          stored: this.#pinDefaultStored(),
          resolved: this.#resolvePinDefault()
        }]
      : (state.contexts ?? []).map(item => ({
          stored: this.#pinStoredForContext(item.context),
          resolved: item.resolved ?? this.#resolvePinAppearance(item.context)
        }));
    const definitions = [];
    const players = [];
    for (const entry of entries) {
      const stored = entry.stored ?? null;
      definitions.push(stored?.definitionId ?? entry.resolved?.definitionId ?? null);
      players.push(Object.hasOwn(stored ?? {}, "playerId")
        ? stored.playerId
        : (entry.resolved?.playerId ?? null));
    }
    const same = values => values.length > 0 && values.every(value => value === values[0]);
    return {
      entries,
      definitionId: same(definitions) ? definitions[0] : null,
      playerId: same(players) ? players[0] : null,
      playerColor: same(players) ? (entries[0]?.resolved?.playerColor ?? null) : null,
      mixedDefinition: !same(definitions),
      mixedPlayer: !same(players),
      singleStored: entries.length === 1 ? entries[0].stored ?? null : null,
      resolved: entries[0]?.resolved ?? null
    };
  }

  #pinPreview(definition, current, values = null) {
    const render = this.#pinRenderer();
    if (typeof render !== "function") return null;
    const stored = values && typeof values === "object" ? values : null;
    const defaults = definition?.defaults ?? {};
    const playerId = stored && Object.hasOwn(stored, "playerId")
      ? stored.playerId
      : (current?.playerId ?? null);
    const playerColor = playerId && current?.playerId && playerId !== current.playerId
      ? null : current?.playerColor;
    const resolvedPlayerColor = playerColor
      ?? (playerId ? this.#pinPlayers().find(entry => entry.id === playerId)?.color : null);
    const appearance = {
      definitionId: stored?.definitionId ?? definition?.id ?? current?.definitionId
        ?? "journalinator:pin-enamel",
      playerId,
      ...(resolvedPlayerColor ? { playerColor: resolvedPlayerColor } : {}),
      artwork: defaults.artwork ?? current?.artwork ?? { type: "builtin", style: "enamel" },
      size: defaults.size ?? current?.size ?? { width: 20, height: 20 },
      attachment: defaults.attachment ?? current?.attachment ?? { x: 0.5, y: 0.5 }
    };
    let result;
    try {
      result = render({
        appearance, point: { x: 0, y: 0 }, zoom: 1, document: this.root.ownerDocument
      });
    } catch {
      return null;
    }
    if (!result?.fragment || !result.artBox) return null;
    const box = result.artBox;
    const svg = this.root.ownerDocument.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "jn-pin-style-preview");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.setAttribute("viewBox", `${box.x} ${box.y} ${box.width} ${box.height}`);
    svg.setAttribute("width", "36");
    svg.setAttribute("height", "36");
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.append(result.fragment);
    return svg;
  }

  #pinPlayers() {
    let list = null;
    const getPlayers = this.callbacks?.getPinPlayers;
    if (typeof getPlayers === "function") {
      try { list = getPlayers(); } catch { list = null; }
    }
    if (!list) {
      const users = globalThis.game?.users;
      if (users && typeof users[Symbol.iterator] === "function") list = [...users];
      else if (Array.isArray(users?.contents)) list = users.contents;
      else if (Array.isArray(users)) list = users;
    }
    if (list instanceof Map) list = [...list.values()];
    else if (!Array.isArray(list) && Array.isArray(list?.contents)) list = list.contents;
    else if (list && !Array.isArray(list) && typeof list[Symbol.iterator] !== "function") {
      list = Object.values(list);
    }
    const values = Array.isArray(list) ? list : list ? [...list] : [];
    return values
      .map(user => ({
        id: user?.id ?? user?._id ?? "",
        name: user?.name ?? user?.id ?? "",
        color: normalizeHex(user?.color)
      }))
      .filter(user => user.id && user.color);
  }

  #pinPopoverResolved() {
    const state = this.pinPopover;
    if (!state) return null;
    if (state.mode === "default") return this.#resolvePinDefault();
    return state.resolved
      ?? state.contexts?.find(item => item.resolved)?.resolved
      ?? null;
  }

  #pinPopoverSelected(definitionId, resolved) {
    return String(definitionId) === String(resolved?.definitionId ?? "");
  }

  #pinPresetSelected(preset, current) {
    if (!current || current.mixedDefinition || current.mixedPlayer) return false;
    const stored = current.singleStored;
    if (!stored) return false;
    const values = preset?.values?.pin ?? null;
    if (!values) return false;
    return this.#pinValueKey(stored) === this.#pinValueKey(values);
  }

  #pinSetStatus(key, { error = false, args = null } = {}) {
    const state = this.pinPopover;
    if (!state) return;
    state.status = { text: key ? t(key, args ?? undefined) : "", error };
    const status = this.pinPopoverElement?.querySelector(".jn-pin-menu-status");
    if (!status) return;
    status.textContent = state.status.text;
    status.dataset.state = error ? "error" : "ok";
    status.hidden = !state.status.text;
  }

  #pinMakePreviewTile(doc, definition, current, values = null, unavailable = false) {
    const tile = doc.createElement("span");
    tile.className = "jn-pin-preview-tile";
    const preview = unavailable ? null : this.#pinPreview(definition, current, values);
    if (preview) tile.append(preview);
    else {
      const fallback = doc.createElement("span");
      fallback.className = "jn-pin-preview-missing";
      fallback.textContent = "?";
      fallback.setAttribute("aria-hidden", "true");
      tile.append(fallback);
    }
    return tile;
  }

  #pinMakeStyleRow(doc, { id = null, preset = null, label, definition, current, selected, unavailable = false }) {
    const row = doc.createElement("button");
    row.type = "button";
    row.className = "jn-pin-style-option"
      + (selected ? " jn-pin-style-selected" : "")
      + (unavailable ? " jn-pin-style-unavailable" : "");
    if (id) row.dataset.definitionId = id;
    if (preset) row.dataset.presetId = preset.id;
    row.setAttribute("title", label);
    row.setAttribute("aria-label", label);
    row.setAttribute("aria-pressed", selected ? "true" : "false");
    row.append(this.#pinMakePreviewTile(doc, definition, current,
      preset?.values?.pin ?? null, unavailable));
    const text = doc.createElement("span");
    text.className = "jn-pin-style-label";
    text.textContent = label;
    row.append(text);
    const check = doc.createElement("span");
    check.className = "jn-pin-style-check";
    check.setAttribute("aria-hidden", "true");
    check.textContent = selected ? "\u2713" : "";
    row.append(check);
    if (preset) {
      row.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        this.#applyPinPreset(preset);
      });
    } else {
      row.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        this.#writePinLook({ definitionId: id });
      });
    }
    return row;
  }

  #pinMakePresetRow(doc, preset, current) {
    const known = new Set(this.#pinPopoverDefinitions().map(definition => definition.id));
    const values = preset.values.pin;
    const defId = values.definitionId ?? null;
    const missing = defId && !known.has(defId);
    const definition = defId ? this.#pinPopoverDefinitions()
      .find(item => item.id === defId) : null;
    const label = missing
      ? `${preset.label ?? preset.id} \u2014 ${t("JN.Pin.MissingDefinition", { id: defId })}`
      : String(preset.label ?? preset.id);
    const selected = this.#pinPresetSelected(preset, current);
    const holder = doc.createElement("div");
    holder.className = "jn-pin-preset-row";
    holder.dataset.presetId = preset.id;
    const row = this.#pinMakeStyleRow(doc, {
      preset, label, definition, current, selected, unavailable: !!missing
    });
    row.classList.add("jn-pin-preset-option");
    const more = doc.createElement("button");
    more.type = "button";
    more.className = "jn-pin-preset-more";
    more.dataset.presetId = preset.id;
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.setAttribute("aria-label", t("JN.Pin.PresetMoreActions"));
    more.setAttribute("title", t("JN.Pin.PresetMoreActions"));
    more.textContent = "\u22ef";
    const actions = doc.createElement("div");
    actions.className = "jn-pin-preset-actions";
    actions.setAttribute("role", "menu");
    actions.hidden = true;
    const rename = doc.createElement("button");
    rename.type = "button";
    rename.setAttribute("role", "menuitem");
    rename.className = "jn-pin-preset-rename";
    rename.textContent = t("JN.Pin.PresetRename");
    rename.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      this.#renamePinPreset(preset);
    });
    const remove = doc.createElement("button");
    remove.type = "button";
    remove.setAttribute("role", "menuitem");
    remove.className = "jn-pin-preset-delete";
    remove.textContent = t("JN.Pin.PresetDelete");
    remove.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      this.#deletePinPreset(preset);
    });
    actions.append(rename, remove);
    more.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      const open = actions.hidden;
      actions.hidden = !open;
      more.setAttribute("aria-expanded", String(open));
    });
    holder.append(row);
    const userId = String(globalThis.game?.user?.id ?? "local").toLowerCase();
    if (preset.id.startsWith(`user-${userId}:`)) holder.append(more, actions);
    return holder;
  }

  #renderPinPopover() {
    const state = this.pinPopover;
    const el = this.pinPopoverElement;
    if (!state || !el) return false;
    const resolved = this.#pinPopoverResolved();
    if (!resolved) {
      this.#closePinPopover();
      return false;
    }
    state.resolved = resolved;
    if (state.mode === "pin") {
      state.contexts = (state.contexts ?? []).map(item => ({
        ...item,
        resolved: this.#resolvePinAppearance(item.context) ?? item.resolved
      }));
      state.resolved = state.contexts.find(item => item.resolved)?.resolved ?? resolved;
    } else {
      state.resolved = this.#resolvePinDefault() ?? resolved;
    }
    state.current = this.#pinCardPlayerState(state);
    const current = state.current;
    const doc = this.root.ownerDocument;
    const escape = value => globalThis.foundry?.utils?.escapeHTML?.(String(value ?? ""))
      ?? String(value ?? "");
    const definitions = this.#pinPopoverDefinitions();
    const known = new Set(definitions.map(definition => definition.id));
    const missingId = current.definitionId && !known.has(current.definitionId)
      ? String(current.definitionId) : null;
    const selectedCount = state.mode === "pin" ? (state.contexts?.length ?? 0) : 0;
    const header = t(state.mode === "default" ? "JN.Pin.DefaultAppearance" : "JN.Pin.Appearance");
    const contextLabel = state.mode === "default"
      ? t("JN.Pin.ForNewPins")
      : t("JN.Pin.ForSelectedPins", { count: selectedCount });
    const styleLabel = t("JN.Pin.Style");
    const colorLabel = t("JN.Pin.Color");
    const status = state.status ?? { text: "", error: false };
    el.dataset.mode = state.mode;
    el.setAttribute("aria-label", header);
    el.innerHTML = `
      <section class="jn-pin-menu">
        <div class="jn-pin-popover-head">
          <div class="jn-pin-menu-heading">
            <b class="jn-pin-popover-title">${escape(header)}</b>
            <span class="jn-pin-menu-context jn-pin-context-label">${escape(contextLabel)}</span>
          </div>
          <button type="button" class="jn-pin-popover-close" aria-label="${escape(t("JN.Toolbar.Close"))}"
            title="${escape(t("JN.Toolbar.Close"))}">\u00d7</button>
        </div>
        <div class="jn-pin-menu-scroll">
          <div class="jn-pin-menu-section-title">${escape(t("JN.Pin.RegisteredTypes"))}</div>
          <div class="jn-pin-style-list" role="group" aria-label="${escape(styleLabel)}"></div>
          <div class="jn-pin-preset-section" hidden>
            <div class="jn-pin-menu-section-title">${escape(t("JN.Pin.PersonalPresets"))}</div>
            <div class="jn-pin-preset-list" role="group" aria-label="${escape(t("JN.Pin.PersonalPresets"))}"></div>
          </div>
          <div class="jn-pin-color-section">
            <div class="jn-pin-menu-section-title">${escape(colorLabel)}</div>
            <div class="jn-pin-color-row" role="group" aria-label="${escape(colorLabel)}"></div>
          </div>
        </div>
        <div class="jn-pin-menu-footer">
          <button type="button" class="jn-pin-save-preset" hidden></button>
          <span class="jn-pin-menu-status" role="status" aria-live="polite"
            data-state="${status.error ? "error" : "ok"}"${status.text ? "" : " hidden"}>${escape(status.text)}</span>
        </div>
      </section>
    `;
    const close = el.querySelector(".jn-pin-popover-close");
    close.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      this.#closePinPopover({ restoreFocus: true });
    });

    const list = el.querySelector(".jn-pin-style-list");
    for (const definition of definitions) {
      const label = this.#pinDefinitionLabel(definition);
      const selected = !current.mixedDefinition && this.#pinPopoverSelected(definition.id, current);
      list.append(this.#pinMakeStyleRow(doc, {
        id: definition.id, label, definition, current, selected
      }));
    }
    if (missingId) {
      const label = `${t("JN.Pin.Unavailable")}: ${missingId}`;
      list.append(this.#pinMakeStyleRow(doc, {
        id: missingId,
        label,
        definition: null,
        current,
        selected: !current.mixedDefinition,
        unavailable: true
      }));
    }

    const presets = this.#pinPresets();
    const section = el.querySelector(".jn-pin-preset-section");
    const presetList = el.querySelector(".jn-pin-preset-list");
    if (presets.length) {
      section.hidden = false;
      for (const preset of presets) {
        presetList.append(this.#pinMakePresetRow(doc, preset, current));
      }
    }

    const colorRow = el.querySelector(".jn-pin-color-row");
    for (const player of this.#pinPlayers()) {
      const swatch = doc.createElement("button");
      swatch.type = "button";
      const selected = !current.mixedPlayer && String(current.playerId ?? "") === player.id;
      swatch.className = "jn-pin-player-swatch"
        + (selected ? " jn-pin-player-selected" : "");
      swatch.dataset.playerId = player.id;
      swatch.setAttribute("title", player.name);
      swatch.setAttribute("aria-label", player.name);
      swatch.setAttribute("aria-pressed", String(selected));
      swatch.style.background = player.color;
      const check = doc.createElement("span");
      check.className = "jn-pin-color-check";
      check.setAttribute("aria-hidden", "true");
      check.textContent = selected ? "\u2713" : "";
      swatch.append(check);
      swatch.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        this.#writePinLook({ playerId: player.id });
      });
      colorRow.append(swatch);
    }
    const creator = doc.createElement("button");
    creator.type = "button";
    const creatorSelected = !current.mixedPlayer && current.playerId === null;
    creator.className = "jn-pin-creator-color"
      + (creatorSelected ? " jn-pin-player-selected" : "");
    creator.dataset.pinCreator = "true";
    creator.setAttribute("aria-pressed", String(creatorSelected));
    creator.textContent = t("JN.Pin.UseCreatorColor");
    creator.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      this.#writePinLook({ playerId: null });
    });
    colorRow.append(creator);

    const save = el.querySelector(".jn-pin-save-preset");
    if (state.mode === "pin" && selectedCount === 1) {
      save.hidden = false;
      save.textContent = t("JN.Pin.SaveAsPreset");
      save.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        this.#savePinPreset();
      });
    }

    this.#stylePinPopover(el);
    return true;
  }

  #stylePinPopover(el) {
    Object.assign(el.style, {
      position: "absolute", zIndex: "40", boxSizing: "border-box",
      width: "340px", maxWidth: "calc(100% - 12px)", padding: "0", borderRadius: "8px",
      background: "var(--jn-sc-panel, #2b2a2e)", color: "var(--jn-sc-text, #f3eddf)",
      boxShadow: "0 8px 28px rgba(0, 0, 0, .48)", fontSize: "12px", lineHeight: "1.35",
      userSelect: "none", overflow: "hidden"
    });
  }

  #pinAnchorRect(anchor) {
    if (anchor?.getBoundingClientRect) {
      const rect = anchor.getBoundingClientRect();
      if (rect && (rect.width || rect.height)) return rect;
    }
    const rootRect = this.root.getBoundingClientRect();
    const state = this.pinPopover;
    const point = state?.mode === "pin" && state.ref ? this.#pinPoint(state.ref) : null;
    if (point) {
      const k = this.view.k || 1;
      const size = PIN_SCREEN_HIT_SIZE;
      return {
        left: (Number(rootRect.left) || 0) + this.view.x + point.x * k - size / 2,
        top: (Number(rootRect.top) || 0) + this.view.y + point.y * k - size / 2,
        width: size, height: size, right: 0, bottom: 0
      };
    }
    const width = Number(rootRect.width) || 0;
    return {
      left: (Number(rootRect.left) || 0) + Math.max(0, width - 348),
      top: (Number(rootRect.top) || 0) + 48, width: 0, height: 0, right: 0, bottom: 0
    };
  }

  #positionPinPopover(anchor) {
    const el = this.pinPopoverElement;
    if (!el || !this.pinPopover) return;
    this.#stylePinPopover(el);
    const rootRect = this.root.getBoundingClientRect();
    const anchorRect = this.#pinAnchorRect(anchor);
    const measured = el.getBoundingClientRect();
    const width = Number(measured?.width) || 340;
    const height = Number(measured?.height) || 360;
    const margin = 6;
    const gap = 8;
    const rootWidth = Number(rootRect.width) || 0;
    const rootHeight = Number(rootRect.height) || 0;
    const anchorLeft = anchorRect.left - rootRect.left;
    const anchorTop = anchorRect.top - rootRect.top;
    let left = anchorLeft + (Number(anchorRect.width) || 0) + gap;
    if (left + width > rootWidth - margin) left = anchorLeft - width - gap;
    const maxLeft = Math.max(margin, rootWidth - width - margin);
    left = Math.max(margin, Math.min(left, maxLeft));
    let top = anchorTop + (Number(anchorRect.height) || 0) / 2 - height / 2;
    const maxTop = Math.max(margin, rootHeight - height - margin);
    top = Math.max(margin, Math.min(top, maxTop));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.maxWidth = `${Math.max(260, Math.min(360, rootWidth - margin * 2))}px`;
    if (rootHeight > 0) el.style.maxHeight = `${Math.max(160, rootHeight - margin * 2)}px`;
    el.style.overflow = "hidden";
  }

  #bindPinPopoverDismiss() {
    const doc = this.root.ownerDocument;
    this.pinPopoverDismiss = event => {
      if (!this.pinPopover) return;
      if (this.pinPopoverElement?.contains?.(event.target)) return;
      // Foundry's DialogV2 and FilePicker are body-mounted. A pointer press inside them must
      // not close the dropdown that launched the prompt.
      if (event.target?.closest?.(".application, dialog, .dialog, .filepicker")) return;
      this.#closePinPopover();
    };
    this.pinPopoverKeydown = event => {
      if (event.key !== "Escape" || !this.pinPopover) return;
      if (event.target?.closest?.(".application, dialog, .dialog, .filepicker")) return;
      event.preventDefault();
      event.stopPropagation();
      this.#closePinPopover({ restoreFocus: true });
    };
    doc.addEventListener("pointerdown", this.pinPopoverDismiss, true);
    doc.addEventListener("keydown", this.pinPopoverKeydown, true);
  }

  #openPinPopover({ mode, context = null, contexts = null, anchor = null, ref = null, resolved = null }) {
    const el = this.pinPopoverElement;
    if (!el) return false;
    this.#closePinPopover();
    const list = Array.isArray(contexts) ? contexts.filter(item => item?.context) : null;
    this.pinPopover = {
      mode,
      context,
      contexts: list,
      anchor,
      ref,
      resolved,
      current: null,
      status: null
    };
    el.hidden = false;
    el.dataset.mode = mode;
    if (!this.#renderPinPopover()) return false;
    this.#bindPinPopoverDismiss();
    this.#positionPinPopover(anchor);
    return true;
  }

  #closePinPopover({ restoreFocus = false } = {}) {
    const doc = this.root.ownerDocument;
    if (this.pinPopoverDismiss) {
      doc.removeEventListener("pointerdown", this.pinPopoverDismiss, true);
      this.pinPopoverDismiss = null;
    }
    if (this.pinPopoverKeydown) {
      doc.removeEventListener("keydown", this.pinPopoverKeydown, true);
      this.pinPopoverKeydown = null;
    }
    const state = this.pinPopover;
    this.pinPopover = null;
    const wasDefault = state?.mode === "default";
    const el = this.pinPopoverElement;
    if (el) {
      el.hidden = true;
      el.replaceChildren();
      el.removeAttribute("style");
      delete el.dataset.mode;
    }
    if (wasDefault) this.callbacks?.onPinPopoverClosed?.();
    if (restoreFocus && state?.anchor?.isConnected) {
      state.anchor.focus?.({ preventScroll: true });
    }
  }

  #refreshPinPopover() {
    if (!this.pinPopover) return;
    const el = this.pinPopoverElement;
    const scrollTop = el?.querySelector?.(".jn-pin-menu-scroll")?.scrollTop ?? 0;
    const active = this.root.ownerDocument?.activeElement ?? null;
    let focus = null;
    if (el && active && el.contains(active)) {
      const same = [...el.querySelectorAll(active.tagName)]
        .filter(node => node.className === active.className);
      const index = same.indexOf(active);
      if (index >= 0) focus = { tag: active.tagName, className: active.className, index };
    }
    this.#renderPinPopover();
    const scroll = el?.querySelector?.(".jn-pin-menu-scroll");
    if (scroll) scroll.scrollTop = scrollTop;
    if (focus && el) {
      const same = [...el.querySelectorAll(focus.tag)]
        .filter(node => node.className === focus.className);
      same[focus.index]?.focus?.({ preventScroll: true });
    }
    this.#positionPinPopover(this.pinPopover?.anchor ?? null);
  }

  #updatePinTargets(fields) {
    const state = this.pinPopover;
    if (!state) return false;
    if (state.mode === "default") {
      const update = this.callbacks?.onUpdatePinDefault;
      if (typeof update !== "function") return false;
      try {
        return Promise.resolve(update(fields));
      } catch {
        return Promise.resolve(false);
      }
    }
    const contexts = (state.contexts ?? []).map(item => item.context);
    if (!contexts.length) return false;
    const batch = this.callbacks?.onUpdatePinAppearanceBatch;
    if (typeof batch === "function") {
      try {
        return Promise.resolve(batch(contexts, fields));
      } catch {
        return Promise.resolve(false);
      }
    }
    const update = this.callbacks?.onUpdatePinAppearance;
    if (typeof update !== "function") return Promise.resolve(false);
    return Promise.all(contexts.map(context => {
      try { return Promise.resolve(update(context, fields)); }
      catch { return Promise.resolve(false); }
    })).then(results => results.every(value => value !== false));
  }

  #writePinLook(fields) {
    const state = this.pinPopover;
    if (!state) return false;
    this.#pinSetStatus("");
    return Promise.resolve(this.#updatePinTargets(fields)).then(ok => {
      if (this.pinPopover !== state) return false;
      if (!ok) {
        this.#pinSetStatus("JN.Pin.ApplyFailed", { error: true });
        return false;
      }
      this.#refreshPinPopover();
      this.#pinSetStatus("JN.Pin.Applied");
      return true;
    }).catch(() => {
      if (this.pinPopover === state) this.#pinSetStatus("JN.Pin.ApplyFailed", { error: true });
      return false;
    });
  }

  #applyPinPreset(preset) {
    const values = preset?.values?.pin;
    if (!values) return false;
    const fields = JSON.parse(JSON.stringify(values));
    return this.#writePinLook(fields);
  }

  async #promptPinPresetName(title, initial = "") {
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    if (typeof DialogV2?.prompt !== "function") return null;
    const escape = value => globalThis.foundry?.utils?.escapeHTML?.(String(value ?? ""))
      ?? String(value ?? "");
    const value = await DialogV2.prompt({
      window: { title },
      content: `<input type="text" name="value" autofocus value="${escape(initial)}">`,
      render: (_event, dialog) => {
        const input = dialog.element.querySelector('input[name="value"]');
        input?.focus();
        input?.select();
      },
      ok: {
        label: t("JN.Common.OK"),
        callback: (_event, button) => button.form.elements.value.value.trim()
      },
      rejectClose: false
    });
    return typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : null;
  }

  async #savePinPreset() {
    const state = this.pinPopover;
    if (!state || state.mode !== "pin" || (state.contexts?.length ?? 0) !== 1) return false;
    const presets = this.appearance?.presets;
    if (!presets || typeof presets.register !== "function") {
      this.#pinSetStatus("JN.Pin.PresetSaveFailed", { error: true });
      return false;
    }
    const name = await this.#promptPinPresetName(t("JN.Pin.PresetNameTitle"),
      t("JN.Pin.PresetDefaultName"));
    if (!name || this.pinPopover !== state) return false;
    const stored = this.#pinStoredForContext(state.contexts[0].context);
    // A preset must copy stored inputs, never resolved fallback paint. A pin that has never
    // been styled has no stored PinSettings yet, so there is nothing meaningful to save.
    if (!stored || typeof stored !== "object" || !Object.keys(stored).length) {
      this.#pinSetStatus("JN.Pin.PresetSaveNoStored", { error: true });
      return false;
    }
    const preset = {
      version: 1,
      id: this.#pinPersonalPresetId(),
      label: name,
      values: { pin: JSON.parse(JSON.stringify(stored)) },
      unset: []
    };
    try {
      await presets.register(preset, { persist: true });
      if (this.pinPopover !== state) return true;
      this.#refreshPinPopover();
      this.#pinSetStatus("JN.Pin.PresetSaved");
      return true;
    } catch {
      if (this.pinPopover === state) this.#pinSetStatus("JN.Pin.PresetSaveFailed", { error: true });
      return false;
    }
  }

  async #renamePinPreset(preset) {
    const state = this.pinPopover;
    const presets = this.appearance?.presets;
    if (!state || !preset || typeof presets?.register !== "function") return false;
    const name = await this.#promptPinPresetName(t("JN.Pin.PresetRenameTitle"),
      String(preset.label ?? preset.id));
    if (!name || this.pinPopover !== state) return false;
    try {
      await presets.register({ ...preset, label: name }, { persist: true });
      if (this.pinPopover !== state) return true;
      this.#refreshPinPopover();
      this.#pinSetStatus("JN.Pin.PresetRenamed");
      return true;
    } catch {
      if (this.pinPopover === state) this.#pinSetStatus("JN.Pin.PresetRenameFailed", { error: true });
      return false;
    }
  }

  async #deletePinPreset(preset) {
    const state = this.pinPopover;
    const presets = this.appearance?.presets;
    if (!state || !preset || typeof presets?.remove !== "function") return false;
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    let confirmed = false;
    if (typeof DialogV2?.confirm === "function") {
      confirmed = await DialogV2.confirm({
        window: { title: t("JN.Pin.PresetDeleteTitle") },
        content: `<p>${globalThis.foundry?.utils?.escapeHTML?.(
          t("JN.Pin.PresetDeleteConfirm", { name: String(preset.label ?? preset.id) })
        ) ?? t("JN.Pin.PresetDeleteConfirm", { name: String(preset.label ?? preset.id) })}</p>`
      });
    }
    if (!confirmed || this.pinPopover !== state) return false;
    try {
      const removed = await presets.remove(preset.id);
      if (this.pinPopover !== state) return true;
      this.#refreshPinPopover();
      this.#pinSetStatus(removed ? "JN.Pin.PresetDeleted" : "JN.Pin.PresetDeleteFailed",
        { error: removed !== true });
      return removed === true;
    } catch {
      if (this.pinPopover === state) this.#pinSetStatus("JN.Pin.PresetDeleteFailed", { error: true });
      return false;
    }
  }

  #syncPinPopover() {
    const state = this.pinPopover;
    if (!state) return;
    if (state.mode === "default") {
      this.#refreshPinPopover();
      return;
    }
    const pins = [...this.pinLayer.querySelectorAll("[data-pin-ref]")];
    const contexts = [];
    for (const item of state.contexts ?? []) {
      const pin = pins.find(candidate => candidate.dataset.pinRef === item.ref);
      if (!pin) continue;
      contexts.push({ ...item, pin, anchor: pin,
        resolved: this.#resolvePinAppearance(item.context) ?? item.resolved });
    }
    if (!contexts.length) {
      this.#closePinPopover();
      return;
    }
    state.contexts = contexts;
    state.ref = contexts.length === 1 ? contexts[0].ref : null;
    state.anchor = contexts[0].pin;
    this.#refreshPinPopover();
  }

  /**
   * Paper pins live outside `.jn-card-main`, so the torn clip-path, paper glow and selection
   * outline never hide their hit areas. They are positioned in normalized card coordinates and
   * therefore rotate/resize with the card without any per-frame JavaScript.
   */
  #renderCardPins(el, note, cardData, attachment) {
    for (const pin of this.pinLayer.querySelectorAll(`[data-note-id="${note._id}"][data-anchor-id]`)) pin.remove();
    const anchors = cardData?.anchors && typeof cardData.anchors === "object" ? cardData.anchors : {};
    const enabled = this.#pinsOn();
    el.classList.toggle("jn-pins-disabled", !enabled);
    el.dataset.pinStyle = attachment.pinStyle || "default";
    if (!enabled) {
      return;
    }
    // Do not measure an anchor-less card here: tests and startup can bind late, and caching a
    // placeholder height before the card is laid out would place every later pin incorrectly.
    if (!Object.keys(anchors).length) return;
    const box = this.#cardBox(note._id);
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
        this.pinAliases.set(`${note._id}\u0000${candidate.anchorId}`, canonical.anchorId);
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
      if (this.pinInteraction?.mode === "move" && this.pinInteraction.sourceRef === pin.dataset.pinRef
          || this.pendingPinDrop?.ref === pin.dataset.pinRef) {
        pin.style.visibility = "hidden";
      }
      pin.dataset.anchorKind = main ? "main" : "minor";
      pin.dataset.pinStyle = style;
      pin.dataset.pinStyleKey = styleKey;
      if (main && anchor.createdBy) {
        const creator = game.users?.get?.(anchor.createdBy);
        if (creator?.color) pin.style.setProperty("--jn-pin-color", creator.color);
      }
      pin.style.left = `${world.x}px`;
      pin.style.top = `${world.y}px`;
      const base = t(main ? "JN.Pin.Main" : "JN.Pin.Minor");
      pin.setAttribute("aria-label", base);
      const pinAppearance = this.#resolvePinAppearance({
        attached: true, noteId: note._id, anchorId
      });
      if (pinAppearance) this.#applyCanonicalPin(pin, pinAppearance, world);
      pins.push(pin);
    }
    this.pinLayer.append(...pins);
  }

  #renderBoardPins() {
    for (const pin of this.pinLayer.querySelectorAll(".jn-board-pin-control:not(.jn-moving-pin)")) pin.remove();
    for (const [id, data] of Object.entries(this.layout.pins ?? {})) {
      const owner = data.noteId ? this.cardEls.get(data.noteId) : null;
      if (data.noteId && !owner) continue;
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = "jn-pin jn-pin-main jn-pin-style-enamel jn-board-pin-control";
      pin.dataset.pinRef = boardPinRef(id);
      if (this.pinInteraction?.mode === "move" && this.pinInteraction.sourceRef === pin.dataset.pinRef
          || this.pendingPinDrop?.ref === pin.dataset.pinRef) {
        pin.style.visibility = "hidden";
      }
      pin.dataset.noteId = data.noteId ?? "";
      pin.setAttribute("aria-label", t("JN.Pin.Minor"));
      this.pinLayer.append(pin);
      const world = owner ? anchorWorld(this.#cardBox(data.noteId), { x: data.x, y: data.y }) : data;
      pin.style.left = `${world.x}px`;
      pin.style.top = `${world.y}px`;
      const canonical = this.#resolvePinAppearance({ attached: false, pinId: id });
      if (canonical) this.#applyCanonicalPin(pin, canonical, world);
    }
  }

  /** All selected pin refs, attached (`n:`) and free/board (`p:`), in stable order. */
  #pinSelectionRefs() {
    const refs = new Set(this.selectedPinRefs);
    if (this.selectedPinRef) refs.add(this.selectedPinRef);
    return [...refs].filter(ref => this.#pinPoint(ref));
  }

  #isMainPinRef(ref) {
    if (typeof ref !== "string" || !ref.startsWith("n:")) return false;
    return ref.slice(ref.indexOf(":", 2) + 1) === "main";
  }

  #setPinSelection(refs, primary = null) {
    this.selectedPinRefs = new Set([...new Set(refs)].filter(ref => this.#pinPoint(ref)));
    this.selectedPinRef = primary && this.selectedPinRefs.has(primary) ? primary : null;
    this.#syncPinSelection();
  }

  /** Selected pins get a persistent ring and an accessible label explaining the delete keys. */
  #syncPinSelection() {
    const pins = this.pinLayer.querySelectorAll("[data-pin-ref]");
    const valid = new Set([...pins].map(pin => pin.dataset.pinRef));
    if (this.selectedPinRef && !valid.has(this.selectedPinRef)) this.selectedPinRef = null;
    // A hovered pin that a render removed must not keep owning Delete/Backspace through a stale
    // ref; otherwise the next press is swallowed as an empty no-op.
    if (this.hoverPinRef && !valid.has(this.hoverPinRef)) this.hoverPinRef = null;
    for (const ref of this.selectedPinRefs) {
      if (!valid.has(ref)) this.selectedPinRefs.delete(ref);
    }
    const selected = new Set(this.selectedPinRefs);
    if (this.selectedPinRef) selected.add(this.selectedPinRef);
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
    const status = this.pinSelectionStatus;
    if (status) {
      const count = [...selected].filter(ref => valid.has(ref)).length;
      status.hidden = this.selectionMode !== "pins" || count === 0;
      if (!status.hidden) status.textContent = t("JN.Pin.SelectionCount", { count });
    }
  }

  #setSelectedPin(ref) {
    this.selectedPinRef = ref ?? null;
    if (ref) this.selectedPinRefs.clear();
    if (this.pinPopover?.mode === "pin" && ref && this.pinPopover.ref !== ref) {
      this.#closePinPopover();
    }
    this.#syncPinSelection();
  }

  #clearPinSelection() {
    this.selectedPinRef = null;
    this.selectedPinRefs.clear();
    this.#syncPinSelection();
  }

  /** Pins-only click: replace the selection, or add/remove one ref with Ctrl/Cmd. */
  #applyPinClick(ref, additive) {
    if (!ref || !this.#pinPoint(ref)) return;
    // Excluded mains are not selectable through either click or box selection.
    if (this.selectionMode === "pins" && this.excludeMainPins && this.#isMainPinRef(ref)) return;
    if (additive) {
      const refs = new Set(this.#pinSelectionRefs());
      if (refs.has(ref)) refs.delete(ref); else refs.add(ref);
      const list = [...refs];
      this.#setSelection([], null, [], list);
      this.#setPinSelection(list, refs.has(ref) ? ref : (list[0] ?? null));
      return;
    }
    this.#setSelection([], null, [], [ref]);
    this.#setPinSelection([ref], ref);
  }

  /**
   * Unique affected owners and free pins for a pin group drag. Two pins on one note contribute
   * that note once; free board pins move by the same world delta independently.
   */
  #pinGroupOrigins(refs) {
    const origins = new Map();
    const freeOrigins = new Map();
    const ownerIds = new Set();
    for (const ref of refs) {
      const point = this.#pinPoint(ref);
      if (!point) continue;
      const noteId = this.#pinOwnerNoteId(ref);
      if (noteId && this.cardEls.has(noteId)) ownerIds.add(noteId);
      else if (ref.startsWith("p:")) freeOrigins.set(ref, { x: point.x, y: point.y });
    }
    for (const noteId of ownerIds) {
      const box = this.#cardBox(noteId);
      const stored = this.layout.cards?.[noteId] ?? {};
      origins.set(noteId, {
        x: box.x,
        y: box.y,
        storedX: Number.isFinite(stored.x) ? stored.x : box.x,
        storedY: Number.isFinite(stored.y) ? stored.y : box.y,
        auto: stored.sizing?.mode !== "manual" || !stored.sizing
      });
    }
    const locked = this.readOnly || [...ownerIds].some(id => this.#isLocked(id));
    return { origins, freeOrigins, ownerIds, locked };
  }

  #pinSelectionDrag(ref, ev) {
    const additive = ev.ctrlKey || ev.metaKey;
    const current = this.#pinSelectionRefs();
    const refs = additive
      ? [...new Set([...current, ref])]
      : (current.includes(ref) ? current : [ref]);
    const plan = this.#pinGroupOrigins(refs);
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

  #previewPinGroupDrag(drag, ev) {
    if (!drag || drag.locked) return;
    const dx = (ev.clientX - drag.sx) / this.view.k;
    const dy = (ev.clientY - drag.sy) / this.view.k;
    for (const [id, origin] of drag.origins) {
      const el = this.cardEls.get(id);
      if (!el) continue;
      el.style.left = `${origin.x + dx}px`;
      el.style.top = `${origin.y + dy}px`;
    }
    if (drag.freeOrigins.size) {
      this.groupPinOverrides = new Map([...drag.freeOrigins].map(([ref, origin]) => [
        ref, { x: origin.x + dx, y: origin.y + dy, nx: 0, ny: 0, movable: true }
      ]));
    }
    this.#queueLinkDraw();
  }

  #restorePinGroupDrag(drag) {
    if (!drag) return;
    for (const [id, origin] of drag.origins) {
      const el = this.cardEls.get(id);
      if (!el) continue;
      el.style.left = `${origin.x}px`;
      el.style.top = `${origin.y}px`;
    }
    for (const ref of drag.freeOrigins.keys()) this.groupPinOverrides.delete(ref);
    this.#flushLinkDraw();
  }

  /**
   * One grouped move: owner notes are written through the canonical card-move batch, then free
   * pins move by the same world delta. Any lock/read-only/refused write restores all previews and
   * reports failure, never a partial success.
   */
  async #commitPinGroupDrag(drag, ev) {
    if (!drag) return false;
    if (this.readOnly) {
      this.#restorePinGroupDrag(drag);
      this.#warnReadOnly();
      return false;
    }
    if ([...drag.origins.keys()].some(id => this.#isLocked(id))) {
      this.#restorePinGroupDrag(drag);
      this.#warnLocked();
      return false;
    }
    const dx = (ev.clientX - drag.sx) / this.view.k;
    const dy = (ev.clientY - drag.sy) / this.view.k;
    const moves = [];
    for (const [id, origin] of drag.origins) {
      const el = this.cardEls.get(id);
      const liveX = Number.parseFloat(el?.style.left);
      const liveY = Number.parseFloat(el?.style.top);
      const x = origin.auto && Number.isFinite(liveX) ? origin.storedX + (liveX - origin.x) : liveX;
      const y = origin.auto && Number.isFinite(liveY) ? origin.storedY + (liveY - origin.y) : liveY;
      if (Number.isFinite(x) && Number.isFinite(y)) moves.push({ noteId: id, x, y });
    }
    const freeTargets = new Map([...drag.freeOrigins].map(([ref, origin]) => [
      ref, { x: origin.x + dx, y: origin.y + dy }
    ]));
    let noteWrite = null;
    const noteCallback = moves.length > 1 ? this.callbacks.onMoveCards : this.callbacks.onMoveCard;
    if (moves.length && typeof noteCallback !== "function") {
      this.#restorePinGroupDrag(drag);
      ui.notifications?.warn(t("JN.Pin.MoveRejected"));
      return false;
    }
    if (moves.length > 1) noteWrite = this.callbacks.onMoveCards?.(moves);
    else if (moves.length === 1) {
      noteWrite = this.callbacks.onMoveCard?.(moves[0].noteId, moves[0].x, moves[0].y);
    }
    try {
      const result = await Promise.resolve(noteWrite);
      if (result === false) throw new Error("rejected");
    } catch {
      this.#restorePinGroupDrag(drag);
      ui.notifications?.warn(t("JN.Pin.MoveRejected"));
      return false;
    }
    if (freeTargets.size) {
      this.groupPinOverrides = new Map([...freeTargets].map(([ref, point]) => [
        ref, { ...point, nx: 0, ny: 0, movable: true }
      ]));
      this.pendingGroupPinMoves = freeTargets;
      if (this.groupPinDropTimer !== null) globalThis.clearTimeout(this.groupPinDropTimer);
      this.groupPinDropTimer = globalThis.setTimeout(() => {
        this.groupPinDropTimer = null;
        if (!this.pendingGroupPinMoves.size) return;
        this.pendingGroupPinMoves.clear();
        this.groupPinOverrides.clear();
        this.#flushLinkDraw();
      }, 2000);
      const writes = [];
      for (const [ref, point] of freeTargets) {
        writes.push(this.callbacks.onBoardPinAction?.({
          type: "move", ref, noteId: "", x: point.x, y: point.y
        }));
      }
      Promise.allSettled(writes).then(results => {
        if (!results.some(item => item.status === "rejected" || item.value === false)) return;
        for (const ref of freeTargets.keys()) {
          this.pendingGroupPinMoves.delete(ref);
          this.groupPinOverrides.delete(ref);
        }
        this.#flushLinkDraw();
      });
    }
    return true;
  }

  /** Connected pin links and note-link endpoints touching one removable pin ref. */
  #pinLinkRefsFor(ref) {
    const links = new Set();
    for (const [id, link] of Object.entries(this.layout.pinLinks ?? {})) {
      if (link?.source === ref || link?.target === ref) links.add(`pin:${id}`);
    }
    const split = ref.startsWith("n:") ? ref.indexOf(":", 2) : -1;
    const noteId = split > 2 ? ref.slice(2, split) : "";
    const anchorId = split > 2 ? ref.slice(split + 1) : "";
    for (const note of this.notes ?? []) {
      for (const link of note.system?.links ?? []) {
        if (link?.sourcePinRef === ref || link?.targetPinRef === ref) {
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
  getPinDeletionPlan() {
    const refs = this.#pinSelectionRefs();
    const removable = [];
    const main = [];
    for (const ref of refs) {
      if (this.#isMainPinRef(ref) || this.#pinPoint(ref)?.movable !== true) main.push(ref);
      else removable.push(ref);
    }
    const links = new Set();
    const affectedNoteIds = new Set();
    for (const ref of removable) {
      const noteId = this.#pinOwnerNoteId(ref);
      if (noteId) affectedNoteIds.add(noteId);
      for (const id of this.#pinLinkRefsFor(ref)) {
        links.add(id);
        const [kind, note] = id.split(":");
        if (kind === "note" && note) affectedNoteIds.add(note);
      }
    }
    return { refs, removable, main, connectedLinks: links.size, affectedNoteIds: [...affectedNoteIds] };
  }

  /** Host prompt entry point for Delete/Backspace on a pin selection. */
  requestDeleteSelectedPins() {
    const plan = this.getPinDeletionPlan();
    if (!plan.removable.length) {
      if (plan.main.length) ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
      return plan.main.length > 0;
    }
    if (typeof this.callbacks.onDeletePins === "function") {
      this.callbacks.onDeletePins(plan);
      return true;
    }
    if (plan.removable.length === 1 && !plan.main.length) {
      return this.#deleteTargetPin(plan.removable[0]);
    }
    return false;
  }

  /** Grouped batch delete after the host confirmation. One callback, all refs at once. */
  async deletePins(refs) {
    if (this.readOnly) {
      this.#warnReadOnly();
      return false;
    }
    const list = [...new Set(Array.isArray(refs) ? refs : [])]
      .filter(ref => typeof ref === "string" && this.#pinPoint(ref));
    if (!list.length) return false;
    if (list.some(ref => this.#isMainPinRef(ref) || this.#pinPoint(ref)?.movable !== true)) {
      ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
      return false;
    }
    const owners = [...new Set(list.map(ref => this.#pinOwnerNoteId(ref)).filter(Boolean))];
    const plan = this.getPinDeletionPlan();
    for (const id of plan.affectedNoteIds) owners.push(id);
    if ([...new Set(owners)].some(id => this.#isLocked(id))) {
      this.#warnLocked();
      return false;
    }
    this.#cancelPinInteraction();
    this.#clearRouteDrop();
    const batch = this.callbacks.onDeletePinsBatch;
    let write = null;
    try {
      write = typeof batch === "function"
        ? batch(list)
        : Promise.all(list.map(ref => this.callbacks.onBoardPinAction?.({ type: "delete", ref })));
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
    if (this.selectedPinRef && list.includes(this.selectedPinRef)) this.selectedPinRef = null;
    for (const ref of list) this.selectedPinRefs.delete(ref);
    if (this.hoverPinRef && list.includes(this.hoverPinRef)) this.hoverPinRef = null;
    this.#syncPinSelection();
    return true;
  }

  #pinPoint(ref, boxes = null) {
    if (this.pinOverride?.ref === ref) return this.pinOverride.point;
    if (this.groupPinOverrides.has(ref)) return this.groupPinOverrides.get(ref);
    return resolvePin(ref, this.layout, boxes
      ?? this.#boxMap());
  }

  #syncPinPositions() {
    const boxes = this.#boxMap();
    for (const pin of this.pinLayer.querySelectorAll("[data-pin-ref]")) {
      const point = this.#pinPoint(pin.dataset.pinRef, boxes);
      if (!point) continue;
      pin.style.left = `${point.x}px`;
      pin.style.top = `${point.y}px`;
    }
  }

  #drawPinLinks() {
    for (const [id, link] of this.linksById) if (link.boardPinLink) this.linksById.delete(id);
    const pieces = [];
    const canonicalMounts = [];
    const boxes = this.#boxMap();
    for (const [id, link] of Object.entries(this.layout.pinLinks ?? {})) {
      const start = this.#pinPoint(link.source, boxes), end = this.#pinPoint(link.target, boxes);
      if (!start || !end) continue;
      const canonical = this.#resolveLinkAppearance({ noteId: null, linkId: id, boardPin: true, link });
      const cosmetics = this.#cosmeticsFor(link);
      const slack = canonical && Number.isFinite(Number(canonical.hang))
        ? Number(canonical.hang) : cosmetics.slack;
      const { path: d, center, start: aimedStart, end: aimedEnd } = pinnedThreadPath(
        { ...start, nx: 0, ny: 0 }, { ...end, nx: 0, ny: 0 }, [], null, slack);
      const safeId = foundry.utils.escapeHTML(id);
      const specs = threadLayerSpecs(cosmetics.material, cosmetics.thickness);
      // Same renderer as note links, so every cosmetic (ends, alternating dye, material,
      // pattern) behaves identically on a link drawn between pins.
      const strokes = threadStrokes({ d, cosmetics, start: aimedStart, end: aimedEnd });
      pieces.push(`<g data-pin-link="${safeId}"
        class="${threadClasses({ color: link.color, cosmetics, extra: [this.selectedLinkId === id ? "jn-link-selected" : ""] })}"
        style="${threadStyle(specs)}">
        ${this.#canonicalHostMarkup(canonical, strokes)}
        <path class="jn-pin-link-hit" data-id="${safeId}" d="${d}"/>
        </g>`);
      if (canonical) canonicalMounts.push({ id, appearance: canonical, d, start: aimedStart, end: aimedEnd, fallback: strokes });
      this.linksById.set(id, { ...link, id, sourceId: null, boardPinLink: true,
        mx: center.x, my: center.y, canonicalSlack: slack });
    }
    this.pinLinksSvg.innerHTML = pieces.join("");
    for (const mount of canonicalMounts) {
      const group = [...this.pinLinksSvg.querySelectorAll("g[data-pin-link]")]
        .find(candidate => candidate.dataset.pinLink === mount.id);
      this.#mountCanonicalLink(group, mount.appearance, mount.d, mount.start, mount.end,
        { fallback: mount.fallback });
    }
    this.pinLinkEls = new Map([...this.pinLinksSvg.querySelectorAll("g[data-pin-link]")].map(group => [
      group.dataset.pinLink,
      {
        group,
        lines: [...group.querySelectorAll(".jn-thread-layer")],
        tails: [...group.querySelectorAll(".jn-thread-tail")],
        canonicalLayers: [...group.querySelectorAll(".jn-ap-link-layer, .jn-ap-link-accent-layer")],
        canonicalTails: [...group.querySelectorAll(".jn-ap-link-tail")],
        hit: group.querySelector(".jn-pin-link-hit"),
        slack: this.linksById.get(group.dataset.pinLink)?.canonicalSlack
      }
    ]));
  }

  /**
   * Fast path for a live pin drag: only pin links touching `ref` change, so reuse their group,
   * stroke paths, hit path and label instead of rebuilding every pin-link node.
   */
  #updatePinLinkGeometry(ref, boxes = null) {
    const resolved = boxes ?? this.#boxMap();
    for (const [id, link] of Object.entries(this.layout.pinLinks ?? {})) {
      if (!link || link.source !== ref && link.target !== ref) continue;
      const start = this.#pinPoint(link.source, resolved), end = this.#pinPoint(link.target, resolved);
      const entry = this.pinLinkEls.get(id);
      // A missing endpoint or element means the structure changed under the drag (for example
      // the pin was deleted); fall back to the complete draw rather than leaving stale markup.
      if (!start || !end || !entry) {
        this.#drawPinLinks();
        return;
      }
      const cosmetics = this.#cosmeticsFor(link);
      const slack = Number.isFinite(entry.slack) ? entry.slack : cosmetics.slack;
      const { path: d, center, start: aimedStart, end: aimedEnd } = pinnedThreadPath(
        { ...start, nx: 0, ny: 0 }, { ...end, nx: 0, ny: 0 }, [], null, slack);
      for (const line of entry.lines) line.setAttribute("d", d);
      for (const layer of entry.canonicalLayers ?? []) layer.setAttribute("d", d);
      updateThreadTails(entry.tails, aimedStart, aimedEnd);
      updateThreadTails(entry.canonicalTails, aimedStart, aimedEnd);
      entry.hit?.setAttribute("d", d);
      const stored = this.linksById.get(id);
      if (stored) {
        stored.mx = center.x;
        stored.my = center.y;
      }
    }
  }

  /** Persisted anchor projected onto its card edge. Live pin drags use `pinOverride`. */
  #cardAnchor(noteId, anchorId) {
    if (!validAnchorId(anchorId)) return null;
    const anchors = this.layout.cards?.[noteId]?.anchors;
    const anchor = anchors && Object.hasOwn(anchors, anchorId) ? anchors[anchorId] : null;
    if (!anchor) return null;
    return minorOnEdge(anchor, this.#cardBox(noteId));
  }

  /** World attachment at an anchor's center with its outward normal, matching thread layout. */
  #anchorWorldAttachment(box, anchor) {
    const world = anchorWorld(box, anchor);
    if (!world) return null;
    return { ...world, nx: 0, ny: 0 };
  }

  #anchorAttachment(noteId, box, anchorId) {
    return this.#anchorWorldAttachment(box, this.#cardAnchor(noteId, anchorId));
  }

  #warnLocked() {
    ui.notifications?.warn(t("JN.Lock.LockedAction"));
  }

  /** GM-only force unlock, after the exact confirmation copy. No passphrase is involved. */
  async #confirmUnlock(noteId) {
    if (!game.user?.isGM || !noteId) return false;
    const lease = getNoteEditor(noteId);
    // The mirror carries `userName` from the lease broadcast. Older/stale mirrors may only
    // have `userId`, so resolve that against the user directory before falling back. The
    // dialog must name the actual holder; “someone” is only the last resort.
    const directoryName = lease?.userId ? globalThis.game?.users?.get?.(lease.userId)?.name : "";
    const rawName = String(lease?.userName || directoryName || "").trim();
    // Foundry renders the dialog title as text, so keep the real name unescaped.
    const name = rawName || t("JN.Lock.Someone");
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    let choice = null;
    if (DialogV2?.wait) {
      choice = await DialogV2.wait({
        window: { title: t("JN.Lock.EndTitle", { name }) },
        content: `<p>${t("JN.Lock.EndBody")}</p>`,
        buttons: [
          { action: "cancel", label: t("JN.Common.Cancel"), default: true },
          { action: "unlock", label: t("JN.Lock.UnlockNote") }
        ],
        close: () => null
      });
    } else if (DialogV2?.confirm) {
      choice = await DialogV2.confirm({
        window: { title: t("JN.Lock.EndTitle", { name }) },
        content: `<p>${t("JN.Lock.EndBody")}</p>`
      }) ? "unlock" : null;
    }
    if (choice !== "unlock") return false;
    const reply = await this.requestEditReply({ type: "forceUnlockNote", noteId });
    if (reply?.type === "noteEditForced") {
      this.update(this.notes, this.layout);
    }
    return reply?.type === "noteEditForced";
  }

  /** Requests the shared editor for one note. Locked notes stay readable but never editable. */
  #requestEdit(id, point = null, options = null) {
    if (this.readOnly) return this.#warnReadOnly();
    if (!id) return;
    if (this.#isLocked(id)) return this.#warnLocked();
    this.#setSelection([id], id);
    this.callbacks.onEditNote?.(id, point, options ?? undefined);
  }

  /**
   * JournalApp marks the note whose in-place editor is mounted. While set, card renders keep
   * the editor DOM and the read body untouched; only position/appearance chrome is refreshed.
   */
  setEditingNote(noteId) {
    const previous = this.editingNoteId;
    this.editingNoteId = noteId ?? null;
    for (const id of [previous, this.editingNoteId]) {
      if (!id) continue;
      this.cardEls.get(id)?.classList.toggle("jn-editing", id === this.editingNoteId);
    }
    // The right-side note-control column stays available while editing (R4); only the
    // link inspector replaces it.
    this.#syncSelectionBar();
  }

  mount(slot) {
    slot.appendChild(this.root);
  }

  /** Kept for the app-close path; inline text editing no longer exists. */
  finishInlineText() {}

  #stampImage(labelId, data, url) {
    const image = document.createElement("img");
    image.className = "jn-stamp";
    image.classList.toggle("jn-label-selected", this.selectedLabelIds.has(labelId));
    image.dataset.stampLabelId = labelId;
    image.dataset.sealCorner = isStampCorner(data.corner) ? data.corner : DEFAULT_STAMP_CORNER;
    image.src = url;
    image.alt = t(`JN.Stamp.${data.stamp}`);
    image.style.setProperty("--jn-seal-color", this.#stampColor(data.color));
    // Ink stamps are painted through the glyph's alpha (see stylized.css). Use the resolved
    // absolute src for the mask so a route prefix or the current game URL cannot make the
    // glyph layer fail while leaving a textured square of noise behind.
    const maskUrl = String(image.src || url).replace(/"/g, "%22");
    image.style.setProperty("--jn-stamp-url", `url("${maskUrl}")`);
    let hash = 0;
    for (const ch of String(labelId)) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
    image.style.setProperty("--jn-stamp-tilt", `${(Math.abs(hash) % 17) - 8}deg`);
    image.classList.toggle("jn-stamp-colored", !!data.color);
    image.title = image.alt;
    image.draggable = false;
    return image;
  }

  #renderLabel(id, data) {
    let el = this.labelEls.get(id);
    if (!el) {
      el = document.createElement("div");
      el.className = "jn-label";
      el.dataset.id = id;
      this.world.appendChild(el);
      this.labelEls.set(id, el);
    }
    el.style.left = `${data.x}px`;
    el.style.top = `${data.y}px`;
    el.style.fontSize = `${data.size ?? 14}px`;
    el.style.color = data.color || "";
    el.classList.toggle("jn-label-hidden", !!data.hidden);
    el.classList.toggle("jn-label-selected", this.selectedLabelIds.has(id));
    const url = stampUrl(data.stamp);
    if (url) el.replaceChildren(this.#stampImage(id, data, url));
    else el.textContent = data.text ?? "";
  }

  /** Older links have no pinned side. Route them through the side facing the other card. */
  #facingSide(a, b) {
    return cardEdgeAt(a, { x: b.x + b.w / 2, y: b.y + b.h / 2 }).side;
  }

  /** One card-box map per geometry pass; callers never rebuild it per link/pin. */
  #boxMap() {
    if (this.boxMapCache) return this.boxMapCache;
    this.boxMapCache = new Map([...this.cardEls.keys()].map(id => [id, this.#cardBox(id)]));
    return this.boxMapCache;
  }

  #cardBox(id) {
    const data = this.layout.cards?.[id] ?? { x: 0, y: 0 };
    const el = this.cardEls.get(id);
    const liveX = Number.parseFloat(el?.style.left);
    const liveY = Number.parseFloat(el?.style.top);
    // Width/height change only on render, resize or a ResizeObserver callback. Reusing the last
    // measurement avoids forcing a full board layout on every drag frame (the path endpoints
    // still read live x/y, which is all a card move changes).
    let size = this.cardSizes.get(id);
    if (!size) {
      // Measure each axis independently: a test/embedded DOM may expose a real height while a
      // manual width supplies the other axis. Only a fully known box is cacheable.
      const measuredW = el?.offsetWidth > 0 ? el.offsetWidth : 0;
      const measuredH = el?.offsetHeight > 0 ? el.offsetHeight : 0;
      const manualW = Number.parseFloat(el?.style.width);
      const manualH = Number.parseFloat(el?.style.minHeight);
      const knownW = measuredW || (Number.isFinite(manualW) && manualW > 0 ? manualW : 0);
      const knownH = measuredH || (Number.isFinite(manualH) && manualH > 0 ? manualH : 0);
      if (el?.isConnected && knownW > 0 && knownH > 0) {
        size = { w: knownW, h: knownH };
        this.cardSizes.set(id, size);
        this.unmeasuredCards.delete(id);
      } else {
        // Detached or otherwise nonmeasurable: paint with known/manual/placeholder dimensions only.
        // Never cache these, because the connected refresh must measure the finished card.
        size = {
          w: knownW > 0 ? knownW : 220,
          h: knownH > 0 ? knownH : AUTO_MIN_HEIGHT
        };
        if (el) this.unmeasuredCards.add(id);
      }
    }
    return {
      x: Number.isFinite(liveX) ? liveX : data.x,
      y: Number.isFinite(liveY) ? liveY : data.y,
      w: size.w,
      h: size.h,
      rotation: data.rotation ?? 0
    };
  }

  /** Public measured card box, e.g. for main-pin projection from the app/editor. */
  cardBox(id) {
    return this.#cardBox(id);
  }

  #drawLinks() {
    this.boxMapCache = null;
    const boxes = this.#boxMap();
    const links = [];

    for (const note of this.notes) {
      for (const link of note.system.links ?? []) {
        if (!this.cardEls.has(note._id) || !this.cardEls.has(link.targetId)) continue;
        const a = boxes.get(note._id), b = boxes.get(link.targetId);
        const sourceSide = CARD_SIDES.includes(link.sourceSide) ? link.sourceSide : this.#facingSide(a, b);
        const targetSide = CARD_SIDES.includes(link.targetSide) ? link.targetSide : this.#facingSide(b, a);
        links.push({ note, link, sourceSide, targetSide });
      }
    }
    // Pin links are stored in `layout.pinLinks`, not in a note's `system.links`, so they are not
    // part of `links`. Keep a selected one while it still exists: a style write re-renders the
    // board and must not close the inspector between two edits. Only a removed link deselects.
    const pinLinks = this.layout.pinLinks ?? {};
    const selectedPinLinkExists = !!this.selectedLinkId
      && Object.hasOwn(pinLinks, this.selectedLinkId) && !!pinLinks[this.selectedLinkId];
    if (this.selectedLinkId && !selectedPinLinkExists
        && !links.some(({ link }) => link.id === this.selectedLinkId)) this.selectedLinkId = null;

    const animate = this.root.isConnected && !this.root.ownerDocument.defaultView.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const dimmedIds = new Set(this.notes.filter(n => !this.dimMatch(n)).map(n => n._id));
    // Resolve once per link: the same value drives the signature and the painted strokes.
    for (const entry of links) {
      entry.canonical = this.#resolveLinkAppearance({
        noteId: entry.note._id, linkId: entry.link.id, boardPin: false, link: entry.link
      });
    }
    const signature = this.#linkSignature(links, boxes, dimmedIds);

    // A drag only moves cards: link topology, cosmetics and state are unchanged, so rebuild the
    // geometry of the existing SVG nodes instead of re-parsing the whole innerHTML string.
    if (signature === this.linkSignature && this.#linkStructureReady(links)
        && this.#updateLinkGeometry(links, boxes, animate, dimmedIds)) {
      this.#syncFloatingToolbar();
      return;
    }

    this.linksById = new Map();
    let body = "";
    let hits = "";
    const threads = new Map();
    const canonicalMounts = [];
    for (const entry of links) {
      const { note, link, canonical } = entry;
      const { p, r, cosmetics, pins, routePoints, waypoints, motion, slack } = this.#resolveThread(entry, boxes, animate);
      threads.set(link.id, { start: p, end: r, pins, routePoints, waypoints, motion, slack });
      const { path: d, center: { x: mx, y: my }, start, end } = pinnedThreadPath(p, r, waypoints, motion, slack);
      // No arrowheads and no direction UI: a thread is an undirected visual relationship.
      const endpoint = (anchor, attached) => `<circle class="jn-thread-pin${attached ? " jn-thread-pin-attached" : ""}" cx="${anchor.x - anchor.nx * THREAD_PIN_RADIUS}"
          cy="${anchor.y - anchor.ny * THREAD_PIN_RADIUS}"/>`;
      const dimmed = dimmedIds.has(note._id) || dimmedIds.has(link.targetId);
      const selected = link.id === this.selectedLinkId;
      const linkId = foundry.utils.escapeHTML(String(link.id ?? ""));
      const specs = threadLayerSpecs(cosmetics.material, cosmetics.thickness);

      const linkClasses = threadClasses({
        color: link.color, cosmetics, hidden: !!link.hidden,
        extra: [
          selected ? "jn-link-selected" : "",
          this.routeDrop?.linkId === link.id ? "jn-link-drop-target" : "",
          dimmed ? "jn-link-dimmed" : "",
          link.hidden ? "jn-link-hidden" : "",
          link.hint ? "jn-link-hint" : ""
        ]
      });
      const strokes = threadStrokes({ d, cosmetics, start, end, hidden: !!link.hidden, maskId: this.threadMaskId });
      // Threads carry no text. Notes placed next to a thread say what it means; a hinted
      // thread keeps only its spark so GM hints stay findable.
      body += `<g data-id="${linkId}" class="${linkClasses}" style="${threadStyle(specs)}">
        ${this.#canonicalHostMarkup(canonical, strokes)}
        ${endpoint(start, !!link.sourcePinRef || this.#visibleEndpointPin(note._id, link.sourceAnchorId))}
        ${endpoint(end, !!link.targetPinRef || this.#visibleEndpointPin(link.targetId, link.targetAnchorId))}
        ${pins.map((pin, index) => `<circle class="jn-thread-pin jn-board-pin" data-pin-index="${index}" cx="${pin.x}" cy="${pin.y}"/>`).join("")}
        ${link.hint ? `<text class="jn-link-label" x="${mx}" y="${my + 4}">&#10022;</text>` : ""}
      </g>`;
      hits += `<path class="jn-link-hit" data-id="${linkId}" d="${d}"/>`;
      if (canonical) {
        canonicalMounts.push({
          id: link.id,
          appearance: link.hidden ? { ...canonical, pattern: "continuous" } : canonical,
          d, start, end, fallback: strokes
        });
      }

      this.linksById.set(link.id, { sourceId: note._id, targetId: link.targetId, mx, my, ...link });
    }

    this.svg.innerHTML = this.#threadMask(boxes, threads) + body;
    this.linkHits.innerHTML = hits;
    this.linkGroupEls = new Map([...this.svg.querySelectorAll("g[data-id]")].map(group => [group.dataset.id, group]));
    this.linkHitEls = new Map([...this.linkHits.querySelectorAll(".jn-link-hit")].map(hit => [hit.dataset.id, hit]));
    this.maskShapeEls = new Map([...this.svg.querySelectorAll(".jn-thread-mask-shape")].map(shape => [shape.dataset.noteId, shape]));
    for (const mount of canonicalMounts) {
      const group = this.linkGroupEls.get(String(mount.id));
      this.#mountCanonicalLink(group, mount.appearance, mount.d, mount.start, mount.end,
        { maskId: this.threadMaskId, fallback: mount.fallback });
    }
    for (const [id, thread] of threads) {
      const key = String(id);
      const group = this.linkGroupEls.get(key);
      if (!group) continue;
      thread.group = group;
      thread.lines = [...group.querySelectorAll(".jn-thread-layer")];
      thread.tails = [...group.querySelectorAll(".jn-thread-tail")];
      thread.canonicalLayers = [...group.querySelectorAll(".jn-ap-link-layer, .jn-ap-link-accent-layer")];
      thread.canonicalTails = [...group.querySelectorAll(".jn-ap-link-tail")];
      thread.endpointPins = [...group.querySelectorAll(".jn-thread-pin:not(.jn-board-pin)")];
      thread.label = group.querySelector(".jn-link-label");
      thread.markers = [...group.querySelectorAll("[data-pin-index]")];
      thread.hit = this.linkHitEls.get(key) ?? null;
    }
    this.threads = threads;
    this.movingThreads = new Set([...threads].filter(([, thread]) => thread.motion.moving).map(([id]) => id));
    this.linkSignature = signature;
    if (this.previewPath) this.svg.appendChild(this.previewPath);
    if (this.previewPin) this.svg.appendChild(this.previewPin);
    if (this.edgePin) this.svg.appendChild(this.edgePin);
    if (this.draftPins) this.svg.appendChild(this.draftPins);
    if (this.routePreview) this.svg.appendChild(this.routePreview);
    if (this.routePreviewPin) this.svg.appendChild(this.routePreviewPin);
    this.#syncMaskState();
    if (animate && this.movingThreads.size) this.#requestThreadFrame();
  }

  /** Resolves one link's endpoints, pins, cosmetics and reusable spring state. */
  #resolveThread({ note, link, sourceSide, targetSide, canonical = null }, boxes, animate) {
    const sourceBox = boxes.get(note._id);
    const targetBox = boxes.get(link.targetId);
    const p = this.#anchorAttachment(note._id, sourceBox, link.sourceAnchorId)
      ?? threadAttachment(sourceBox, link.sourcePoint, sourceSide);
    const r = this.#anchorAttachment(link.targetId, targetBox, link.targetAnchorId)
      ?? threadAttachment(targetBox, link.targetPoint, targetSide);
    const sourcePin = link.sourcePinRef && this.#pinPoint(link.sourcePinRef, boxes)
      || this.pinOverride?.ref === pinRef(note._id, link.sourceAnchorId) && this.pinOverride.point;
    const targetPin = link.targetPinRef && this.#pinPoint(link.targetPinRef, boxes)
      || this.pinOverride?.ref === pinRef(link.targetId, link.targetAnchorId) && this.pinOverride.point;
    if (sourcePin) Object.assign(p, sourcePin, { nx: 0, ny: 0 });
    if (targetPin) Object.assign(r, targetPin, { nx: 0, ny: 0 });
    const cosmetics = this.#cosmeticsFor(link);
    // Canonical hang drives the real curve when the link has been cut over; the legacy slack is
    // only the fallback. Thickness/material stay renderer-owned paint properties.
    const slack = canonical && Number.isFinite(Number(canonical.hang))
      ? Number(canonical.hang) : cosmetics.slack;
    const motion = this.threads.get(link.id)?.motion ?? new ThreadMotion(p, r, slack);
    motion.retarget(p, r, animate, slack);
    const savedPins = Array.isArray(link.pins) ? link.pins.slice(0, MAX_THREAD_PINS).filter(validThreadPin) : [];
    const pins = this.pinDrag?.id === link.id ? moveThreadPin(savedPins, this.pinDrag) ?? savedPins : savedPins;
    // Stable route order: source endpoint -> free board pins (in stored order) -> routed note
    // waypoints (in `routeAnchors` order) -> target endpoint. Route A only ever resolves the
    // canonical `main` attachment anchor, so a stale/malicious entry can never route through a
    // minor pin; missing anchors are ignored rather than synthesized.
    const routePoints = this.#routeWorldPoints(link, boxes);
    const waypoints = [...pins, ...routePoints];
    return { p, r, cosmetics, slack, savedPins, pins, routePoints, waypoints, motion };
  }

  /** Resolve `link.routeAnchors` to world points, canonical main anchors only. */
  #routeWorldPoints(link, boxes) {
    const entries = Array.isArray(link.routeAnchors) ? link.routeAnchors : [];
    const points = [];
    // Defensive rendering: a disabled pin experiment or a note that re-enabled/removed its main
    // pin must not draw a waypoint the server would no longer accept. Missing anchors and
    // trashed notes are skipped here too; the active GM prunes them on the next route write.
    if (!this.#pinsOn()) return points;
    for (const entry of entries) {
      if (!entry || entry.anchorId !== MAIN_ANCHOR_ID) continue;
      const box = boxes.get(entry.noteId);
      if (!box) continue;
      const note = this.notes.find(item => item._id === entry.noteId);
      if (!note) continue;
      if (resolveAttachment(note).mainPinEnabled === false) continue;
      const anchor = this.#cardAnchor(entry.noteId, entry.anchorId);
      if (!isMainAnchor(anchor)) continue;
      const point = this.#anchorWorldAttachment(box, anchor);
      if (point) points.push(point);
    }
    return points;
  }

  /** World attachment for a note's canonical main pin, if the note has one. */
  #mainRouteAttachment(noteId) {
    const anchor = this.#cardAnchor(noteId, MAIN_ANCHOR_ID);
    if (!isMainAnchor(anchor)) return null;
    return this.#anchorWorldAttachment(this.#cardBox(noteId), anchor);
  }

  /**
   * Why each drop mode is unavailable for this note/link. The chooser always keeps both
   * choices visible and explains a disabled mode instead of hiding or silently changing it.
   */
  #routeAvailability(note, link) {
    const attachment = resolveAttachment(note);
    const main = this.#cardAnchor(note._id, MAIN_ANCHOR_ID);
    let routeReason = "";
    if (!this.#pinsOn() || !attachment.mainPinEnabled || !isMainAnchor(main)) {
      routeReason = "JN.Route.PinOff";
    } else if ((link.routeAnchors?.length ?? 0) >= MAX_ROUTE_ANCHORS) {
      // The server caps a routed thread; disable the action before the user can request it.
      routeReason = "JN.Route.Limit";
    }
    let splitReason = "";
    if (link.origin === "typed") splitReason = "JN.Route.TypedBlocked";
    else if ((link.pins?.length ?? 0) > 0 || (link.routeAnchors?.length ?? 0) > 0) {
      // The server's split policy refuses board pins and routed waypoints; the supplied hint
      // doubles as the explicit explanation instead of hiding the choice.
      splitReason = "JN.Route.SplitHint";
    }
    return {
      routeDisabled: !!routeReason,
      routeReason,
      splitDisabled: !!splitReason,
      splitReason
    };
  }

  /** Class-only highlight + optional route preview while a card drag hovers a thread. */
  #setRouteDropTarget(linkId) {
    if (this.routeDrop?.linkId === linkId) {
      // Keep the tentative Route A waypoint attached to the note while it moves.
      if (linkId) this.#updateRoutePreview(linkId);
      return;
    }
    for (const group of this.svg.querySelectorAll(".jn-link-drop-target")) {
      group.classList.remove("jn-link-drop-target");
    }
    this.routeDrop = linkId ? { linkId } : null;
    if (!linkId) {
      this.#clearRoutePreview();
      return;
    }
    const group = [...this.svg.querySelectorAll("g[data-id]")]
      .find(item => item.dataset.id === String(linkId));
    group?.classList.add("jn-link-drop-target");
    this.#updateRoutePreview(linkId);
  }

  #clearRouteDrop() {
    this.routeDrop = null;
    this.routeDragNoteId = null;
    for (const group of this.svg?.querySelectorAll(".jn-link-drop-target") ?? []) {
      group.classList.remove("jn-link-drop-target");
    }
    this.#clearRoutePreview();
  }

  #clearRoutePreview() {
    this.routePreview?.remove();
    this.routePreview = null;
    this.routePreviewPin?.remove();
    this.routePreviewPin = null;
  }

  /**
   * Route A preview: the existing path plus the dragged note's main pin appended as the last
   * waypoint (the same insertion index the chooser sends). Only drawn when Route A is possible.
   */
  #updateRoutePreview(linkId) {
    const thread = this.threads.get(linkId);
    const link = this.linksById.get(linkId);
    if (!thread || !link) return this.#clearRoutePreview();
    const note = this.notes.find(item => item._id === this.routeDragNoteId);
    const availability = note ? this.#routeAvailability(note, link) : null;
    const main = this.routeDragNoteId ? this.#mainRouteAttachment(this.routeDragNoteId) : null;
    if (!availability || availability.routeDisabled || !main) {
      this.#clearRoutePreview();
      return;
    }
    const waypoints = [...(thread.waypoints ?? thread.pins), main];
    // Preview the same physics as the live thread: passing the real motion keeps the tentative
    // path from jumping when a settled/pulled thread is already offset by its spring state.
    const { path } = pinnedThreadPath(thread.start, thread.end, waypoints, thread.motion, thread.slack);
    if (!this.routePreview) {
      this.routePreview = document.createElementNS("http://www.w3.org/2000/svg", "path");
      this.routePreview.setAttribute("class", "jn-route-preview");
      this.svg.appendChild(this.routePreview);
      this.routePreviewPin = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      this.routePreviewPin.setAttribute("class", "jn-route-preview-pin");
      this.svg.appendChild(this.routePreviewPin);
    }
    this.routePreview.setAttribute("d", path);
    this.routePreviewPin.setAttribute("cx", main.x);
    this.routePreviewPin.setAttribute("cy", main.y);
    this.routePreviewPin.setAttribute("r", String(5 / this.view.k));
  }

  /** Find the closest eligible thread under the dragged note's center (screen-space radius). */
  #updateRouteDropTarget(drag, ev) {
    if (typeof this.callbacks.onRouteNoteOnLink !== "function"
        || !drag || drag.type !== "card" || drag.readOnly || drag.ids.length !== 1
        || drag.moved <= DRAG_THRESHOLD) {
      this.#setRouteDropTarget(null);
      return;
    }
    const noteId = drag.id;
    const note = this.notes.find(item => item._id === noteId);
    // Secret/vault notes and hidden links are outside the shared route transaction; never offer
    // an operation the active GM would silently reject.
    if (!note) {
      this.#setRouteDropTarget(null);
      return;
    }
    const box = this.#cardBox(noteId);
    const center = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
    const radius = ROUTE_DROP_RADIUS / this.view.k;
    let best = null;
    for (const [linkId, thread] of this.threads) {
      const link = this.linksById.get(linkId);
      if (!link || !thread.hit) continue;
      if (link.sourceId === noteId || link.targetId === noteId) continue;
      if ((link.routeAnchors ?? []).some(entry => entry?.noteId === noteId)) continue;
      const hitPath = thread.hit.getAttribute("d");
      if (thread.hitTokensPath !== hitPath) {
        thread.hitTokensPath = hitPath;
        thread.hitTokens = threadPathTokens(hitPath);
      }
      const distance = distanceToThreadTokens(thread.hitTokens, center);
      if (!Number.isFinite(distance) || distance > radius) continue;
      if (!best || distance < best.distance) best = { linkId, distance };
    }
    this.routeDragNoteId = noteId;
    this.#setRouteDropTarget(best?.linkId ?? null);
  }

  /**
   * Screen-space mode chooser, built only after a card drop. It overlays the canvas without
   * changing layout; both choices stay visible and disabled modes carry their explanation.
   */
  #openRouteChooser({ linkId, noteId, clientX, clientY }) {
    const link = this.linksById.get(linkId);
    const note = this.notes.find(item => item._id === noteId);
    if (!link || !note) {
      this.#clearRouteDrop();
      return;
    }
    if (this.routeChooser) this.#closeRouteChooser({ keepDrop: true });
    const availability = this.#routeAvailability(note, link);
    const index = Array.isArray(link.routeAnchors) ? link.routeAnchors.length : 0;
    this.routeChooserTarget = { linkId, noteId };
    const active = this.root.ownerDocument.activeElement;
    this.routeChooserReturnFocus = active && active !== this.root.ownerDocument.body ? active : null;
    const el = document.createElement("div");
    el.className = "jn-route-chooser";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-label", t("JN.Route.Title"));
    const reason = (key, id) => key
      ? `<small class="jn-route-reason" id="${id}">${t(key)}</small>` : "";
    el.innerHTML = `
      <div class="jn-route-heading">${t("JN.Route.Title")}</div>
      <button type="button" class="jn-route-choice jn-route-through${availability.routeDisabled ? " disabled" : ""}"
        ${availability.routeDisabled ? "disabled" : ""}${availability.routeReason ? ` aria-describedby="jn-route-route-reason"` : ""}>
        <i class="fa-solid fa-route" aria-hidden="true"></i>
        <span><b>${t("JN.Route.RouteThrough")}</b>${reason(availability.routeReason, "jn-route-route-reason")}</span>
      </button>
      <button type="button" class="jn-route-choice jn-route-split${availability.splitDisabled ? " disabled" : ""}"
        ${availability.splitDisabled ? "disabled" : ""}${availability.splitReason ? ` aria-describedby="jn-route-split-reason"` : ""}>
        <i class="fa-solid fa-code-branch" aria-hidden="true"></i>
        <span><b>${t("JN.Route.Split")}</b>${reason(availability.splitReason, "jn-route-split-reason")}</span>
      </button>
      <button type="button" class="jn-route-cancel">${t("JN.Route.Cancel")}</button>
    `;
    this.root.appendChild(el);
    this.routeChooser = el;

    // Position in screen space, clamped like the context menu so it never leaves the canvas.
    const rootRect = this.root.getBoundingClientRect();
    let left = clientX - rootRect.left;
    let top = clientY - rootRect.top;
    const crop = el.getBoundingClientRect();
    left = Math.max(6, Math.min(left, rootRect.width - crop.width - 6));
    top = Math.max(6, Math.min(top, rootRect.height - crop.height - 6));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;

    const chooseRoute = () => {
      if (this.routeChooser !== el || availability.routeDisabled) return;
      // No optimistic toast: JournalApp shows JN.Route.Routed only after the GM acknowledges the
      // write. A rejected route therefore never claims success.
      this.callbacks.onRouteNoteOnLink?.(link.sourceId, link.id, noteId, "route", index, undefined);
      this.#closeRouteChooser({ restoreFocus: true });
    };
    const chooseSplit = () => {
      if (this.routeChooser !== el || availability.splitDisabled) return;
      const undoId = foundry.utils.randomID();
      this.callbacks.onRouteNoteOnLink?.(link.sourceId, link.id, noteId, "split", index, undoId);
      this.#closeRouteChooser({ restoreFocus: true });
    };
    el.querySelector(".jn-route-through").addEventListener("click", chooseRoute);
    el.querySelector(".jn-route-split").addEventListener("click", chooseSplit);
    el.querySelector(".jn-route-cancel").addEventListener("click", () => {
      this.#closeRouteChooser({ restoreFocus: true });
    });
    // A real focus trap: Tab and Shift+Tab cycle only through the enabled choices, never escaping
    // to the rest of the Foundry UI while the modal chooser is open.
    el.addEventListener("keydown", event => {
      if (event.key !== "Tab") return;
      event.preventDefault();
      event.stopPropagation();
      const items = [...el.querySelectorAll("button:not([disabled])")];
      if (!items.length) return;
      const current = items.indexOf(this.root.ownerDocument.activeElement);
      const next = current < 0
        ? (event.shiftKey ? items.length - 1 : 0)
        : (current + (event.shiftKey ? -1 : 1) + items.length) % items.length;
      items[next].focus({ preventScroll: true });
    });
    const focusables = [...el.querySelectorAll("button:not([disabled])")];
    (focusables[0] ?? el.querySelector(".jn-route-cancel")).focus({ preventScroll: true });

    this.routeChooserDismiss = ev => {
      if (this.routeChooser !== el || el.contains(ev.target)) return;
      this.#closeRouteChooser({ restoreFocus: true });
    };
    this.root.ownerDocument.addEventListener("pointerdown", this.routeChooserDismiss, true);
  }

  #closeRouteChooser({ restoreFocus = false, keepDrop = false } = {}) {
    if (this.routeChooserDismiss) {
      this.root.ownerDocument.removeEventListener("pointerdown", this.routeChooserDismiss, true);
      this.routeChooserDismiss = null;
    }
    const chooser = this.routeChooser;
    const returnFocus = this.routeChooserReturnFocus;
    this.routeChooser = null;
    this.routeChooserTarget = null;
    this.routeChooserReturnFocus = null;
    chooser?.remove();
    if (!keepDrop) this.#clearRouteDrop();
    if (restoreFocus) {
      if (returnFocus?.isConnected && typeof returnFocus.focus === "function") {
        returnFocus.focus({ preventScroll: true });
      } else {
        this.root.focus({ preventScroll: true });
      }
    }
  }

  /**
   * Everything that changes the SVG node structure or its classes. Geometry (position, size,
   * rotation) and live pin/pull coordinates are deliberately excluded so drags reuse the DOM.
   */
  /** Cached cosmetic resolution keyed by the link object and the only writable fields. */
  #cosmeticsFor(link) {
    const key = [
      normalizeLinkColor(link?.color), link?.material ?? "", link?.thickness ?? "",
      link?.pattern ?? "", link?.lineStyle ?? "", link?.ends ?? "", link?.secondaryColor ?? ""
    ].join("\u0000");
    const cached = this.linkCosmeticsCache.get(link);
    if (cached && cached.key === key) return cached.value;
    const value = resolveLinkCosmetics(link);
    this.linkCosmeticsCache.set(link, { key, value });
    return value;
  }

  #linkSignature(links, boxes, dimmedIds) {
    const cards = [];
    for (const [id, box] of boxes) {
      const card = this.layout.cards?.[id];
      const anchors = card?.anchors && typeof card.anchors === "object" ? card.anchors : {};
      const anchorKey = Object.keys(anchors).sort().map(anchorId => {
        const anchor = anchors[anchorId];
        return `${anchorId}:${anchor?.kind ?? ""}:${anchor?.x ?? ""}:${anchor?.y ?? ""}`;
      }).join("|");
      cards.push(`${String(id)}:${this.cardEls.get(id)?.classList.contains("jn-torn") ? 1 : 0}:${anchorKey}`);
    }
    const parts = links.map(({ note, link, sourceSide, targetSide, canonical }) => {
      const cosmetics = this.#cosmeticsFor(link);
      const savedPins = Array.isArray(link.pins) ? link.pins.slice(0, MAX_THREAD_PINS).filter(validThreadPin) : [];
      const dimmed = dimmedIds.has(note._id) || dimmedIds.has(link.targetId);
      return [
        String(link.id), note._id, link.targetId, normalizeLinkColor(link.color),
        cosmetics.secondaryColor, cosmetics.material, cosmetics.thickness, cosmetics.pattern,
        cosmetics.ends, link.hidden ? 1 : 0, link.hint ? 1 : 0,
        savedPins.length, link.id === this.selectedLinkId ? 1 : 0, dimmed ? 1 : 0,
        sourceSide, targetSide, link.sourceAnchorId ?? "", link.targetAnchorId ?? "",
        link.sourcePinRef ?? "", link.targetPinRef ?? "",
        (link.routeAnchors ?? []).map(entry => `${entry?.noteId ?? ""}:${entry?.anchorId ?? ""}`).join(","),
        // The resolved look is structure-level: a settings change rebuilds, while a pure
        // geometry drag leaves this key untouched and stays on the fast path.
        canonical ? JSON.stringify(canonical) : ""
      ].join("\u0001");
    });
    return `${cards.join("\u0002")}\u0003${parts.join("\u0002")}`;
  }

  /** True when the previous full rebuild left every node this fast path needs. */
  #linkStructureReady(links) {
    if (!this.svg.querySelector("mask")) return false;
    if (this.maskShapeEls.size !== this.cardEls.size) return false;
    for (const id of this.cardEls.keys()) {
      if (!this.maskShapeEls.has(String(id))) return false;
    }
    for (const { link } of links) {
      const key = String(link.id);
      if (!this.linkGroupEls.has(key) || !this.linkHitEls.has(key)) return false;
    }
    return true;
  }

  /**
   * Geometry-only refresh: recompute paths, pins, labels, hits and mask points in place.
   * `partial` keeps every other thread untouched, which is what a live pin drag needs.
   */
  #updateLinkGeometry(links, boxes, animate, dimmedIds, { partial = false } = {}) {
    const threads = partial ? new Map(this.threads) : new Map();
    for (const entry of links) {
      if (entry.canonical === undefined) {
        entry.canonical = this.#resolveLinkAppearance({
          noteId: entry.note._id, linkId: entry.link.id, boardPin: false, link: entry.link
        });
      }
      const { note, link } = entry;
      const { p, r, cosmetics, pins, routePoints, waypoints, motion, slack } = this.#resolveThread(entry, boxes, animate);
      const { path: d, center: { x: mx, y: my }, start, end } = pinnedThreadPath(p, r, waypoints, motion, slack);
      const key = String(link.id);
      const group = this.linkGroupEls.get(key);
      const hit = this.linkHitEls.get(key);
      if (!group || !hit) {
        if (partial) continue;
        return false;
      }
      const previous = this.threads.get(link.id);
      const thread = {
        start: p, end: r, pins, routePoints, waypoints, motion, slack, group, hit,
        lines: previous?.lines ?? [...group.querySelectorAll(".jn-thread-layer")],
        tails: previous?.tails ?? [...group.querySelectorAll(".jn-thread-tail")],
        canonicalLayers: previous?.canonicalLayers
          ?? [...group.querySelectorAll(".jn-ap-link-layer, .jn-ap-link-accent-layer")],
        canonicalTails: previous?.canonicalTails ?? [...group.querySelectorAll(".jn-ap-link-tail")],
        endpointPins: previous?.endpointPins ?? [...group.querySelectorAll(".jn-thread-pin:not(.jn-board-pin)")],
        label: previous?.label ?? group.querySelector(".jn-link-label"),
        markers: previous?.markers ?? [...group.querySelectorAll("[data-pin-index]")]
      };
      this.#applyCanonicalGeometry(thread, d, start, end);
      thread.endpointPins.forEach((pin, index) => {
        const anchor = index === 0 ? start : end;
        pin.setAttribute("cx", anchor.x - anchor.nx * THREAD_PIN_RADIUS);
        pin.setAttribute("cy", anchor.y - anchor.ny * THREAD_PIN_RADIUS);
        pin.classList.toggle("jn-thread-pin-attached", index === 0 ?
          !!link.sourcePinRef || this.#visibleEndpointPin(note._id, link.sourceAnchorId) :
          !!link.targetPinRef || this.#visibleEndpointPin(link.targetId, link.targetAnchorId));
      });
      thread.markers.forEach((marker, index) => {
        const pin = pins[index];
        if (!pin) return;
        marker.setAttribute("cx", pin.x);
        marker.setAttribute("cy", pin.y);
      });
      if (thread.label) {
        thread.label.setAttribute("x", mx);
        thread.label.setAttribute("y", my + 4);
      }
      hit.setAttribute("d", d);
      threads.set(link.id, thread);
      this.linksById.set(link.id, { sourceId: note._id, targetId: link.targetId, mx, my, ...link });
    }
    this.threads = threads;
    if (partial) {
      for (const { link } of links) {
        const thread = threads.get(link.id);
        if (!thread) continue;
        if (thread.motion.moving) this.movingThreads.add(link.id);
        else this.movingThreads.delete(link.id);
      }
    } else {
      this.movingThreads = new Set([...threads].filter(([, thread]) => thread.motion.moving).map(([id]) => id));
      if (!this.#updateThreadMask(boxes, threads)) return false;
    }
    this.#syncMaskState();
    if (animate && this.movingThreads.size) this.#requestThreadFrame();
    return true;
  }

  /** Updates mask bounds and polygon points without replacing the mask element. */
  #updateThreadMask(boxes, threads) {
    const mask = this.svg.querySelector("mask");
    const rect = mask?.querySelector(".jn-thread-mask-bg");
    if (!mask || !rect) return false;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    const extend = (x, y) => {
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    };
    for (const [id, box] of boxes) {
      const corners = this.#cardSilhouette(id, box);
      const shape = this.maskShapeEls.get(String(id));
      if (!shape) return false;
      for (const { x, y } of corners) extend(x, y);
      shape.setAttribute("points", corners.map(({ x, y }) => `${x},${y}`).join(" "));
    }
    for (const { start, end, pins, waypoints } of threads.values()) {
      extend(start.x, start.y);
      extend(end.x, end.y);
      for (const { x, y } of waypoints ?? pins) extend(x, y);
    }
    if (!Number.isFinite(left)) left = top = right = bottom = 0;
    const pad = 320;
    const width = Math.max(1, right - left + pad * 2);
    const height = Math.max(1, bottom - top + pad * 2);
    const bounds = [
      ["x", left - pad], ["y", top - pad], ["width", width], ["height", height]
    ];
    for (const [name, value] of bounds) {
      mask.setAttribute(name, value);
      rect.setAttribute(name, value);
    }
    return true;
  }

  /** World-space silhouette for one card: rotated rectangle, or the exact seeded torn polygon. */
  #cardSilhouette(id, box) {
    const points = this.cardEls.get(id)?.classList.contains("jn-torn")
      ? tearPoints(id)
      : CARD_CORNERS.map(point => ({ x: point.x * 100, y: point.y * 100 }));
    return points.map(point => cardPointAnchor(box, { x: point.x / 100, y: point.y / 100 }));
  }

  /**
   * One stable fade mask per canvas instance. Every card silhouette is white (no fade) by
   * default; hovering, locking or inline-editing a note flips only that polygon to the theme's
   * fade luminance. The mask is applied to `.jn-link-strokes` only, so pins, labels and hit
   * paths never fade.
   */
  #threadMask(boxes, threads) {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    let silhouettes = "";
    const extend = (x, y) => {
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    };
    for (const [id, box] of boxes) {
      const corners = this.#cardSilhouette(id, box);
      for (const { x, y } of corners) extend(x, y);
      silhouettes += `<polygon class="jn-thread-mask-shape" data-note-id="${foundry.utils.escapeHTML(String(id))}"
        points="${corners.map(({ x, y }) => `${x},${y}`).join(" ")}"/>`;
    }
    for (const { start, end, pins, waypoints } of threads.values()) {
      extend(start.x, start.y);
      extend(end.x, end.y);
      for (const { x, y } of waypoints ?? pins) extend(x, y);
    }
    if (!Number.isFinite(left)) left = top = right = bottom = 0;
    // Include the maximum travel of a pulled thread and its control points.
    const pad = 320;
    const width = Math.max(1, right - left + pad * 2);
    const height = Math.max(1, bottom - top + pad * 2);
    const bounds = `x="${left - pad}" y="${top - pad}" width="${width}" height="${height}"`;
    return `<defs><mask id="${this.threadMaskId}" maskUnits="userSpaceOnUse" ${bounds}>
      <rect class="jn-thread-mask-bg" ${bounds}/>${silhouettes}
    </mask></defs>`;
  }

  /** Class-only fade sync: hover/editing never rebuilds the SVG or thread paths. */
  #syncMaskState() {
    const active = new Set();
    if (this.hoverNoteId) active.add(this.hoverNoteId);
    if (this.focusedNoteId) active.add(this.focusedNoteId);
    for (const [id, el] of this.cardEls) {
      if (el.classList.contains("jn-being-edited") || el.classList.contains("jn-editing")) active.add(id);
    }
    for (const shape of this.svg.querySelectorAll(".jn-thread-mask-shape")) {
      shape.classList.toggle("jn-thread-mask-active", active.has(shape.dataset.noteId));
    }
  }

  #requestThreadFrame() {
    if (this.threadFrame !== null) return;
    const win = this.root.ownerDocument.defaultView;
    this.threadFrame = win.requestAnimationFrame?.(now => this.#animateThreads(now)) ?? null;
  }

  #animateThreads(now) {
    this.threadFrame = null;
    const elapsed = this.threadTime === null ? 1 / 60 : Math.min(0.032, (now - this.threadTime) / 1000);
    this.threadTime = now;
    for (const id of this.movingThreads) {
      const thread = this.threads.get(id);
      thread.motion.step(elapsed);
      this.#paintThread(id, thread);
      if (!thread.motion.moving) this.movingThreads.delete(id);
    }
    if (this.movingThreads.size && this.root.isConnected) this.#requestThreadFrame();
    else this.threadTime = null;
  }

  #paintThread(id, thread) {
    const link = this.linksById.get(id);
    if (!link) {
      this.movingThreads.delete(id);
      return;
    }
    const { path, center, start, end } = pinnedThreadPath(
      thread.start, thread.end, thread.waypoints ?? thread.pins, thread.motion, thread.slack
    );
    this.#applyCanonicalGeometry(thread, path, start, end);
    thread.endpointPins?.forEach((pin, index) => {
      const anchor = index === 0 ? start : end;
      pin.setAttribute("cx", anchor.x - anchor.nx * THREAD_PIN_RADIUS);
      pin.setAttribute("cy", anchor.y - anchor.ny * THREAD_PIN_RADIUS);
    });
    thread.hit?.setAttribute("d", path);
    thread.label?.setAttribute("x", center.x);
    thread.label?.setAttribute("y", center.y + 4);
    thread.pins.forEach((pin, index) => {
      const marker = thread.markers[index];
      if (!marker) return;
      marker.setAttribute("cx", pin.x);
      marker.setAttribute("cy", pin.y);
    });
    link.mx = center.x;
    link.my = center.y;
  }

  /** Limits expensive SVG rebuilds to one per animation-sized interval while dragging. */
  #queueLinkDraw() {
    if (this.linkDrawTimer !== null) return;
    const view = this.root.ownerDocument.defaultView;
    const schedule = view?.requestAnimationFrame?.bind(view) ?? (callback => setTimeout(callback, 16));
    this.linkDrawCancel = view?.requestAnimationFrame
      ? view.cancelAnimationFrame.bind(view) : clearTimeout;
    this.linkDrawTimer = schedule(() => {
      this.linkDrawTimer = null;
      this.refreshGeometry();
    });
  }

  #cancelPinDragFrame() {
    if (this.pinDragFrame === null) return;
    this.pinDragCancel?.(this.pinDragFrame);
    this.pinDragFrame = null;
  }

  /** At most one local pin-drag repaint per frame; the ghost itself already follows the pointer. */
  #schedulePinDragPaint() {
    if (this.pinDragFrame !== null) return;
    const view = this.root.ownerDocument.defaultView;
    if (!view?.requestAnimationFrame) {
      this.#paintPinDrag();
      return;
    }
    this.pinDragCancel = view.cancelAnimationFrame.bind(view);
    this.pinDragFrame = view.requestAnimationFrame(() => {
      this.pinDragFrame = null;
      this.#paintPinDrag();
    });
  }

  /** Normal links attached to `ref`, mirroring the endpoint precedence in `#resolveThread`. */
  #linksTouchingPin(ref) {
    const split = ref.startsWith("n:") ? ref.indexOf(":", 2) : -1;
    const noteId = split >= 0 ? ref.slice(2, split) : "";
    const anchorId = split >= 0 ? ref.slice(split + 1) : "";
    const entries = [];
    for (const note of this.notes) {
      for (const link of note.system.links ?? []) {
        if (!this.cardEls.has(note._id) || !this.cardEls.has(link.targetId)) continue;
        const sourceHit = link.sourcePinRef === ref
          || !!noteId && note._id === noteId && link.sourceAnchorId === anchorId;
        const targetHit = link.targetPinRef === ref
          || !!noteId && link.targetId === noteId && link.targetAnchorId === anchorId;
        if (!sourceHit && !targetHit) continue;
        const a = this.#cardBox(note._id), b = this.#cardBox(link.targetId);
        entries.push({
          note, link,
          sourceSide: CARD_SIDES.includes(link.sourceSide) ? link.sourceSide : this.#facingSide(a, b),
          targetSide: CARD_SIDES.includes(link.targetSide) ? link.targetSide : this.#facingSide(b, a)
        });
      }
    }
    return entries;
  }

  /** Local repaint for a live pin drag: only threads/pin links touching the moving pin. */
  #paintPinDrag() {
    const override = this.pinOverride;
    if (!override?.point) return;
    // The override is the source of truth for the drag; the hidden source element does not need
    // its own layout update. Avoid touching it so the pointer path stays layout-free.
    const boxes = this.#boxMap();
    const links = this.#linksTouchingPin(override.ref);
    if (links.length) this.#updateLinkGeometry(links, boxes, false, null, { partial: true });
    this.#updatePinLinkGeometry(override.ref, boxes);
    this.#ensureThreadMaskContains(override.point, boxes);
  }

  /** Grow the stable fade mask only when the dragged pin approaches its clipped bounds. */
  #ensureThreadMaskContains(point, boxes) {
    const mask = this.svg.querySelector("mask");
    const rect = mask?.querySelector(".jn-thread-mask-bg");
    if (!mask || !rect) return;
    const x = Number(mask.getAttribute("x")), y = Number(mask.getAttribute("y"));
    const width = Number(mask.getAttribute("width")), height = Number(mask.getAttribute("height"));
    if (![x, y, width, height].every(Number.isFinite)) return;
    const pad = 120;
    if (point.x >= x + pad && point.x <= x + width - pad
        && point.y >= y + pad && point.y <= y + height - pad) return;
    this.#updateThreadMask(boxes, this.threads);
  }

  #flushLinkDraw() {
    if (this.linkDrawTimer !== null) this.linkDrawCancel?.(this.linkDrawTimer);
    this.linkDrawTimer = null;
    this.#syncPinPositions();
    this.#drawLinks();
    this.#drawPinLinks();
    this.#syncFloatingToolbar();
    this.#syncFloatingToolbar();
  }

  /**
   * Deselects the link (and with it the right-panel inspector). `restoreFocus` is for Escape:
   * focus goes back to the link's source card or the canvas.
   */
  #closeLinkToolbar({ restoreFocus = false } = {}) {
    const link = this.selectedLinkId ? this.linksById.get(this.selectedLinkId) : null;
    this.selectedLinkId = null;
    this.#syncLinkSelection();
    this.#syncFloatingToolbar();
    if (!restoreFocus) return;
    const card = link?.sourceId ? this.cardEls.get(link.sourceId) : null;
    const target = card?.querySelector("[data-card-text]:not([hidden])") ?? this.root;
    target.focus?.({ preventScroll: true });
  }

  deleteSelectedLink() {
    if (this.readOnly || !this.selectedLinkId) return false;
    const link = this.linksById.get(this.selectedLinkId);
    if (!link) return false;
    this.#requestDeleteLink(link);
    this.#closeLinkToolbar();
    return true;
  }

  /**
   * Returns true when a selected or hovered pin owns this Delete/Backspace press. A Pins-only
   * selection uses the grouped host prompt/batch path; the legacy single selected/hovered pin
   * keeps its immediate single-ref delete. A main-only selection consumes the key with a reason
   * and never falls through to note/link deletion.
   */
  deletePinForShortcut({ repeat = false } = {}) {
    const selected = this.#pinSelectionRefs();
    if (this.selectionMode === "pins" || selected.length > 1) {
      if (!selected.length && !this.hoverPinRef) return false;
      if (repeat) return true;
      this.#cancelPinInteraction();
      if (selected.length) {
        // The host may prompt or batch this; either way the pin selection owns the key so it
        // can never fall through to note/link deletion.
        this.requestDeleteSelectedPins();
        return true;
      }
      if (this.hoverPinRef) {
        if (this.#isMainPinRef(this.hoverPinRef)
            || this.#pinPoint(this.hoverPinRef)?.movable !== true) {
          ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
        } else {
          this.#deleteTargetPin(this.hoverPinRef);
        }
        return true;
      }
      return false;
    }
    const ref = this.#pinDeleteRef();
    if (!ref) {
      // A ref left behind by a render/pin removal must not consume the shortcut as a no-op.
      if (this.selectedPinRef || this.hoverPinRef) this.#syncPinSelection();
      return false;
    }
    if (!repeat) {
      // Delete/Backspace is an explicit command: end any click-armed thread first. A permanent
      // main pin still refuses the delete, but must not leave the next pin click interpreted as
      // the second half of a connection instead of a fresh selection.
      this.#cancelPinInteraction();
      if (this.#isMainPinRef(ref) || this.#pinPoint(ref)?.movable !== true) {
        ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
      } else {
        this.#deleteTargetPin(ref);
      }
    }
    return true;
  }

  #requestDeleteLink(link) {
    if (link.boardPinLink) this.callbacks.onBoardPinAction?.({ type: "deleteLink", linkId: link.id });
    else this.callbacks.onDeleteLink?.(link.sourceId, link.id);
  }

  /** Selection is a class toggle, so clicking a thread never forces a full SVG rebuild. */
  #syncLinkSelection() {
    for (const group of this.root.querySelectorAll(".jn-links g[data-id], .jn-pin-links g[data-pin-link]")) {
      group.classList.toggle("jn-link-selected", (group.dataset.id ?? group.dataset.pinLink) === this.selectedLinkId);
    }
    this.#syncFloatingToolbar();
  }

  // --- Floating contextual toolbar ---------------------------------------------------------
  // Screen-space overlay anchored to the canvas edge, never inside `.jn-world`. It only opens a
  // popover on demand, so selection sync is O(selected) and never builds controls per render.

  #floatingSelection() {
    const link = this.selectedLinkId ? this.linksById.get(this.selectedLinkId) : null;
    if (link) return { kind: "link", link, ids: [], notes: [] };
    // With the Pin tool armed and nothing selected, the panel edits the pen: the look every
    // newly drawn thread starts with.
    if (this.pinTool && !this.readOnly) return { kind: "pen", ids: [], notes: [] };
    return null;
  }

  #syncFloatingToolbar() {
    const selection = this.#floatingSelection();
    const signature = selection
      ? (selection.kind === "link"
        ? `link:${selection.link.id}:${this.readOnly ? 1 : 0}:${selection.link.boardPinLink ? 1 : 0}`
        : "pen")
      : "none";
    if (signature === this.floatingToolbarSignature) {
      this.#syncSelectionBar();
      return;
    }
    this.floatingToolbarSignature = signature;
    this.#closeFloatingPopover();
    if (!selection) {
      this.floatingToolbar.hidden = true;
      this.floatingToolbar.replaceChildren();
      this.#syncSelectionBar();
      return;
    }
    this.floatingToolbar.replaceChildren(...this.#floatingButtons(selection));
    this.floatingToolbar.hidden = false;
    this.#syncSelectionBar();
  }

  /**
   * The read-mode note toolbar is a screen-space overlay independent of canvas zoom. It is
   * hidden while a link is selected or the in-place editor owns the card.
   */
  #syncSelectionBar() {
    if (!this.selectionBar) return;
    // R4/R7: the note-control column and the pin/pen style column share the right edge.
    // While the pin tool is armed the pen column owns that space; the note column returns
    // as soon as the pin tool is deactivated.
    if (this.pinTool || this.selectedLinkId) {
      this.selectionBar.hide();
      return;
    }
    const ids = this.editingNoteId ? [this.editingNoteId] : this.getSelectedNoteIds();
    if (!ids.length) {
      this.selectionBar.hide();
      return;
    }
    const notes = ids.map(id => this.notesById.get(id)).filter(Boolean);
    if (!notes.length) {
      this.selectionBar.hide();
      return;
    }
    const lockedIds = ids.filter(id => this.#isLocked(id));
    this.selectionBar.update({
      notes,
      lockedIds,
      readOnly: this.readOnly,
      editingNoteId: this.editingNoteId,
      cards: this.layout.cards ?? {}
    });
    this.selectionBar.position(this.cardEls.get(ids[ids.length - 1]), this.root);
  }

  #floatingButton(group, definition, disabled) {
    const label = t(definition.label);
    const button = document.createElement("button");
    button.type = "button";
    button.className = `jn-ft-btn jn-ft-btn-${group}`;
    button.dataset.group = group;
    const accessible = disabled
      ? `${label} — ${t(this.readOnly ? "JN.Toolbar.ReadOnly" : "JN.Toolbar.Disabled")}`
      : label;
    button.setAttribute("aria-label", accessible);
    button.setAttribute("title", accessible);
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", this.floatingPopoverId);
    button.setAttribute("aria-expanded", "false");
    button.disabled = !!disabled;
    button.innerHTML = `<span class="jn-ft-label" aria-hidden="true">${foundry.utils.escapeHTML(label)}</span>`
      + `<i class="fa-solid ${definition.icon}" aria-hidden="true"></i>`;
    if (!disabled) {
      button.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        this.#openFloatingPopover(group, button);
      });
    }
    return button;
  }

  #floatingButtons(selection) {
    if (selection.kind === "link" || selection.kind === "pen") {
      const groups = selection.kind === "pen" ? PEN_TOOL_GROUPS : LINK_TOOL_GROUPS;
      return Object.entries(groups).map(([group, definition]) =>
        this.#floatingButton(group, definition, this.readOnly));
    }
    return [];
  }

  #openFloatingPopover(group, button) {
    const selection = this.#floatingSelection();
    if (!selection) return;
    if (selection.kind === "link" && !LINK_TOOL_GROUPS[group]) return;
    if (selection.kind === "pen" && !PEN_TOOL_GROUPS[group]) return;
    if (this.readOnly) return;

    const payload = this.#linkPopover(group, this.#linkTarget(selection));
    if (!payload) return;

    this.#closeFloatingPopover();
    const el = this.floatingPopover;
    const closeLabel = t("JN.Toolbar.Close");
    el.dataset.group = group;
    el.innerHTML = `
      <div class="jn-ft-pop-head">
        <b>${foundry.utils.escapeHTML(payload.title)}</b>
        <button type="button" class="jn-ft-close" aria-label="${foundry.utils.escapeHTML(closeLabel)}"
          title="${foundry.utils.escapeHTML(closeLabel)}"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
      </div>
      <div class="jn-ft-pop-body">${payload.html}</div>
    `;
    el.hidden = false;
    this.floatingPopoverReturnFocus = button;
    this.floatingPopoverAnchor = button;
    button.setAttribute("aria-expanded", "true");
    this.#positionFloatingPopover(button, el);

    el.querySelector(".jn-ft-close").addEventListener("click", () => {
      this.#closeFloatingPopover({ restoreFocus: true });
    });
    payload.bind(el);
    this.#tagPopoverFocus(el);

    const target = el.querySelector(".jn-ft-pop-body select, .jn-ft-pop-body input, .jn-ft-pop-body button")
      ?? el.querySelector(".jn-ft-close");
    target?.focus?.({ preventScroll: true });

    const doc = this.root.ownerDocument;
    this.floatingPopoverDismiss = event => {
      if (this.floatingPopover.hidden) return;
      if (this.floatingPopover.contains(event.target)
          || event.target.closest?.(".jn-floating-toolbar")) return;
      this.#closeFloatingPopover();
    };
    this.floatingPopoverKeydown = event => {
      if (event.key !== "Escape" || this.floatingPopover.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      this.#closeFloatingPopover({ restoreFocus: true });
    };
    doc.addEventListener("pointerdown", this.floatingPopoverDismiss, true);
    doc.addEventListener("keydown", this.floatingPopoverKeydown, true);
  }

  #closeFloatingPopover({ restoreFocus = false } = {}) {
    const doc = this.root.ownerDocument;
    if (this.floatingPopoverDismiss) {
      doc.removeEventListener("pointerdown", this.floatingPopoverDismiss, true);
      this.floatingPopoverDismiss = null;
    }
    if (this.floatingPopoverKeydown) {
      doc.removeEventListener("keydown", this.floatingPopoverKeydown, true);
      this.floatingPopoverKeydown = null;
    }
    const returnFocus = this.floatingPopoverReturnFocus;
    returnFocus?.setAttribute("aria-expanded", "false");
    this.floatingPopoverReturnFocus = null;
    this.floatingPopoverAnchor = null;
    if (!this.floatingPopover.hidden || this.floatingPopover.childElementCount) {
      this.floatingPopover.hidden = true;
      this.floatingPopover.replaceChildren();
      this.floatingPopover.removeAttribute("style");
      delete this.floatingPopover.dataset.group;
    }
    if (restoreFocus && returnFocus?.isConnected) {
      returnFocus.focus({ preventScroll: true });
    }
  }

  /** Gives each popover control a stable key so a rebuild can restore focus to the same field. */
  #tagPopoverFocus(el) {
    const controls = el.querySelectorAll("button, select, input, textarea, a[href]");
    for (const [index, node] of [...controls].entries()) {
      const classes = typeof node.className === "string" ? node.className.trim().split(/\s+/).filter(Boolean) : [];
      const key = `pop-${index}-${classes.join("-") || node.tagName.toLowerCase()}`
        .replace(/[^A-Za-z0-9_-]+/g, "-");
      node.dataset.jnFocusKey = key;
    }
  }

  #positionFloatingPopover(button, el) {
    const rootRect = this.root.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    const gap = 8;
    const margin = 6;
    // Re-measure from the CSS width every time: a previous narrow-canvas clamp must not stick
    // after the app window grows again. `box-sizing: border-box` makes this the real outer width.
    el.style.removeProperty("width");
    el.style.removeProperty("max-width");
    let popoverRect = el.getBoundingClientRect();
    const maxWidth = Math.max(0, rootRect.width - margin * 2);
    if (popoverRect.width > maxWidth) {
      el.style.width = `${maxWidth}px`;
      popoverRect = el.getBoundingClientRect();
    }
    // Prefer sitting to the left of the toolbar trigger; if that would overflow, place it to the
    // right of the trigger and, finally, clamp both left and right edges inside the canvas.
    const buttonLeft = buttonRect.left - rootRect.left;
    const buttonRight = buttonRect.right - rootRect.left;
    let left = buttonLeft - popoverRect.width - gap;
    if (left < margin) left = buttonRight + gap;
    const maxLeft = Math.max(margin, rootRect.width - popoverRect.width - margin);
    left = Math.max(margin, Math.min(left, maxLeft));
    const right = Math.max(margin, rootRect.width - left - popoverRect.width);
    const maxTop = Math.max(margin, rootRect.height - popoverRect.height - margin);
    const top = Math.max(margin, Math.min(buttonRect.top - rootRect.top, maxTop));
    // Pin the measured border-box width too: left and right then describe the same box even in
    // an RTL containing block, where an over-constrained absolute box prefers `right`.
    if (popoverRect.width > 0) el.style.width = `${popoverRect.width}px`;
    el.style.left = `${left}px`;
    el.style.right = `${right}px`;
    el.style.top = `${top}px`;
    el.style.maxWidth = `${maxWidth}px`;
  }

  #selectField({ className, label, options, value, mixed }) {
    const safeLabel = foundry.utils.escapeHTML(label);
    const mixedOption = mixed
      ? `<option value="" selected>${foundry.utils.escapeHTML(t("JN.Toolbar.Mixed"))}</option>` : "";
    const choices = options.map(([option, text]) =>
      `<option value="${foundry.utils.escapeHTML(option)}"${!mixed && option === value ? " selected" : ""}>`
      + `${foundry.utils.escapeHTML(text)}</option>`).join("");
    return `<label class="jn-ft-field"><span>${safeLabel}</span>
      <select class="jn-ft-input ${className}" aria-label="${safeLabel}">${mixedOption}${choices}</select>
    </label>`;
  }

  // --- Link pen -----------------------------------------------------------------------------
  // The pen is the style new threads start with. It lives in a client setting shared by both
  // canvases; when no callback is wired (tests, embedded use) the canvas keeps its own copy.

  #getPen() {
    const stored = this.callbacks.getLinkPen?.();
    if (stored) return normalizePen(stored);
    return normalizePen(this.pen);
  }

  #setPen(pen) {
    this.pen = normalizePen(pen);
    this.callbacks.onLinkPenChange?.(this.pen);
    this.#refreshLinkPreviewStyle();
  }

  /** What a right-panel control edits: the selected thread, or the pen when none is selected. */
  #linkTarget(selection) {
    if (selection.kind === "pen") {
      const pen = this.#getPen();
      const canonical = this.#resolvePenAppearance(pen.current);
      if (canonical) {
        const values = this.#canonicalValues(canonical);
        // Colors stay in the legacy slot vocabulary because Stage 3 has no pen write callback;
        // the canonical pen value still drives the live preview.
        values.color = pen.current.color;
        values.secondaryColor = pen.current.secondaryColor;
        return {
          kind: "pen", link: null, canonical: true, legacyColors: true,
          appearance: canonical, values,
          update: fields => this.#setPen(updatePenStyle(
            this.#getPen(), this.#penFieldsFromCanonical(fields)))
        };
      }
      return {
        kind: "pen", link: null, values: { ...pen.current },
        update: fields => this.#setPen(updatePenStyle(this.#getPen(), fields))
      };
    }
    const link = selection.link;
    const canonical = this.#resolveLinkAppearance(this.#linkAppearanceContext(link));
    if (canonical && typeof this.callbacks?.onUpdateLinkAppearance === "function") {
      const values = this.#canonicalValues(canonical);
      return {
        kind: "link", link, canonical: true, appearance: canonical,
        missingMaterialId: (() => {
          const stored = this.#storedMaterialId(link);
          if (!stored) return null;
          const list = this.appearance?.definitions?.list;
          if (typeof list !== "function") return stored;
          return list({ kind: "link-material" })
            .some(definition => definition.id === stored) ? null : stored;
        })(),
        values,
        update: fields => this.#updateCanonicalLink(link, values, fields)
      };
    }
    return {
      kind: "link", link,
      values: { ...resolveLinkCosmetics(link), color: normalizeLinkColor(link.color) },
      update: fields => (link.boardPinLink
        ? this.callbacks.onBoardPinAction?.({ type: "updateLink", linkId: link.id, fields })
        : this.callbacks.onUpdateLink?.(link.sourceId, link.id, fields))
    };
  }

  #linkPopover(group, target) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    const values = target.values;
    // Keep the popover's own state truthful between writes: the document round-trip only
    // refreshes the board, never an open popover.
    const commit = fields => { Object.assign(values, fields); target.update(fields); };
    // A pen is local, so it can follow a slider live; a real thread writes once on release.
    const live = target.kind === "pen";
    // One commit per distinct value, even when an input event is followed by a change event.
    const range = (name, label, min, max, step, value, shown, toField) => ({
      title: label,
      html: `<label class="jn-ft-field"><span>${esc(label)}
          <output class="jn-ft-${name}-out">${shown(value)}</output></span>
          <input type="range" class="jn-ft-${name}" min="${min}" max="${max}" step="${step}" value="${value}"
            aria-label="${esc(label)}"></label>`,
      bind: el => {
        const input = el.querySelector(`.jn-ft-${name}`);
        const out = el.querySelector(`.jn-ft-${name}-out`);
        let last = Number(value);
        const update = () => {
          const next = Number(input.value);
          out.textContent = shown(next);
          if (next === last) return;
          last = next;
          commit(toField(next));
        };
        input.oninput = () => {
          const next = Number(input.value);
          out.textContent = shown(next);
          if (live && next !== last) {
            last = next;
            commit(toField(next));
          }
        };
        input.onchange = update;
      }
    });

    if (group === "material") {
      if (target.canonical) return this.#materialPopover(target, commit);
      return {
        title: t("JN.Link.Material"),
        html: this.#selectField({
          className: "jn-ft-material", label: t("JN.Link.Material"), value: values.material, mixed: false,
          options: ["linen", "double"].map(value => [value, t(`JN.Link.MaterialOption.${value}`)])
        }),
        bind: el => {
          el.querySelector(".jn-ft-material").onchange = event => commit({ material: event.target.value });
        }
      };
    }
    if (group === "ends") {
      return {
        title: t("JN.Link.Ends"),
        html: this.#selectField({
          className: "jn-ft-ends", label: t("JN.Link.Ends"), value: values.ends, mixed: false,
          options: ["standard", "loose"].map(value => [value, t(`JN.Link.EndOption.${value}`)])
        }),
        bind: el => {
          el.querySelector(".jn-ft-ends").onchange = event => commit({ ends: event.target.value });
        }
      };
    }
    if (group === "thickness") {
      return range("thickness", t("JN.Link.Thickness"), 0.8, 5, 0.1, values.thickness.toFixed(1),
        value => `${Number(value).toFixed(1)} px`, value => ({ thickness: value }));
    }
    if (group === "slack") {
      const canonical = !!target.canonical;
      const current = canonical ? Number(values.hang) : Number(values.slack);
      return range("slack", t("JN.Link.Slack"), 0, 25, 1, Math.round(current * 100),
        value => `${Math.round(Number(value))}%`,
        value => (canonical ? { hang: value / 100 } : { slack: value / 100 }));
    }
    if (group === "color") {
      if (target.canonical && !target.legacyColors) return this.#linkColorPopover(target, commit);
      const swatches = (field, prefix, labelKey, current) => LINK_COLOR_OPTIONS.map(slot => {
        const label = t(slot ? `${labelKey}.${slot}` : `${labelKey}.default`);
        return `<button type="button" class="jn-ft-swatch jn-ft-swatch-${slot || "default"}${slot === current ? " on" : ""}"
          data-field="${field}" data-color="${esc(slot)}" title="${esc(label)}" aria-label="${esc(label)}"
          aria-pressed="${slot === current}"></button>`;
      }).join("");
      return {
        title: t("JN.Link.Color.default"),
        html: `<span class="jn-ft-colors" role="group" aria-label="${esc(t("JN.Link.Color.default"))}">${
          swatches("color", "color", "JN.Link.Color", values.color)}</span>`,
        bind: el => {
          el.querySelectorAll(".jn-ft-swatch").forEach(button => {
            button.onclick = () => {
              commit({ color: button.dataset.color });
              el.querySelectorAll(".jn-ft-swatch").forEach(other => {
                const on = other === button;
                other.classList.toggle("on", on);
                other.setAttribute("aria-pressed", String(on));
              });
            };
          });
        }
      };
    }
    if (group === "pattern") {
      if (target.canonical) {
        return {
          title: t("JN.Link.Pattern"),
          html: this.#selectField({
            className: "jn-ft-pattern", label: t("JN.Link.Pattern"), value: values.pattern, mixed: false,
            options: ["continuous", "interrupted", "alternating"]
              .map(value => [value, t(`JN.Link.PatternOption.${value}`)])
          }),
          bind: el => {
            el.querySelector(".jn-ft-pattern").onchange = event => commit({ pattern: event.target.value });
          }
        };
      }
      const accent = LINK_COLOR_OPTIONS.map(slot => {
        const label = t(slot ? `JN.Link.Secondary.${slot}` : "JN.Link.Secondary.default");
        return `<button type="button" class="jn-ft-swatch jn-ft-swatch-${slot || "default"}${slot === values.secondaryColor ? " on" : ""}"
          data-color="${esc(slot)}" title="${esc(label)}" aria-label="${esc(label)}"
          aria-pressed="${slot === values.secondaryColor}"></button>`;
      }).join("");
      return {
        title: t("JN.Link.Pattern"),
        html: `${this.#selectField({
          className: "jn-ft-pattern", label: t("JN.Link.Pattern"), value: values.pattern, mixed: false,
          options: ["continuous", "interrupted", "alternating"]
            .map(value => [value, t(`JN.Link.PatternOption.${value}`)])
        })}
          <div class="jn-ft-accent" ${values.pattern === "alternating" ? "" : "hidden"}>
            <span class="jn-ft-sub">${esc(t("JN.Link.SecondaryColor"))}</span>
            <span class="jn-ft-colors" role="group" aria-label="${esc(t("JN.Link.SecondaryColor"))}">${accent}</span>
          </div>`,
        bind: el => {
          const accentBox = el.querySelector(".jn-ft-accent");
          el.querySelector(".jn-ft-pattern").onchange = event => {
            accentBox.hidden = event.target.value !== "alternating";
            commit({ pattern: event.target.value });
          };
          el.querySelectorAll(".jn-ft-accent .jn-ft-swatch").forEach(button => {
            button.onclick = () => {
              commit({ secondaryColor: button.dataset.color });
              el.querySelectorAll(".jn-ft-accent .jn-ft-swatch").forEach(other => {
                const on = other === button;
                other.classList.toggle("on", on);
                other.setAttribute("aria-pressed", String(on));
              });
            };
          });
        }
      };
    }
    if (group === "presets") {
      return target.canonical
        ? this.#canonicalPresetsPopover(target, commit)
        : this.#presetsPopover(target, commit);
    }
    if (group === "actions" && target.kind === "link") return this.#linkActionsPopover(target.link);
    return null;
  }

  /** Legacy built-in and saved presets when the canonical link writer is unavailable. */
  #presetsPopover(target, commit) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    const builtInLabel = id => t(`JN.Link.Preset.${id.charAt(0).toUpperCase()}${id.slice(1)}`);
    const saveReason = target.kind === "link"
      ? t("JN.Link.PresetSaveUnavailable")
      : t("JN.Link.PresetSaveSelectLink");
    return {
      title: t("JN.Link.Presets"),
      html: `<div class="jn-ft-presets-body"></div>`,
      bind: el => {
        const host = el.querySelector(".jn-ft-presets-body");
        let status = null;
        const draw = () => {
          const pen = this.#getPen();
          host.innerHTML = renderPresetList({
            pen, current: target.values, builtInLabel, t, esc,
            canSave: false, saveReason, status
          });
          bindPresetList(host, {
            apply: id => {
              const next = applyPenPreset({ ...pen, current: target.values }, id).current;
              commit(Object.fromEntries(PEN_STYLE_KEYS.map(key => [key, next[key]])));
              draw();
            },
            rename: async id => {
              const preset = this.#getPen().presets.find(item => item.id === id);
              if (!preset) return;
              const name = await this.#promptLinkPresetName(
                t("JN.Link.PresetRenameTitle"), preset.name);
              if (!name || !host.isConnected) return;
              const next = normalizePen(this.#getPen());
              next.presets = next.presets.map(item => item.id === id ? { ...item, name } : item);
              this.#setPen(next);
              status = { text: t("JN.Link.PresetRenamed"), error: false };
              draw();
            },
            remove: async id => {
              const preset = this.#getPen().presets.find(item => item.id === id);
              if (!preset || !host.isConnected) return;
              const confirmed = await this.#confirmLinkPresetDelete(preset.name);
              if (!confirmed || !host.isConnected) return;
              this.#setPen(removePenPreset(this.#getPen(), id));
              status = { text: t("JN.Link.PresetDeleted"), error: false };
              draw();
            }
          });
        };
        draw();
      }
    };
  }

  // --- Canonical link inspector -------------------------------------------------------------

  #materialDefinitions() {
    try {
      return this.appearance?.definitions?.list?.({ kind: "link-material" }) ?? [];
    } catch {
      return [];
    }
  }

  #swatchDefinitions() {
    try {
      return (this.appearance?.definitions?.list?.({ kind: "swatch" }) ?? [])
        .filter(definition => !definition.provider || definition.provider === "journalinator");
    } catch {
      return [];
    }
  }

  /** Sample appearance for a registered material, keeping the edited link's dye and structure. */
  #sampleMaterialAppearance(definition, target) {
    const resolved = target.appearance ?? {};
    const values = target.values ?? {};
    return {
      ...resolved,
      materialId: definition?.id ?? resolved.materialId ?? "journalinator:link-linen",
      material: definition?.defaults ?? resolved.material ?? null,
      thickness: Number(values.thickness) || Number(resolved.thickness) || 2.6,
      color: this.#colorHex(values.color, this.#colorHex(resolved.color, "#b85d4d")),
      secondaryColor: this.#colorHex(
        values.secondaryColor, this.#colorHex(resolved.secondaryColor, "#c7a45e")),
      pattern: values.pattern ?? resolved.pattern ?? "continuous",
      ends: values.ends ?? resolved.ends ?? "standard"
    };
  }

  /** Fill one already-sized SVG sample slot with the same renderer used by real links. */
  #fillLinkSample(svg, appearance) {
    if (!svg || !appearance) return;
    const fragment = this.#renderCanonicalLink(
      appearance, "M2 11 Q22 3 42 11",
      { x: 2, y: 11, nx: 1, ny: 0 }, { x: 42, y: 11, nx: -1, ny: 0 });
    if (fragment) svg.append(fragment);
  }

  #materialPopover(target, commit) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    // The legacy pen store only represents the two built-in structural recipes;
    // do not offer an extension material that would be silently downgraded.
    const definitions = target.kind === "pen"
      ? this.#materialDefinitions().filter(definition =>
          definition.id === "journalinator:link-linen" || definition.id === "journalinator:link-double")
      : this.#materialDefinitions();
    const current = target.values.materialId;
    const labelFor = definition => {
      if (definition.id === "journalinator:link-linen") return t("JN.Link.MaterialOption.linen");
      if (definition.id === "journalinator:link-double") return t("JN.Link.MaterialOption.double");
      return definition.label ?? definition.id;
    };
    const rows = definitions.map(definition => {
      const label = labelFor(definition);
      return `<label class="jn-ft-material-option">
        <input type="radio" name="jn-ft-link-material" value="${esc(definition.id)}"
          ${definition.id === current ? "checked" : ""}>
        <svg class="jn-ft-material-sample" viewBox="0 0 44 14" width="44" height="14" aria-hidden="true"
          data-material-sample="${esc(definition.id)}"></svg>
        <span>${esc(label)}</span>
      </label>`;
    }).join("");
    const missing = target.missingMaterialId
      ? `<div class="jn-ft-diagnostic" data-material-missing="${esc(target.missingMaterialId)}">
          ${esc(t("JN.Toolbar.Disabled"))} · ${esc(target.missingMaterialId)}</div>`
      : "";
    return {
      title: t("JN.Link.Material"),
      html: `<div class="jn-ft-material-list" role="radiogroup" aria-label="${esc(t("JN.Link.Material"))}">
        ${rows}${missing}</div>`,
      bind: el => {
        for (const holder of el.querySelectorAll("[data-material-sample]")) {
          const definition = definitions.find(entry => entry.id === holder.dataset.materialSample);
          this.#fillLinkSample(holder, this.#sampleMaterialAppearance(definition, target));
        }
        el.querySelectorAll('input[name="jn-ft-link-material"]').forEach(input => {
          input.onchange = () => {
            if (input.checked) commit({ materialId: input.value });
          };
        });
      }
    };
  }

  #linkColorPopover(target, commit) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    const values = target.values;
    const swatches = this.#swatchDefinitions().map(definition => {
      const color = this.#colorHex(definition?.defaults?.color);
      const label = definition.label ?? definition.id;
      return `<button type="button" class="jn-ap-color-swatch" data-jn-link-color-swatch="${esc(definition.id)}"
        title="${esc(label)}" aria-label="${esc(label)}"
        style="--jn-ap-swatch-color:${esc(color)};background-color:${esc(color)}"></button>`;
    }).join("");
    const well = (field, labelKey) => `<button type="button" class="jn-ap-well jn-ft-color-well"
      data-jn-link-color-well="${field}" aria-label="${esc(t(labelKey))}">
      <span class="jn-ap-swatch" style="--jn-ap-well-color:${esc(this.#colorHex(values[field]))}"></span>
      <span class="jn-ap-well-label">${esc(t(labelKey))}</span>
    </button>`;
    return {
      title: t("JN.Link.Color.default"),
      html: `<div class="jn-ap-wells">
          ${well("color", "JN.Link.Color.default")}
          ${well("secondaryColor", "JN.Link.SecondaryColor")}
        </div>
        <div class="jn-ap-color-popover jn-ft-link-color-popover" hidden>
          <div class="jn-ap-popover-title"></div>
          <label class="jn-ap-color-field">
            <span>${esc(t("JN.Appearance.Color"))}</span>
            <input type="color" data-jn-link-color-native value="${esc(this.#colorHex(values.color))}"
              aria-label="${esc(t("JN.Appearance.Color"))}">
          </label>
          <label class="jn-ap-color-field">
            <span>${esc(t("JN.Appearance.Hex"))}</span>
            <input type="text" data-jn-link-color-hex maxlength="7"
              value="${esc(this.#colorHex(values.color))}" aria-label="${esc(t("JN.Appearance.Hex"))}">
          </label>
          <div class="jn-ap-swatches-label">${esc(t("JN.Appearance.Swatches"))}</div>
          <div class="jn-ap-color-swatches">${swatches}</div>
          <button type="button" class="jn-ap-popover-done" data-jn-link-color-done>
            ${esc(t("JN.Appearance.Done"))}</button>
        </div>`,
      bind: el => {
        const popover = el.querySelector(".jn-ft-link-color-popover");
        const title = popover?.querySelector(".jn-ap-popover-title");
        const native = popover?.querySelector("[data-jn-link-color-native]");
        const hex = popover?.querySelector("[data-jn-link-color-hex]");
        const done = popover?.querySelector("[data-jn-link-color-done]");
        let field = "color";
        const previews = {};
        const committed = {
          color: this.#colorHex(values.color),
          secondaryColor: this.#colorHex(values.secondaryColor)
        };
        const labels = {
          color: "JN.Link.Color.default",
          secondaryColor: "JN.Link.SecondaryColor"
        };
        const shownColor = key => previews[key] ?? committed[key];
        const syncWells = () => {
          for (const key of ["color", "secondaryColor"]) {
            const swatch = el.querySelector(`[data-jn-link-color-well="${key}"] .jn-ap-swatch`);
            if (swatch) swatch.style.setProperty("--jn-ap-well-color", shownColor(key));
          }
        };
        const sync = () => {
          const color = shownColor(field);
          syncWells();
          if (native && el.ownerDocument.activeElement !== native) native.value = color;
          if (hex && el.ownerDocument.activeElement !== hex) hex.value = color;
          for (const swatch of popover?.querySelectorAll("[data-jn-link-color-swatch]") ?? []) {
            const definition = this.#swatchDefinitions()
              .find(entry => entry.id === swatch.dataset.jnLinkColorSwatch);
            swatch.classList.toggle("on", this.#colorHex(definition?.defaults?.color) === color);
          }
        };
        const preview = next => {
          const color = normalizeHex(next);
          if (!color) return null;
          // Preview only: an uncommitted picker frame must not ride along in the
          // full snapshot committed by another well.
          previews[field] = color;
          sync();
          return color;
        };
        const write = next => {
          const color = normalizeHex(next);
          if (!color || committed[field] === color) return;
          delete previews[field];
          committed[field] = color;
          values[field] = literalColor(color);
          sync();
          // Commit once on change, not on every native-picker input frame: rapid
          // applies would all capture the same expected revision and the later
          // colours would be rejected as stale.
          commit({ [field]: literalColor(color) });
        };
        const open = nextField => {
          field = nextField;
          if (!popover) return;
          if (title) title.textContent = t(labels[field]);
          popover.hidden = false;
          for (const key of Object.keys(previews)) delete previews[key];
          const color = shownColor(field);
          if (native) native.value = color;
          if (hex) hex.value = color;
          sync();
        };
        for (const button of el.querySelectorAll("[data-jn-link-color-well]")) {
          button.onclick = () => open(button.dataset.jnLinkColorWell);
        }
        if (native) {
          native.oninput = () => preview(native.value);
          native.onchange = () => write(native.value);
        }
        if (hex) {
          hex.oninput = () => preview(hex.value);
          hex.onchange = () => write(hex.value);
          hex.onblur = () => write(hex.value);
        }
        for (const swatch of popover?.querySelectorAll("[data-jn-link-color-swatch]") ?? []) {
          swatch.onclick = () => {
            const definition = this.#swatchDefinitions()
              .find(entry => entry.id === swatch.dataset.jnLinkColorSwatch);
            write(this.#colorHex(definition?.defaults?.color));
          };
        }
        if (done) done.onclick = () => { popover.hidden = true; };
      }
    };
  }

  async #promptLinkPresetName(title, initial = "") {
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    if (typeof DialogV2?.prompt !== "function") return null;
    const escape = value => globalThis.foundry?.utils?.escapeHTML?.(String(value ?? ""))
      ?? String(value ?? "");
    const value = await DialogV2.prompt({
      window: { title },
      content: `<input type="text" name="value" autofocus maxlength="120" value="${escape(initial)}">`,
      render: (_event, dialog) => {
        const input = dialog.element.querySelector('input[name="value"]');
        input?.focus();
        input?.select();
      },
      ok: {
        label: t("JN.Common.OK"),
        callback: (_event, button) => button.form.elements.value.value.trim()
      },
      rejectClose: false
    });
    return typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : null;
  }

  async #confirmLinkPresetDelete(name) {
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    if (typeof DialogV2?.confirm !== "function") return false;
    const escape = value => globalThis.foundry?.utils?.escapeHTML?.(String(value ?? ""))
      ?? String(value ?? "");
    return Boolean(await DialogV2.confirm({
      window: { title: t("JN.Link.PresetDeleteTitle") },
      content: `<p>${escape(t("JN.Link.PresetDeleteConfirm", { name: String(name ?? "") }))}</p>`
    }));
  }

  #canonicalPresetsPopover(target, commit) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    const label = text => esc(text);
    const userPrefix = `user-${String(globalThis.game?.user?.id ?? "local").toLowerCase()}:`;
    const row = preset => {
      const personal = !preset.builtIn && String(preset.id).startsWith(userPrefix);
      return `<div class="jn-link-preset-row${personal ? "" : " jn-link-preset-sealed"}"
          data-preset-id="${esc(preset.id)}">
        <button type="button" class="jn-ft-preset jn-ft-link-preset"
          data-jn-link-preset="${esc(preset.id)}"${preset.builtIn ? ' data-sealed="true"' : ""}>
          <svg class="jn-ft-material-sample" viewBox="0 0 44 14" width="44" height="14" aria-hidden="true"
            data-preset-sample="${esc(preset.id)}"></svg>
          <span>${label(preset.label)}</span>
          ${preset.builtIn ? `<small>${esc(t("JN.Appearance.Sealed"))}</small>` : ""}
        </button>
        ${personal ? `<button type="button" class="jn-link-preset-more"
            data-preset-more="${esc(preset.id)}" aria-haspopup="menu" aria-expanded="false"
            aria-label="${esc(t("JN.Link.PresetMoreActions"))}"
            title="${esc(t("JN.Link.PresetMoreActions"))}">\u22ef</button>
          <div class="jn-link-preset-actions" role="menu" hidden>
            <button type="button" role="menuitem" class="jn-link-preset-rename"
              data-preset-rename="${esc(preset.id)}">${esc(t("JN.Link.PresetRename"))}</button>
            <button type="button" role="menuitem" class="jn-link-preset-delete"
              data-preset-delete="${esc(preset.id)}">${esc(t("JN.Link.PresetDelete"))}</button>
          </div>` : ""}
      </div>`;
    };
    return {
      title: t("JN.Link.Presets"),
      html: `<div class="jn-ft-presets-body"></div>`,
      bind: el => {
        const host = el.querySelector(".jn-ft-presets-body");
        const service = this.appearance?.presets;
        const register = service?.register;
        const hasLink = target.kind === "link" && Boolean(target.link?.id);
        const canSave = hasLink && typeof register === "function";
        const saveReason = !hasLink
          ? t("JN.Link.PresetSaveSelectLink")
          : typeof register !== "function" ? t("JN.Link.PresetSaveUnavailable") : "";
        let status = null;
        const statusMarkup = () => status
          ? `<div class="jn-link-preset-status${status.error ? " is-error" : ""}"
              role="status" aria-live="polite" data-error="${status.error ? "true" : "false"}">${esc(status.text)}</div>`
          : "";
        const setStatus = (key, { error = false } = {}) => {
          status = { text: t(key), error };
          if (host.isConnected) draw();
        };
        const closeMenus = except => {
          host.querySelectorAll(".jn-link-preset-actions").forEach(actions => {
            if (actions === except) return;
            actions.hidden = true;
            actions.closest(".jn-link-preset-row")?.querySelector("[data-preset-more]")
              ?.setAttribute("aria-expanded", "false");
          });
        };
        const savePreset = async () => {
          if (!hasLink || typeof register !== "function") {
            setStatus("JN.Link.PresetSaveUnavailable", { error: true });
            return;
          }
          const name = await this.#promptLinkPresetName(
            t("JN.Link.PresetNameTitle"), t("JN.Link.PresetDefaultName"));
          if (!name || !host.isConnected) return;
          const stored = this.#storedLinkPresetValues(target.link);
          if (!stored) {
            setStatus("JN.Link.PresetSaveNoStored", { error: true });
            return;
          }
          const { id } = this.#personalLinkPresetId();
          const preset = {
            version: 1,
            id,
            label: name,
            values: { link: stored },
            unset: []
          };
          try {
            await register(preset, { persist: true });
            if (!host.isConnected) return;
            setStatus("JN.Link.PresetSaved");
          } catch {
            setStatus("JN.Link.PresetSaveFailed", { error: true });
          }
        };
        const renamePreset = async preset => {
          if (!preset || typeof register !== "function") return;
          const name = await this.#promptLinkPresetName(
            t("JN.Link.PresetRenameTitle"), String(preset.label ?? preset.id));
          if (!name || !host.isConnected) return;
          try {
            await register({
              version: preset.version ?? 1,
              id: preset.id,
              label: name,
              values: preset.values,
              unset: preset.unset ?? []
            }, { persist: true });
            if (!host.isConnected) return;
            status = { text: t("JN.Link.PresetRenamed"), error: false };
            draw();
          } catch {
            setStatus("JN.Link.PresetRenameFailed", { error: true });
          }
        };
        const deletePreset = async preset => {
          if (!preset || typeof service?.remove !== "function") {
            setStatus("JN.Link.PresetDeleteFailed", { error: true });
            return;
          }
          const confirmed = await this.#confirmLinkPresetDelete(preset.label ?? preset.id);
          if (!confirmed || !host.isConnected) return;
          try {
            const removed = await service.remove(preset.id);
            if (!host.isConnected) return;
            status = {
              text: t(removed === true ? "JN.Link.PresetDeleted" : "JN.Link.PresetDeleteFailed"),
              error: removed !== true
            };
            draw();
          } catch {
            setStatus("JN.Link.PresetDeleteFailed", { error: true });
          }
        };
        const draw = () => {
          const presets = this.#linkPresets();
          const builtIns = presets.filter(preset => preset.builtIn);
          const personal = presets.filter(preset => !preset.builtIn);
          host.innerHTML = `
            <div class="jn-ft-presets-built-in">${builtIns.map(row).join("")}</div>
            ${personal.length ? `<div class="jn-ft-sub">${esc(t("JN.Link.PresetsMine"))}</div>
              <div class="jn-ft-presets-mine">${personal.map(row).join("")}</div>` : ""}
            <div class="jn-ft-preset-save-row">
              <button type="button" class="jn-ft-preset-save jn-link-preset-save"
                data-jn-link-save-preset ${canSave ? "" : "disabled"}
                ${!canSave && saveReason ? `title="${esc(saveReason)}"` : ""}>${esc(t("JN.Link.SaveAsPreset"))}</button>
              ${!canSave && saveReason ? `<span class="jn-link-preset-reason">${esc(saveReason)}</span>` : ""}
            </div>
            ${statusMarkup()}`;
          for (const holder of host.querySelectorAll("[data-preset-sample]")) {
            const preset = presets.find(entry => entry.id === holder.dataset.presetSample);
            if (!preset) continue;
            const values = preset.values.link;
            const definition = this.#materialDefinitions()
              .find(entry => entry.id === values.materialId);
            this.#fillLinkSample(holder, {
              ...values,
              material: definition?.defaults ?? null,
              color: this.#colorHex(values.color, "#b85d4d"),
              secondaryColor: this.#colorHex(values.secondaryColor, "#c7a45e")
            });
          }
          for (const button of host.querySelectorAll("[data-jn-link-preset]")) {
            button.onclick = () => {
              const preset = presets.find(entry => entry.id === button.dataset.jnLinkPreset);
              if (!preset) return;
              commit(this.#canonicalFields(preset.values.link));
            };
          }
          for (const button of host.querySelectorAll("[data-preset-more]")) {
            button.onclick = event => {
              event.preventDefault();
              event.stopPropagation();
              const actions = button.closest(".jn-link-preset-row")
                ?.querySelector(".jn-link-preset-actions");
              if (!actions) return;
              const open = actions.hidden;
              closeMenus(actions);
              actions.hidden = !open;
              button.setAttribute("aria-expanded", String(open));
            };
          }
          for (const button of host.querySelectorAll("[data-preset-rename]")) {
            const preset = presets.find(entry => entry.id === button.dataset.presetRename);
            button.onclick = event => {
              event.preventDefault();
              event.stopPropagation();
              renamePreset(preset);
            };
          }
          for (const button of host.querySelectorAll("[data-preset-delete]")) {
            const preset = presets.find(entry => entry.id === button.dataset.presetDelete);
            button.onclick = event => {
              event.preventDefault();
              event.stopPropagation();
              deletePreset(preset);
            };
          }
          const saveButton = host.querySelector("[data-jn-link-save-preset]");
          if (saveButton) saveButton.onclick = savePreset;
        };
        draw();
      }
    };
  }

  /** Per-link actions: route detach, free pins, GM controls and delete. */
  #linkActionsPopover(initial) {
    let link = initial;
    const deleteButton = `<button type="button" class="jn-ft-action jn-link-delete danger" title="${t("JN.Link.Delete")}">
      <i class="fa-solid fa-trash" aria-hidden="true"></i> ${t("JN.Link.Delete")}</button>`;
    const extras = link.boardPinLink ? ""
      : `${this.#clearBoardPinsButton(link)}${this.#routeDetachButtons(link)}`;
    return {
      title: t("JN.Link.Actions"),
      html: `<div class="jn-ft-actions">${extras}${deleteButton}</div>`,
      bind: el => {
        const done = () => this.#closeFloatingPopover();
        const click = (selector, fn) => {
          const button = el.querySelector(selector);
          if (button) button.onclick = () => { fn(); done(); };
        };
        click(".jn-link-clear-pins", () => this.callbacks.onClearThreadPins?.(link.sourceId, link.id));
        el.querySelectorAll(".jn-link-detach").forEach(button => {
          button.onclick = () => {
            this.callbacks.onDetachRouteNote?.(link.sourceId, link.id, button.dataset.routeNoteId, foundry.utils.randomID());
            done();
          };
        });
        click(".jn-link-delete", () => { this.#requestDeleteLink(link); this.#closeLinkToolbar(); });
      }
    };
  }

  /** Clear the free board waypoints when a split is blocked by them; route data is untouched. */
  #clearBoardPinsButton(link) {
    if (typeof this.callbacks.onClearThreadPins !== "function") return "";
    if (!Array.isArray(link.pins) || link.pins.length === 0) return "";
    return `<button type="button" class="jn-ft-action jn-link-clear-pins" title="${t("JN.Route.ClearPins")}">${t("JN.Route.ClearPins")}</button>`;
  }

  /** Optional detach action for each note routed through this thread (Route A waypoint). */
  #routeDetachButtons(link) {
    // Hidden links live in a separate store with their own route policy; only expose the plain
    // shared detach operation here rather than guessing at vault authority. Local/private
    // canvases have no route callback and therefore offer no false affordance.
    if (typeof this.callbacks.onDetachRouteNote !== "function") return "";
    const routed = Array.isArray(link.routeAnchors) ? link.routeAnchors : [];
    return routed.map(entry => {
      const note = this.notes.find(item => item._id === entry?.noteId);
      // The page name is an internal storage id in schema v2. Label the action with the same
      // derived title/excerpt every other surface uses, never `note.name` or the removed
      // `system.label`.
      const name = note ? noteSearchLabel(note) : "";
      const suffix = name ? ` · ${foundry.utils.escapeHTML(name)}` : "";
      return `<button type="button" class="jn-ft-action jn-link-detach" data-route-note-id="${foundry.utils.escapeHTML(String(entry?.noteId ?? ""))}"
        title="${t("JN.Route.Detach")}">${t("JN.Route.Detach")}${suffix}</button>`;
    }).join("");
  }


  #centerOnContent() {
    const positions = Object.values(this.layout.cards ?? {});
    if (!positions.length) return;
    const xs = positions.map(p => p.x), ys = positions.map(p => p.y);
    const x0 = Math.min(...xs), y0 = Math.min(...ys);
    const x1 = Math.max(...xs) + 220, y1 = Math.max(...ys) + 150;
    const rect = this.root.getBoundingClientRect();
    const k = Math.max(0.3, Math.min(1, rect.width / (x1 - x0 + 100), rect.height / (y1 - y0 + 100)));
    this.view.k = k || 1;
    this.view.x = (rect.width - (x1 - x0) * this.view.k) / 2 - x0 * this.view.k;
    this.view.y = (rect.height - (y1 - y0) * this.view.k) / 2 - y0 * this.view.k;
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
  fitNotes(ids = null) {
    const wanted = Array.isArray(ids) && ids.length ? ids : [...this.cardEls.keys()];
    const boxes = [];
    for (const id of wanted) {
      if (!this.cardEls.has(id)) continue;
      const box = this.#cardBox(id);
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
    const rect = this.root.getBoundingClientRect();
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
    this.viewUserInitiated = true;
    this.view.k = Math.min(1, Math.max(0.3, raw));
    this.view.x = (rect.width - width * this.view.k) / 2 - x0 * this.view.k;
    this.view.y = (rect.height - height * this.view.k) / 2 - y0 * this.view.k;
    this.hasCentered = true;
    this.#applyTransform();
    this.#syncFloatingToolbar();
    return true;
  }

  #applyTransform() {
    this.world.style.transform = `translate(${this.view.x}px, ${this.view.y}px) scale(${this.view.k})`;
    // Cork tile size is world-anchored: the base size is set once, CSS scales it by zoom, and
    // the tile origin follows pan. That keeps the texture locked to the board instead of
    // drifting or shimmering behind the cards.
    const cork = this.patternSize || 320;
    this.root.style.setProperty("--jn-board-cork-size", `${cork}px`);
    this.root.style.setProperty("--jn-board-zoom", String(this.view.k));
    this.root.style.setProperty("--jn-board-pattern-pos", `${this.view.x}px ${this.view.y}px`);
    this.root.classList.toggle("jn-far-zoom", this.view.k < 0.48);
    this.#paintBackground();
    this.#syncZoomComp();
    this.#syncSelectionBar();
    if (this.viewUserInitiated) {
      this.viewUserInitiated = false;
      this.callbacks.onViewChange?.({ x: this.view.x, y: this.view.y, k: this.view.k });
    }
  }

  /**
   * Pin heads stay a fixed world size so they keep their proportions with the cards. Only their
   * invisible hit target is zoom-compensated, so a tiny pin at low zoom is still easy to grab and
   * a link endpoint entering that target snaps to it.
   */
  #syncZoomComp() {
    const k = this.view.k || 1;
    const comp = 1 / k;
    this.root.style.setProperty("--jn-zoom-comp", String(comp));
    this.root.style.setProperty("--jn-main-pin-size", `${PIN_WORLD_SIZE}px`);
    this.root.style.setProperty("--jn-pin-hit-size", `${PIN_SCREEN_HIT_SIZE / k}px`);
    this.#syncCanonicalPinSizes();
    if (this.pinPopover) this.#positionPinPopover(this.pinPopover.anchor);
  }

  #queueZoomComp() {
    if (this.zoomFrame !== null) return;
    const win = this.root.ownerDocument.defaultView;
    if (!win?.requestAnimationFrame) { this.#syncZoomComp(); return; }
    this.zoomFrame = win.requestAnimationFrame(() => {
      this.zoomFrame = null;
      this.#syncZoomComp();
    });
  }

  /**
   * Board knobs the canvas itself owns: the pattern pans and zooms with the world, so its
   * size/position cannot live purely in CSS. Everything else is on the app root.
   */
  setTheme(theme) {
    // Cork size belongs to the material token, not the retired legacy board-pattern size.
    const materialSize = Number(theme?.materials?.board?.size);
    const boardSize = Number(theme?.board?.patternSize);
    this.patternSize = Number.isFinite(materialSize) && materialSize > 0
      ? materialSize
      : (Number.isFinite(boardSize) && boardSize > 0 ? boardSize : 320);
    // The visual canvas has no legacy dot/grid option. Keep the dataset limited to the two
    // supported values: "stylized" for the cork material or "none" when a theme explicitly
    // disables board patterning.
    this.root.dataset.boardPattern = theme?.board?.pattern === "none" ? "none" : "stylized";
    this.#applyTransform();
  }

  #zoomAt(clientX, clientY, k) {
    k = Math.min(2.2, Math.max(0.3, k));
    const rect = this.root.getBoundingClientRect();
    const px = clientX - rect.left, py = clientY - rect.top;
    this.viewUserInitiated = true;
    this.view.x = px - (px - this.view.x) * k / this.view.k;
    this.view.y = py - (py - this.view.y) * k / this.view.k;
    this.view.k = k;
    this.#applyTransform();
    this.#syncFloatingToolbar();
  }

  #toWorld(clientX, clientY, rect = null) {
    const bounds = rect ?? this.root.getBoundingClientRect();
    return {
      x: (clientX - bounds.left - this.view.x) / this.view.k,
      y: (clientY - bounds.top - this.view.y) / this.view.k
    };
  }

  /**
   * The draw preview is a real thread in the pen's look (material, thickness, dye, hang, ends),
   * so what you see while dragging is what the link will be.
   */
  #startLinkPreview() {
    this.previewPath = document.createElementNS("http://www.w3.org/2000/svg", "g");
    this.previewGeometry = null;
    this.previewCanonical = null;
    this.#restylePreview();
    this.svg.appendChild(this.previewPath);
  }

  #restylePreview() {
    const group = this.previewPath;
    if (!group) return;
    const style = this.#getPen().current;
    const canonical = this.#resolvePenAppearance(style);
    if (canonical) {
      this.previewCanonical = canonical;
      group.setAttribute("class", "jn-link-preview");
      group.removeAttribute("style");
      const geometry = this.previewGeometry;
      if (!geometry) { group.replaceChildren(); return; }
      this.#paintPreview(geometry.start, geometry.end, geometry.pins, true);
      return;
    }
    this.previewCanonical = null;
    const cosmetics = resolveLinkCosmetics(style);
    const specs = threadLayerSpecs(cosmetics.material, cosmetics.thickness);
    group.setAttribute("class", `jn-link-preview ${threadClasses({ color: style.color, cosmetics })}`);
    group.setAttribute("style", threadStyle(specs));
    const geometry = this.previewGeometry;
    if (!geometry) { group.replaceChildren(); return; }
    this.#paintPreview(geometry.start, geometry.end, geometry.pins, true);
  }

  /** Re-skins a live preview after the pen changed (wheel shortcut, right-panel edit). */
  #refreshLinkPreviewStyle() {
    if (this.previewPath) this.#restylePreview();
  }

  /** Moves the preview thread; markup is rebuilt only when the pen's look changed. */
  #paintPreview(start, end, pins = [], rebuild = false) {
    const group = this.previewPath;
    if (!group) return;
    const style = this.#getPen().current;
    const cosmetics = resolveLinkCosmetics(style);
    const canonical = this.previewCanonical ?? this.#resolvePenAppearance(style);
    const slack = canonical && Number.isFinite(Number(canonical.hang))
      ? Number(canonical.hang) : cosmetics.slack;
    const { path: d, start: aimedStart, end: aimedEnd } = pinnedThreadPath(
      { ...start, nx: start.nx ?? 0, ny: start.ny ?? 0 }, { ...end, nx: end.nx ?? 0, ny: end.ny ?? 0 },
      pins, null, slack);
    this.previewGeometry = { start, end, pins };
    if (canonical) {
      this.previewCanonical = canonical;
      if (rebuild || !group.querySelector(".jn-ap-link")) {
        const fragment = this.#renderCanonicalLink(canonical, d, aimedStart, aimedEnd);
        if (fragment) {
          group.replaceChildren(fragment);
          return;
        }
      } else {
        group.querySelectorAll(".jn-ap-link-layer, .jn-ap-link-accent-layer")
          .forEach(layer => layer.setAttribute("d", d));
        updateThreadTails([...group.querySelectorAll(".jn-ap-link-tail")], aimedStart, aimedEnd);
        return;
      }
    }
    if (rebuild || !group.firstElementChild) {
      group.innerHTML = threadStrokes({ d, cosmetics, start: aimedStart, end: aimedEnd });
      return;
    }
    group.querySelectorAll(".jn-thread-layer").forEach(line => line.setAttribute("d", d));
    updateThreadTails([...group.querySelectorAll(".jn-thread-tail")], aimedStart, aimedEnd);
  }

  #endLinkPreview() {
    this.previewPath?.remove();
    this.previewPath = null;
    this.previewGeometry = null;
    this.previewPin?.remove();
    this.previewPin = null;
  }

  #setSelection(ids, primary = null, labelIds = [], pinRefs = []) {
    this.#highlightLabels(labelIds);
    this.selectedNoteIds = new Set(ids);
    this.selectedNoteId = primary;
    this.selectedPinRef = null;
    this.selectedPinRefs = new Set(pinRefs);
    this.selectedLinkId = null;
    this.#syncPinSelection();
    this.#syncLinkSelection();
    for (const [id, el] of this.cardEls) el.classList.toggle("selected", this.selectedNoteIds.has(id));
    this.#syncFloatingToolbar();
    this.#syncFloatingToolbar();
    this.callbacks.onSelectNote(primary);
  }

  #highlightLabels(ids) {
    this.selectedLabelIds = new Set(ids);
    for (const label of this.root.querySelectorAll(".jn-label, .jn-card-stamps .jn-stamp")) {
      label.classList.toggle("jn-label-selected", this.selectedLabelIds.has(label.dataset.stampLabelId ?? label.dataset.id));
    }
  }

  #selectLabel(id) {
    this.#setSelection([], null, [id]);
  }

  #showSelectionBox(sx, sy, x, y) {
    const rect = this.root.getBoundingClientRect();
    const left = Math.min(sx, x) - rect.left;
    const top = Math.min(sy, y) - rect.top;
    this.selectionBox.style.left = `${left}px`;
    this.selectionBox.style.top = `${top}px`;
    this.selectionBox.style.width = `${Math.abs(x - sx)}px`;
    this.selectionBox.style.height = `${Math.abs(y - sy)}px`;
    this.selectionBox.style.display = "block";
  }

  #finishSelection(drag, clientX, clientY) {
    this.selectionBox.style.display = "none";
    if (drag.moved <= DRAG_THRESHOLD) {
      this.#setSelection([], null, [], []);
      return;
    }
    const left = Math.min(drag.sx, clientX);
    const right = Math.max(drag.sx, clientX);
    const top = Math.min(drag.sy, clientY);
    const bottom = Math.max(drag.sy, clientY);
    const intersects = el => {
      const box = el.getBoundingClientRect();
      return box.right >= left && box.left <= right && box.bottom >= top && box.top <= bottom;
    };
    const topLeft = this.#toWorld(left, top);
    const bottomRight = this.#toWorld(right, bottom);
    const x0 = Math.min(topLeft.x, bottomRight.x), x1 = Math.max(topLeft.x, bottomRight.x);
    const y0 = Math.min(topLeft.y, bottomRight.y), y1 = Math.max(topLeft.y, bottomRight.y);
    if (this.selectionMode === "pins") {
      // Pins only: attached pins stay stable refs; owners/labels/links are never added.
      const refs = new Set(drag.additive ? drag.initialPinRefs ?? [] : []);
      for (const pin of this.pinLayer.querySelectorAll("[data-pin-ref]")) {
        const ref = pin.dataset.pinRef;
        if (this.excludeMainPins && this.#isMainPinRef(ref)) continue;
        const point = this.#pinPoint(ref);
        if (!point || point.x < x0 || point.x > x1 || point.y < y0 || point.y > y1) continue;
        refs.add(ref);
      }
      this.#setSelection([], null, [], [...refs]);
      return;
    }
    const notes = new Set(drag.additive ? drag.initialIds : []);
    const labels = new Set(drag.additive ? drag.initialLabelIds : []);
    for (const [id, el] of this.cardEls) {
      if (intersects(el) && !this.#isLocked(id)) notes.add(id);
    }
    for (const [id, el] of this.labelEls) {
      if (intersects(el)) labels.add(id);
    }
    // Pins use world positions because their DOM boxes are tiny and may be zero-sized in
    // embedded/nonvisual environments. An attached pin selects its owning note; only free board
    // pins join the selection as independent objects.
    const pins = new Set(drag.additive ? drag.initialPinRefs ?? [] : []);
    for (const pin of this.pinLayer.querySelectorAll("[data-pin-ref]")) {
      const ref = pin.dataset.pinRef;
      const point = this.#pinPoint(ref);
      if (!point || point.x < x0 || point.x > x1 || point.y < y0 || point.y > y1) continue;
      if (ref.startsWith("p:")) {
        const data = this.layout.pins?.[ref.slice(2)];
        if (data?.noteId && this.cardEls.has(data.noteId) && !this.#isLocked(data.noteId)) notes.add(data.noteId);
        else if (data && !data.noteId) pins.add(ref);
      } else if (ref.startsWith("n:") && pin.dataset.noteId && !this.#isLocked(pin.dataset.noteId)) {
        notes.add(pin.dataset.noteId);
      }
    }
    const ids = [...notes];
    this.#setSelection(ids, ids.length === 1 && !labels.size ? ids[0] : null, labels, [...pins]);
  }

  #closeContextMenu() {
    this.contextMenu.style.display = "none";
    this.contextMenu.innerHTML = "";
  }

  // --- Wheel style shortcuts ------------------------------------------------------------------

  /** "pen" while a thread is being drawn, "link" over the selected thread, otherwise null. */
  #wheelStyleTarget(ev) {
    if (this.readOnly) return null;
    if (this.pinInteraction?.mode === "thread") return "pen";
    const hit = ev.target.closest?.(".jn-link-hit, .jn-pin-link-hit");
    if (hit && this.selectedLinkId && hit.dataset.id === this.selectedLinkId) return "link";
    return null;
  }

  #wheelStyle(ev, scope) {
    const steps = wheelSteps(ev);
    if (!steps) return;
    const options = { alt: ev.altKey, steps };
    if (scope === "pen") {
      const pen = this.#getPen();
      const fields = wheelAdjust(pen.current, options);
      this.#setPen(updatePenStyle(pen, fields));
      this.#showWheelHint(ev, fields);
      return;
    }
    const link = this.linksById.get(this.selectedLinkId);
    if (!link) return;
    const now = Date.now();
    let edit = this.wheelEdit;
    const canonical = this.#resolveLinkAppearance(this.#linkAppearanceContext(link));
    const canonicalMode = Boolean(canonical && typeof this.callbacks?.onUpdateLinkAppearance === "function");
    // A burst of notches is one edit: it keeps a running value (the document round trip lags)
    // and is written at most every 120 ms, plus once more when the burst ends.
    if (!edit || edit.id !== link.id || now - edit.touched > 600) {
      edit = this.wheelEdit = canonicalMode
        ? {
            id: link.id, canonical: true, values: this.#canonicalValues(canonical),
            pending: {}, last: 0, timer: null, touched: now
          }
        : {
            id: link.id, canonical: false, values: { ...resolveLinkCosmetics(link) },
            pending: {}, last: 0, timer: null, touched: now
          };
    }
    const fields = canonicalMode
      ? wheelAdjust({ thickness: edit.values.thickness, slack: edit.values.hang }, options)
      : wheelAdjust(edit.values, options);
    const mapped = canonicalMode
      ? (fields.slack !== undefined ? { hang: fields.slack } : { thickness: fields.thickness })
      : fields;
    Object.assign(edit.values, mapped);
    Object.assign(edit.pending, mapped);
    edit.touched = now;
    this.#showWheelHint(ev, fields);
    const flush = () => {
      edit.timer = null;
      if (!Object.keys(edit.pending).length) return;
      const pending = edit.pending;
      edit.pending = {};
      edit.last = Date.now();
      const current = this.linksById.get(edit.id);
      if (!current) return;
      if (edit.canonical) {
        this.#updateCanonicalLink(current, edit.values, {});
      } else if (current.boardPinLink) {
        this.callbacks.onBoardPinAction?.({ type: "updateLink", linkId: current.id, fields: pending });
      } else {
        this.callbacks.onUpdateLink?.(current.sourceId, current.id, pending);
      }
    };
    if (now - edit.last >= 120) flush();
    else if (edit.timer === null) {
      edit.timer = this.root.ownerDocument.defaultView.setTimeout(flush, 120 - (now - edit.last));
    }
  }

  /** A small readout beside the cursor so a wheel adjustment is never blind. */
  #showWheelHint(ev, fields) {
    const win = this.root.ownerDocument.defaultView;
    let hint = this.wheelHint;
    if (!hint?.isConnected) {
      hint = this.wheelHint = this.root.ownerDocument.createElement("div");
      hint.className = "jn-wheel-hint";
      hint.setAttribute("role", "status");
      this.root.append(hint);
    }
    hint.textContent = "slack" in fields
      ? `${t("JN.Link.Slack")} ${Math.round(fields.slack * 100)}%`
      : `${t("JN.Link.Thickness")} ${fields.thickness.toFixed(1)} px`;
    const bounds = this.root.getBoundingClientRect();
    hint.style.left = `${ev.clientX - bounds.left + 16}px`;
    hint.style.top = `${ev.clientY - bounds.top + 16}px`;
    hint.hidden = false;
    win.clearTimeout(this.wheelHintTimer);
    this.wheelHintTimer = win.setTimeout(() => { hint.hidden = true; }, 800);
  }

  // --- Edge pan -------------------------------------------------------------------------------

  /** True while a pin drag (new thread or moving a pin) may auto-scroll the camera. */
  #edgePanWanted() {
    return !!this.pinInteraction
      && (this.pinInteraction.mode === "thread" || this.pinInteraction.mode === "move"
        || this.pinInteraction.mode === "move-owner");
  }

  #startEdgePan() {
    if (this.edgePanFrame !== null && this.edgePanFrame !== undefined) return;
    const win = this.root.ownerDocument.defaultView;
    if (!win?.requestAnimationFrame || !this.#edgePanWanted() || !this.lastPointer) return;
    const rect = this.root.getBoundingClientRect();
    const velocity = edgePanVelocity(this.lastPointer.x, this.lastPointer.y, rect);
    if (!velocity.x && !velocity.y) return;
    this.edgePanFrame = win.requestAnimationFrame(() => this.#edgePanTick());
  }

  #edgePanTick() {
    this.edgePanFrame = null;
    // A detached canvas must never keep scrolling a camera nobody can see.
    if (!this.root.isConnected || !this.#edgePanWanted() || !this.lastPointer) return;
    const rect = this.root.getBoundingClientRect();
    const velocity = edgePanVelocity(this.lastPointer.x, this.lastPointer.y, rect);
    if (!velocity.x && !velocity.y) return;
    // Velocity already points the way the world should slide (opposite the pointer).
    this.viewUserInitiated = true;
    this.view.x += velocity.x;
    this.view.y += velocity.y;
    this.#applyTransform();
    // The pointer has not moved but the world under it has: redraw the drag from the same
    // screen point so the thread (or pin) follows the camera.
    this.#updatePinInteraction({ clientX: this.lastPointer.x, clientY: this.lastPointer.y });
    this.#startEdgePan();
  }

  #stopEdgePan() {
    if (this.edgePanFrame === null || this.edgePanFrame === undefined) return;
    this.root.ownerDocument.defaultView.cancelAnimationFrame(this.edgePanFrame);
    this.edgePanFrame = null;
  }

  togglePinTool() {
    if (this.readOnly) return this.#warnReadOnly();
    // Placement and Pins-only selection have explicit precedence: arming placement ends it.
    this.#leavePinsSelectionMode();
    this.pinTool = !this.pinTool;
    this.root.classList.toggle("jn-placing-pin", this.pinTool);
    this.callbacks.onPinToolChange?.(this.pinTool);
    if (!this.pinTool) this.#cancelPinInteraction();
    // With the tool armed and nothing selected the right panel edits the pen.
    this.#syncFloatingToolbar();
  }

  deactivatePinTool() {
    if (this.pinTool) this.togglePinTool();
  }

  /**
   * R1: the secondary button is the single cancel path for an armed pin tool. It clears the
   * preview thread, any in-progress gesture/pending pointer capture, the placement class and
   * the external button state. It never emits a pin/link/board action or opens a menu.
   */
  #cancelPinToolFromSecondary(ev = null) {
    if (!this.pinTool) return false;
    this.#cancelPinInteraction();
    try {
      if (ev && this.root.hasPointerCapture?.(ev.pointerId)) {
        this.root.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // Synthetic/unsupported pointer ids are best-effort.
    }
    this.pinTool = false;
    this.root.classList.remove("jn-placing-pin");
    this.callbacks.onPinToolChange?.(false);
    this.#syncFloatingToolbar();
    return true;
  }

  /** The live selected pin first, then the live hovered pin. A stale ref never wins. */
  #pinDeleteRef() {
    if (this.selectedPinRef && this.#pinPoint(this.selectedPinRef)) return this.selectedPinRef;
    if (this.hoverPinRef && this.#pinPoint(this.hoverPinRef)) return this.hoverPinRef;
    return null;
  }

  #deleteTargetPin(ref = this.#pinDeleteRef()) {
    if (!ref || !this.#pinPoint(ref)?.movable || this.readOnly) return false;
    const pin = [...this.pinLayer.querySelectorAll("[data-pin-ref]")]
      .find(candidate => candidate.dataset.pinRef === ref);
    if (pin?.dataset.noteId && this.#isLocked(pin.dataset.noteId)) {
      this.#warnLocked();
      return false;
    }
    this.#cancelPinInteraction();
    // The deleted pin must not keep owning a later Delete press through the hover slot.
    if (this.hoverPinRef === ref) this.hoverPinRef = null;
    this.selectedPinRefs.delete(ref);
    this.#setSelectedPin(null);
    this.callbacks.onBoardPinAction?.({ type: "delete", ref });
    return true;
  }

  #hitCanvas(ev) {
    const layers = this.root.ownerDocument.elementsFromPoint?.(ev.clientX, ev.clientY) ?? [ev.target];
    const elements = [...layers, ev.target].filter(element => this.root.contains(element));
    const pin = elements.find(element => element.closest?.("[data-pin-ref]"))?.closest("[data-pin-ref]");
    if (pin) return { ref: pin.dataset.pinRef, noteId: pin.dataset.noteId ?? "", directPin: true };
    const card = elements.find(element => element.closest?.(".jn-card"))?.closest(".jn-card");
    if (!card) {
      const world = this.#toWorld(ev.clientX, ev.clientY);
      for (const [id] of [...this.cardEls].reverse()) {
        const box = this.#cardBox(id);
        const angle = -(box.rotation ?? 0) * Math.PI / 180;
        const dx = world.x - box.x - box.w / 2, dy = world.y - box.y - box.h / 2;
        const x = dx * Math.cos(angle) - dy * Math.sin(angle);
        const y = dx * Math.sin(angle) + dy * Math.cos(angle);
        if (Math.abs(x) <= box.w / 2 && Math.abs(y) <= box.h / 2)
          return { ref: pinRef(id), noteId: id, directPin: false };
      }
    }
    return { ref: card ? pinRef(card.dataset.id) : null, noteId: card?.dataset.id ?? "", directPin: false };
  }

  /** Records time of any pin press/move/release so the board menu cannot open at its release point. */
  #markPinGesture() {
    this.lastPinGestureAt = Date.now();
  }

  /**
   * A board menu is only for a double click that starts and ends on empty canvas. The press
   * sequence is filtered before this call; here the release point must contain no pin, card,
   * label, or link, and no pin gesture may have just occurred.
   */
  #boardMenuAllowed(ev, layers = null) {
    if (this.readOnly || this.pinTool) return false;
    if (Date.now() - this.lastPinGestureAt < BOARD_MENU_PIN_GRACE_MS) return false;
    const elements = layers
      ?? this.root.ownerDocument.elementsFromPoint?.(ev.clientX, ev.clientY)
      ?? [ev.target];
    const blocked = selector => ev.target.closest?.(selector)
      || elements.some(element => element.closest?.(selector));
    if (blocked("[data-pin-ref], [data-stamp-label-id], .jn-label, .jn-link-hit, .jn-pin-link-hit")) return false;
    return !this.#hitCanvas(ev).noteId;
  }

  /** Empty-canvas double click opens the same anchored Blank/Document/Profile menu as + Note. */
  #openBoardMenu(ev, layers = null) {
    if (!this.#boardMenuAllowed(ev, layers)) return false;
    ev.preventDefault?.();
    const point = this.#toWorld(ev.clientX, ev.clientY);
    // Center the default Plain paper under the double click; the server still clamps and
    // applies the current free-placement rules.
    this.callbacks.onCreateNoteAt?.(point.x - 110, point.y - 60, {
      clientX: ev.clientX,
      clientY: ev.clientY
    });
    return true;
  }

  #clearPendingPinDrop() {
    if (!this.pendingPinDrop) return;
    this.pendingPinDrop.ghost?.remove();
    this.pendingPinDrop = null;
    this.pinOverride = null;
    for (const pin of this.root.querySelectorAll("[data-pin-ref]")) pin.style.visibility = "";
  }

  #cancelPinInteraction({ pending = false } = {}) {
    if (!this.pinInteraction) return;
    this.#cancelPinDragFrame();
    this.#stopEdgePan();
    const ghost = this.pinInteraction.ghost;
    this.pinInteraction = null;
    if (!pending) this.pinOverride = null;
    this.#endLinkPreview();
    if (!pending) {
      ghost?.remove();
      for (const pin of this.root.querySelectorAll("[data-pin-ref]")) pin.style.visibility = "";
    }
    this.#flushLinkDraw();
  }

  #updatePinInteraction(ev) {
    const state = this.pinInteraction;
    if (!state) return;
    // A pin drag runs while the root transform is fixed. Cache its viewport rect once so a
    // pointermove never forces a fresh layout just to convert client to world coordinates.
    state.rect ??= this.root.getBoundingClientRect();
    const point = this.#toWorld(ev.clientX, ev.clientY, state.rect);
    if (state.mode === "move-owner") {
      const drag = state.groupDrag;
      if (!drag) return;
      drag.moved = Math.max(drag.moved, Math.abs(ev.clientX - drag.sx) + Math.abs(ev.clientY - drag.sy));
      for (const pin of this.root.querySelectorAll("[data-pin-ref]")) {
        if (pin.dataset.pinRef === state.sourceRef) pin.style.visibility = "hidden";
      }
      this.#previewPinGroupDrag(drag, ev);
      return;
    }
    if (state.mode === "thread") {
      const start = this.#pinPoint(state.sourceRef);
      if (start && this.previewPath) this.#paintPreview({ ...start, nx: 0, ny: 0 }, { ...point, nx: 0, ny: 0 });
    } else {
      this.pinOverride = { ref: state.sourceRef, point: { ...point, nx: 0, ny: 0, movable: true } };
      for (const pin of this.root.querySelectorAll("[data-pin-ref]")) {
        if (pin.dataset.pinRef !== state.sourceRef) continue;
        pin.style.visibility = "hidden";
        state.pinEl = pin;
      }
      if (!state.ghost) {
        const ghost = document.createElement("button");
        ghost.type = "button";
        ghost.className = "jn-pin jn-pin-main jn-pin-style-enamel jn-board-pin-control jn-moving-pin";
        ghost.style.pointerEvents = "none";
        this.pinLayer.append(ghost);
        state.ghost = ghost;
      }
      // The ghost follows the pointer immediately. A composited transform avoids a layout pass
      // on every pointermove; connected geometry catches up in the next animation frame without
      // rebuilding the whole SVG or the floating toolbars.
      state.ghost.style.left = "0px";
      state.ghost.style.top = "0px";
      state.ghost.style.transform = `translate3d(${point.x}px, ${point.y}px, 0) translate(-50%, -50%)`;
      this.#schedulePinDragPaint();
    }
  }

  #pinOwnerNoteId(ref) {
    if (typeof ref !== "string") return "";
    if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      return split > 2 ? ref.slice(2, split) : "";
    }
    if (ref.startsWith("p:")) return this.layout.pins?.[ref.slice(2)]?.noteId ?? "";
    return "";
  }

  #finishPinConnection(ev) {
    const state = this.pinInteraction;
    if (!state || state.mode !== "thread") return;
    const target = this.#hitCanvas(ev).ref;
    if (target && target !== state.sourceRef && this.#pinPoint(target)) {
      const owner = this.#pinOwnerNoteId(target);
      if (owner && this.#isLocked(owner)) {
        this.#warnLocked();
        this.#cancelPinInteraction();
        return;
      }
      this.callbacks.onBoardPinAction?.({
        type: "connect", source: state.sourceRef, target, style: penCreateFields(this.#getPen())
      });
    }
    this.#cancelPinInteraction();
  }

  #finishPinMove(ev) {
    const state = this.pinInteraction;
    if (!state || state.mode !== "move" && state.mode !== "move-owner") return;
    if (state.mode === "move-owner") {
      const drag = state.groupDrag;
      this.#cancelPinInteraction();
      if (drag) void this.#commitPinGroupDrag(drag, ev);
      return;
    }
    const point = this.#toWorld(ev.clientX, ev.clientY, state.rect ?? null);
    const noteId = this.#hitCanvas(ev).noteId;
    if (noteId && this.#isLocked(noteId)) {
      this.#warnLocked();
      this.#cancelPinInteraction();
      return;
    }
    if (noteId) this.cardSizes.delete(noteId);
    const box = noteId ? this.#cardBox(noteId) : null;
    const local = box ? cardNormalizedPoint(box, point) : point;
    if (!local) return this.#cancelPinInteraction();
    // Pointerup can arrive at a new point without a final pointermove; keep the ghost and the
    // local override on that exact world point while the single write is in flight.
    this.pinOverride = { ref: state.sourceRef, point: { ...point, nx: 0, ny: 0, movable: true } };
    if (state.ghost) {
      state.ghost.style.left = "0px";
      state.ghost.style.top = "0px";
      state.ghost.style.transform = `translate3d(${point.x}px, ${point.y}px, 0) translate(-50%, -50%)`;
    }
    const write = this.callbacks.onBoardPinAction?.({ type: "move", ref: state.sourceRef,
      noteId, x: local.x, y: local.y });
    const pending = { ref: state.sourceRef, noteId, x: local.x, y: local.y,
      ghost: state.ghost };
    this.pendingPinDrop = pending;
    this.#cancelPinInteraction({ pending: true });
    Promise.resolve(write).then(result => {
      if (result === false && this.pendingPinDrop === pending) {
        this.#clearPendingPinDrop();
        this.#flushLinkDraw();
      }
    }).catch(() => {
      if (this.pendingPinDrop === pending) {
        this.#clearPendingPinDrop();
        this.#flushLinkDraw();
      }
    });
    setTimeout(() => {
      if (this.pendingPinDrop === pending) {
        this.#clearPendingPinDrop();
        this.#flushLinkDraw();
      }
    }, 2000);
  }

  toggleLinkTool() {
    if (this.readOnly) return this.#warnReadOnly();
    if (this.linkPlacement) return this.cancelLinkTool();
    this.#leavePinsSelectionMode();
    this.#closeContextMenu();
    this.linkPlacement = { source: null, pins: [] };
    this.root.dataset.placingLink = "true";
    this.linkPlacementHint.hidden = false;
    this.linkPlacementHint.textContent = t("JN.Link.PickStart");
    this.edgePin = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    this.edgePin.setAttribute("class", "jn-thread-pin jn-edge-preview");
    this.edgePin.style.display = "none";
    this.svg.appendChild(this.edgePin);
    this.draftPins = document.createElementNS("http://www.w3.org/2000/svg", "g");
    this.svg.appendChild(this.draftPins);
    this.pinTarget = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    this.pinTarget.setAttribute("class", "jn-pin-target");
    this.pinTarget.style.display = "none";
    this.svg.appendChild(this.pinTarget);
    this.root.focus({ preventScroll: true });
  }

  cancelLinkTool() {
    if (!this.linkPlacement) return;
    this.linkPlacement = null;
    this.linkPlacementHint.hidden = true;
    delete this.root.dataset.placingLink;
    this.edgePin.remove();
    this.edgePin = null;
    this.draftPins.remove();
    this.draftPins = null;
    this.pinTarget?.remove();
    this.pinTarget = null;
    this.#highlightSnappedPin(null, null);
    this.#endLinkPreview();
  }

  #linkCardAt(ev) {
    // An attachment pin lives in `.jn-pin-layer`, outside its card, so DOM ancestry can never
    // find the owning card. Its dataset is the authoritative note identity.
    const pin = ev.target.closest?.(".jn-pin[data-anchor-id]");
    const pinCard = pin?.dataset.noteId ? this.cardEls.get(pin.dataset.noteId) : null;
    if (pinCard && this.world.contains(pinCard)) return pinCard;
    return ev.target.closest?.(".jn-card") ?? document.elementsFromPoint?.(ev.clientX, ev.clientY)
      .map(element => element.closest(".jn-card")).find(element => element && this.world.contains(element)) ?? null;
  }

  #linkEdgeAt(card, world) {
    if (!card) return null;
    const id = card.dataset.id;
    const box = this.#cardBox(id);
    const edge = cardEdgeAt(box, world);
    if (edge.distance * this.view.k <= 16) return { id, box, point: edge.point };
    const local = cardNormalizedPoint(box, world);
    if (!local) return null;
    // A hit anywhere on the paper is a proposed minor endpoint. Near the border, preserve the
    // exact spot. In the interior, aim from the centre through the cursor: a click just right
    // of centre chooses the right edge, even on a wide note.
    const dx = local.x - 0.5, dy = local.y - 0.5;
    const scale = Math.max(Math.abs(dx), Math.abs(dy));
    const point = scale < 1e-9 ? { x: 1, y: 0.5 } : {
      x: Math.min(1, Math.max(0, 0.5 + dx * 0.5 / scale)),
      y: Math.min(1, Math.max(0, 0.5 + dy * 0.5 / scale))
    };
    return { id, box, point };
  }

  /** A rendered main/minor pin within its per-note screen-space magnet radius. */
  #linkAnchorAt(card, world, directPin = null) {
    if (!card || !this.#pinsOn()) return null;
    const id = card.dataset.id;
    const note = this.notes.find(item => item._id === id);
    if (!note) return null;
    const attachment = resolveAttachment(note);
    const box = this.#cardBox(id);
    const anchors = {};
    for (const [anchorId, anchor] of Object.entries(this.layout.cards?.[id]?.anchors ?? {})) {
      if (!validAnchorId(anchorId)) continue;
      if (!anchor || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) continue;
      // A disabled main pin is not rendered, so it must not secretly magnetize the cursor.
      if (isMainAnchor(anchor) && !attachment.mainPinEnabled) continue;
      anchors[anchorId] = minorOnEdge(anchor, box);
    }
    if (!Object.keys(anchors).length) return null;
    // A click on a rendered pin is an exact anchor choice. Proximity math is only for clicks
    // beside a pin; it must never create a minor anchor through the visible main pin. Pins are
    // outside the card element, so match the pin's owning note id rather than DOM ancestry.
    const directId = directPin?.dataset?.anchorId
      && (directPin.dataset.noteId === card.dataset.id || directPin.closest?.(".jn-card") === card)
      ? directPin.dataset.anchorId : null;
    if (directId && anchors[directId]) {
      return { id, box, anchorId: directId, anchor: anchors[directId],
        point: { x: anchors[directId].x, y: anchors[directId].y } };
    }
    const main = anchors[MAIN_ANCHOR_ID];
    // A link endpoint entering the pin's visible hit target always snaps, even when the note's
    // configured magnet radius is smaller. The target is measured in screen pixels and converted
    // through zoom inside nearestAnchor. At high zoom the visible pin is larger than the 20px
    // minimum target, so the magnet grows with its head instead of leaving a dead rim.
    const pinHitRadius = Math.max(PIN_SCREEN_HIT_RADIUS, PIN_WORLD_SIZE * this.view.k / 2);
    const mainHit = main && nearestAnchor(box, { [MAIN_ANCHOR_ID]: main }, world, {
      zoom: this.view.k,
      mainRadius: Math.max(attachment.mainSnapRadius, pinHitRadius)
    });
    const hit = mainHit ?? nearestAnchor(box, anchors, world, {
      zoom: this.view.k,
      mainRadius: Math.max(attachment.mainSnapRadius, pinHitRadius),
      minorRadius: Math.max(attachment.minorSnapRadius, pinHitRadius)
    });
    if (!hit) return null;
    return {
      id, box, anchorId: hit.id, anchor: hit.anchor,
      point: { x: hit.anchor.x, y: hit.anchor.y }
    };
  }

  /**
   * A previously placed minor sitting at the projected edge point. Link clicks in the card
   * interior are projected to the boundary first, so proximity must be measured against that
   * projected point. Reusing the id here is what stops repeated clicks on one body spot from
   * stacking a fresh pin every time.
   */
  #reusableEdgeAnchor(edge) {
    if (!edge || !this.#pinsOn()) return null;
    const note = this.notes.find(item => item._id === edge.id);
    const attachment = note ? resolveAttachment(note) : null;
    const tolerance = Math.max(
      attachment?.minorSnapRadius ?? 0,
      PIN_SCREEN_HIT_RADIUS / Math.max(this.view.k, 1e-6),
      PIN_WORLD_SIZE / 2
    );
    const hit = nearestMinorAnchor(edge.box, this.layout.cards?.[edge.id]?.anchors ?? {},
      edge.point, tolerance);
    if (!hit) return null;
    return {
      id: edge.id, box: edge.box, anchorId: hit.id, anchor: hit.anchor,
      point: { x: hit.anchor.x, y: hit.anchor.y }
    };
  }

  #pickLinkPoint(ev) {
    const world = this.#toWorld(ev.clientX, ev.clientY);
    const card = this.#linkCardAt(ev);
    const anchorHit = this.#linkAnchorAt(card, world, ev.target.closest?.(".jn-pin"));
    const edge = anchorHit ? null : this.#linkEdgeAt(card, world);
    const reusable = edge ? this.#reusableEdgeAnchor(edge) : null;
    const target = anchorHit ?? reusable ?? (edge && this.#pinsOn()
      ? { ...edge, anchor: { kind: "minor", ...edge.point } } : edge);
    const { source, pins } = this.linkPlacement;
    if (target?.id && this.#isLocked(target.id)) {
      this.#warnLocked();
      this.cancelLinkTool();
      return;
    }
    if (!target) {
      if (card) return; // The card interior is not a board waypoint or a minor attachment.
      if (!source || pins.length >= MAX_THREAD_PINS || !validThreadPin(world)) return;
      pins.push(world);
      const marker = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      marker.setAttribute("class", "jn-thread-pin jn-board-pin");
      marker.setAttribute("cx", world.x);
      marker.setAttribute("cy", world.y);
      this.draftPins.appendChild(marker);
      this.#updateFreeLinkPreview(world);
      return;
    }
    const { id, point } = target;
    if (source && source.id !== id) {
      const anchors = { sourcePoint: source.point, targetPoint: point, pins: [...pins] };
      anchors.sourceAnchorId = source.anchorId ?? "";
      anchors.targetAnchorId = target.anchorId ?? "";
      if (!source.anchorId && source.anchor) anchors.sourceAnchor = source.anchor;
      if (!target.anchorId && target.anchor) anchors.targetAnchor = target.anchor;
      this.cancelLinkTool();
      this.callbacks.onCreateLink?.(source.id, id, anchors);
      return;
    }
    this.linkPlacement.source = target;
    this.linkPlacementHint.textContent = t("JN.Link.PickEnd");
    this.#endLinkPreview();
    this.#startLinkPreview();
    this.previewPin = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    this.previewPin.setAttribute("class", "jn-thread-pin");
    this.svg.appendChild(this.previewPin);
    this.#updateFreeLinkPreview(this.#sourceAttachment() ?? { ...world, nx: 0, ny: 0 });
  }

  #sourceAttachment() {
    const source = this.linkPlacement?.source;
    if (!source) return null;
    const box = this.#cardBox(source.id);
    if (source.anchorId) return this.#anchorAttachment(source.id, box, source.anchorId);
    if (source.anchor) return this.#anchorWorldAttachment(box, source.anchor);
    return threadAttachment(box, source.point);
  }

  #updateFreeLinkPreview(cursor) {
    const start = this.#sourceAttachment();
    if (!start || !this.previewPin || !this.previewPath) return;
    this.previewPin.setAttribute("cx", start.x - start.nx * THREAD_PIN_RADIUS);
    this.previewPin.setAttribute("cy", start.y - start.ny * THREAD_PIN_RADIUS);
    this.#paintPreview(start, cursor, this.linkPlacement.pins);
  }

  #pinElement(noteId, anchorId) {
    for (const pin of this.pinLayer.querySelectorAll(`[data-note-id="${noteId}"][data-anchor-id]`)) {
      if (pin.dataset.anchorId === anchorId) return pin;
    }
    return null;
  }

  /**
   * With pins enabled the DOM pin is the only visible endpoint marker. This also hides legacy
   * SVG endpoint dots (the old "small pin" leftovers) and resolves duplicate anchor ids to the
   * one rendered pin at that physical point.
   */
  #visibleEndpointPin(noteId, anchorId) {
    if (!this.#pinsOn()) return false;
    if (anchorId) {
      const canonicalId = this.pinAliases.get(`${noteId}\u0000${anchorId}`) ?? anchorId;
      if (this.#pinElement(noteId, canonicalId)) return true;
      if (isMainAnchor(this.#cardAnchor(noteId, anchorId))
          && this.#pinElement(noteId, MAIN_ANCHOR_ID)) return true;
    }
    return true;
  }

  #highlightSnappedPin(cardId, anchorId) {
    if (this.snappedPinEl && (this.snappedPinEl.dataset.noteId !== cardId
        || this.snappedPinEl.dataset.anchorId !== anchorId)) {
      this.snappedPinEl.classList.remove("jn-pin-snap");
      this.snappedPinEl = null;
    }
    if (!cardId || !anchorId) return;
    const pin = this.#pinElement(cardId, anchorId);
    if (!pin || pin === this.snappedPinEl) return;
    this.snappedPinEl?.classList.remove("jn-pin-snap");
    pin.classList.add("jn-pin-snap");
    this.snappedPinEl = pin;
  }

  /** Live link-tool magnet preview: an existing pin or the proposed new minor point. */
  #updateLinkTargetPreview(ev, world) {
    if (!this.linkPlacement || !this.pinTarget) return;
    const card = this.#linkCardAt(ev);
    const anchorHit = this.#linkAnchorAt(card, world, ev.target.closest?.(".jn-pin"));
    const edge = anchorHit ? null : this.#linkEdgeAt(card, world);
    const reusable = edge ? this.#reusableEdgeAnchor(edge) : null;
    if (!anchorHit && !edge) {
      this.pinTarget.style.display = "none";
      this.#highlightSnappedPin(null, null);
      return;
    }
    const hit = anchorHit ?? reusable ?? edge;
    const worldPoint = anchorHit
      ? anchorWorld(anchorHit.box, anchorHit.anchor)
      : reusable ? anchorWorld(reusable.box, reusable.anchor) : cardPointAnchor(hit.box, hit.point);
    if (!worldPoint) {
      this.pinTarget.style.display = "none";
      this.#highlightSnappedPin(null, null);
      return;
    }
    const main = !!anchorHit && isMainAnchor(anchorHit.anchor);
    const minor = !main && !!(anchorHit || reusable);
    this.pinTarget.style.display = "";
    this.pinTarget.classList.toggle("jn-pin-target-main", main);
    this.pinTarget.classList.toggle("jn-pin-target-minor", minor);
    this.pinTarget.classList.toggle("jn-pin-target-new", !anchorHit && !reusable);
    this.pinTarget.setAttribute("cx", worldPoint.x);
    this.pinTarget.setAttribute("cy", worldPoint.y);
    this.pinTarget.setAttribute("r", String((main ? 12 : minor ? 7 : 6) / this.view.k));
    if (hit.anchorId) this.pinTarget.dataset.anchorId = hit.anchorId;
    else delete this.pinTarget.dataset.anchorId;
    this.#highlightSnappedPin(hit.id ?? null, hit.anchorId ?? null);
  }

  #stampColor(color) {
    return Object.values(STAMP_COLORS).includes(color) ? color : STAMP_COLORS.red;
  }

  // --- Canonical note stamp ----------------------------------------------------------------
  // The host resolves one StampSettings value per note. A projected legacy label arrives with
  // `legacyLabelId`, so its existing image/corner stays authoritative until the host removes
  // the label. The canonical slot is fixed bottom-right, decoration-only and pointer-inert.

  #stampRenderer() {
    const render = this.appearance?.renderers?.renderStamp;
    return typeof render === "function" ? render : null;
  }

  #resolveStampAppearance(noteId) {
    const resolve = this.callbacks?.resolveStampAppearance;
    if (typeof resolve !== "function" || !this.appearance) return null;
    try {
      const value = resolve(noteId);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  #canonicalStampPickerAvailable() {
    return !!this.appearance
      && typeof this.callbacks?.resolveStampAppearance === "function"
      && typeof this.callbacks?.onUpdateStampAppearance === "function";
  }

  #builtinStampDefinitionId(definitionId) {
    const prefix = "journalinator:stamp-";
    if (typeof definitionId !== "string" || !definitionId.startsWith(prefix)) return null;
    const stamp = definitionId.slice(prefix.length);
    return STAMP_IDS.includes(stamp) ? stamp : null;
  }

  #stampDefinitionAvailable(definitionId) {
    if (!definitionId || this.#builtinStampDefinitionId(definitionId)) return true;
    const definitions = this.appearance?.definitions;
    if (!definitions) return true;
    try {
      if (typeof definitions.get === "function") return !!definitions.get("stamp", definitionId);
      if (typeof definitions.list === "function") {
        return (definitions.list({ kind: "stamp" }) ?? []).some(definition => definition?.id === definitionId);
      }
    } catch {
      // A broken registry must not hide a paintable stamp; the renderer's asset result decides.
    }
    return true;
  }

  #stampDefinitionUnavailable(resolved) {
    if (!resolved) return false;
    if (resolved.missing === true) return true;
    return !this.#stampDefinitionAvailable(resolved.definitionId);
  }

  #stampInkHex(value) {
    const candidate = typeof value === "string"
      ? value
      : value?.type === "literal" ? value.value : null;
    return normalizeHex(candidate) ?? STAMP_COLORS.red;
  }

  #stampSize(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 108;
    return Math.max(8, Math.min(512, Math.round(number)));
  }

  #legacyStampLabel(legacyLabelId) {
    return legacyLabelId ? this.layout.labels?.[legacyLabelId] ?? null : null;
  }

  /** Keep a legacy label's artwork when the first canonical write converts it to settings. */
  #stampDefault() {
    try {
      const value = this.callbacks?.resolveStampDefault?.();
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  #currentStampDefinitionId(resolved, legacyLabelId) {
    if (typeof resolved?.definitionId === "string" && resolved.definitionId) {
      return resolved.definitionId;
    }
    const stamp = this.#legacyStampLabel(legacyLabelId)?.stamp;
    if (STAMP_IDS.includes(stamp)) return `journalinator:stamp-${stamp}`;
    return this.#stampDefault()?.definitionId ?? null;
  }

  #currentStampInk(resolved, legacyLabelId) {
    if (resolved?.ink) return this.#stampInkHex(resolved.ink);
    const legacy = this.#legacyStampLabel(legacyLabelId)?.color;
    return this.#stampInkHex(legacy ?? this.#stampDefault()?.ink);
  }

  #currentStampSize(resolved) {
    return this.#stampSize(resolved?.size ?? this.#stampDefault()?.size);
  }

  #selectedStampId(resolved, legacyLabelId) {
    return this.#builtinStampDefinitionId(resolved?.definitionId)
      ?? this.#legacyStampLabel(legacyLabelId)?.stamp
      ?? null;
  }

  /** Complete StampSettings snapshot; every write preserves the fields it does not touch. */
  #stampFields(resolved, patch = {}, legacyLabelId = null) {
    const currentDefinitionId = this.#currentStampDefinitionId(resolved, legacyLabelId);
    const has = key => Object.hasOwn(patch ?? {}, key);
    return {
      enabled: has("enabled") ? patch.enabled === true : resolved?.enabled === true || !!legacyLabelId,
      definitionId: has("definitionId") ? patch.definitionId : currentDefinitionId,
      ink: { type: "literal", value: has("ink")
        ? this.#stampInkHex(patch.ink) : this.#currentStampInk(resolved, legacyLabelId) },
      size: has("size") ? this.#stampSize(patch.size) : this.#currentStampSize(resolved)
    };
  }

  #updateCanonicalStamp(noteId, patch = {}, legacyLabelId = null) {
    const update = this.callbacks?.onUpdateStampAppearance;
    if (typeof update !== "function") return null;
    const fields = this.#stampFields(this.#resolveStampAppearance(noteId), patch, legacyLabelId);
    const context = legacyLabelId ? { legacyLabelId } : {};
    try {
      const result = update(noteId, fields, context);
      if (result && typeof result.catch === "function") result.catch(() => {});
      return result;
    } catch {
      return null;
    }
  }

  #canonicalStampSlot(el) {
    if (!el) return null;
    let svg = el.querySelector(".jn-card-canonical-stamp");
    if (!svg) {
      svg = this.root.ownerDocument.createElementNS(SVG_NS, "svg");
      svg.setAttribute("class", "jn-card-canonical-stamp");
      svg.setAttribute("aria-hidden", "true");
      el.append(svg);
    }
    // Absolute and pointer-inert: the slot never participates in paper measurement, hit
    // testing, selection or resize handles.
    svg.setAttribute("overflow", "visible");
    svg.style.position = "absolute";
    svg.style.left = "0";
    svg.style.top = "0";
    svg.style.width = "100%";
    svg.style.height = "100%";
    svg.style.overflow = "visible";
    svg.style.pointerEvents = "none";
    svg.style.zIndex = "4";
    return svg;
  }

  #paintCanonicalStamp(note, el, { legacyStamp = false } = {}) {
    const svg = this.#canonicalStampSlot(el);
    if (!svg) return;
    svg.replaceChildren();
    svg.removeAttribute("viewBox");
    delete svg.dataset.stampMissing;
    const resolved = this.#resolveStampAppearance(note?._id);
    const definitionId = typeof resolved?.definitionId === "string" ? resolved.definitionId : "";
    if (definitionId) svg.dataset.stampDefinition = definitionId;
    else delete svg.dataset.stampDefinition;
    if (!resolved) return;
    // A projected legacy label keeps its current image and stored visual corner.
    if (legacyStamp || resolved.legacyLabelId) return;
    if (resolved.enabled !== true) return;
    if (this.#stampDefinitionUnavailable(resolved)) {
      svg.dataset.stampMissing = "true";
      return;
    }
    if (!resolved.asset?.src || resolved.asset.status === "failed") {
      svg.dataset.stampMissing = "true";
      return;
    }
    const render = this.#stampRenderer();
    if (typeof render !== "function") return;
    const box = this.#cardBox(note._id);
    if (!(box.w > 0) || !(box.h > 0)) return;
    // The viewBox is the card box, so the renderer's outward offsets stay visible instead of
    // being clipped to the paper. Canonical stamps always use the fixed bottom-right slot.
    svg.setAttribute("viewBox", `0 0 ${box.w} ${box.h}`);
    let result = null;
    try {
      result = render({
        appearance: resolved,
        slot: { width: box.w, height: box.h, corner: "bottom-right" },
        document: this.root.ownerDocument
      });
    } catch {
      result = null;
    }
    if (!result?.fragment) {
      svg.dataset.stampMissing = "true";
      return;
    }
    svg.append(result.fragment);
  }

  #stampSwatchDefinitions() {
    try {
      return (this.appearance?.definitions?.list?.({ kind: "swatch" }) ?? [])
        .map(definition => ({
          definition,
          color: normalizeHex(definition?.defaults?.color)
        }))
        .filter(entry => entry.color);
    } catch {
      return [];
    }
  }

  #canonicalStampPickerMarkup(resolved, legacyLabelId) {
    const escape = value => globalThis.foundry?.utils?.escapeHTML?.(String(value ?? ""))
      ?? String(value ?? "");
    const selected = this.#selectedStampId(resolved, legacyLabelId);
    const ink = this.#currentStampInk(resolved, legacyLabelId);
    const size = this.#currentStampSize(resolved);
    const unavailable = this.#stampDefinitionUnavailable(resolved);
    const stampId = resolved?.definitionId ?? "";
    const warning = unavailable ? `
      <div class="jn-stamp-unavailable" role="alert" data-stamp-unavailable="${escape(stampId)}">
        <span>${escape(t("JN.Stamp.MissingDefinition", { id: stampId }))}</span>
        <code>${escape(stampId)}</code>
      </div>` : "";
    const artworkStyle = stamp => `--jn-stamp-url:url(&quot;${escape(stampUrl(stamp))}&quot;);`
      + ` --jn-stamp-ink:${escape(ink)}`;
    const artwork = STAMP_IDS.map(stamp => {
      const definitionId = `journalinator:stamp-${stamp}`;
      return `<button type="button" data-stamp-definition="${definitionId}"
        title="${escape(t(`JN.Stamp.${stamp}`))}" aria-label="${escape(t(`JN.Stamp.${stamp}`))}"
        aria-pressed="${stamp === selected}"><span class="jn-stamp-art" aria-hidden="true"
        style="${artworkStyle(stamp)}"></span></button>`;
    }).join("");
    const swatches = this.#stampSwatchDefinitions().map(({ definition, color }) => {
      const label = definition.labelKey ? t(definition.labelKey) : definition.label ?? definition.id;
      return `<button type="button" data-stamp-swatch="${escape(definition.id)}"
        class="jn-stamp-swatch" title="${escape(label)}" aria-label="${escape(label)}"
        aria-pressed="${color === ink}" style="--jn-swatch:${escape(color)}">
        <span class="jn-stamp-swatch-check" aria-hidden="true">✓</span></button>`;
    }).join("");
    return `
      <div class="jn-canonical-stamp-picker" data-stamp-picker="canonical">
        ${warning}
        <div class="jn-stamp-picker" role="group" aria-label="${escape(t("JN.Stamp.Add"))}">
          ${artwork}
        </div>
        <div class="jn-stamp-colors" role="group" aria-label="${escape(t("JN.Appearance.Swatches"))}">
          ${swatches}
        </div>
        <label class="jn-stamp-size-field">
          <span>${escape(t("JN.Selection.Size"))}</span>
          <input type="range" data-stamp-size min="8" max="512" step="1" value="${size}"
            aria-label="${escape(t("JN.Selection.Size"))}">
          <output data-stamp-size-value>${size}</output>
        </label>
        <div class="jn-stamp-picker-actions">
          <button type="button" data-action="remove-stamp">${escape(t("JN.Stamp.Remove"))}</button>
        </div>
      </div>`;
  }

  openStampPicker(noteId, trigger) {
    if (!noteId || !trigger) return;
    const rect = trigger.getBoundingClientRect();
    this.#openContextMenu(rect.left, rect.bottom, { noteId, editStamp: true });
  }

  #openContextMenu(clientX, clientY, { noteId, labelId, editStamp = false } = {}) {
    if (this.readOnly) return this.#warnReadOnly();
    const point = this.#toWorld(clientX, clientY);
    if (editStamp) labelId ??= this.cardEls.get(noteId)?.querySelector(".jn-card-stamps .jn-stamp")?.dataset.stampLabelId;
    const label = this.layout.labels?.[labelId];
    let corner = isStampCorner(label?.corner) ? label.corner : DEFAULT_STAMP_CORNER;
    let color = this.#stampColor(label?.color);
    const stampColors = () => `<div class="jn-stamp-colors" role="group" aria-label="${t("JN.Stamp.Colors")}">
      ${Object.entries(STAMP_COLORS).map(([name, value]) => `<button type="button" data-stamp-color="${value}"
        aria-pressed="${value === color}" title="${t(`JN.Stamp.Color.${name}`)}" aria-label="${t(`JN.Stamp.Color.${name}`)}"
        style="--jn-swatch:${value}"></button>`).join("")}</div>`;
    const canonicalPicker = !!editStamp && !!noteId && this.#canonicalStampPickerAvailable();
    let canonicalResolved = null;
    let legacyStampLabelId = null;
    let canonicalInk = null;
    let canonicalSize = null;
    if (canonicalPicker) {
      canonicalResolved = this.#resolveStampAppearance(noteId);
      legacyStampLabelId = typeof canonicalResolved?.legacyLabelId === "string"
        ? canonicalResolved.legacyLabelId : null;
      // A still-present attached stamp label remains the visual source until the host removes
      // it; the picker may write through it so the first canonical edit keeps the artwork.
      if (!legacyStampLabelId && labelId && label?.noteId === noteId && stampUrl(label?.stamp)) {
        legacyStampLabelId = labelId;
      }
      canonicalInk = this.#currentStampInk(canonicalResolved, legacyStampLabelId);
      canonicalSize = this.#currentStampSize(canonicalResolved);
      this.contextMenu.innerHTML = this.#canonicalStampPickerMarkup(canonicalResolved, legacyStampLabelId);
    } else if (editStamp && noteId) {
      this.contextMenu.innerHTML = `
        ${stampColors()}
        <div class="jn-stamp-corners" role="group" aria-label="${t("JN.Stamp.CornerPicker")}">
          <span>${t("JN.Stamp.CornerPicker")}</span>
          ${STAMP_CORNERS.map((value, index) => `<button type="button" data-stamp-corner="${value}"
            aria-pressed="${value === corner}" title="${t(`JN.Stamp.Corner.${value}`)}"
            aria-label="${t(`JN.Stamp.Corner.${value}`)}">${["↖", "↗", "↙", "↘"][index]}</button>`).join("")}
        </div>
        <div class="jn-stamp-picker" role="group" aria-label="${t("JN.Stamp.Add")}">
          ${STAMP_IDS.map(stamp => `<button type="button" data-stamp="${stamp}" title="${t(`JN.Stamp.${stamp}`)}"
            aria-pressed="${stamp === label?.stamp}"><img src="${stampUrl(stamp)}" alt="${t(`JN.Stamp.${stamp}`)}" draggable="false"></button>`).join("")}
        </div>
        ${labelId ? `<button type="button" data-action="remove-label">${t("JN.Stamp.Remove")}</button>` : ""}`;
    } else if (labelId) {
      const isStamp = !!stampUrl(label?.stamp);
      this.contextMenu.innerHTML = `
        ${isStamp ? stampColors() : `<button type="button" data-action="edit-label">${t("JN.Prompt.EditLabel")}</button>`}
        <button type="button" data-action="remove-label">${t(isStamp ? "JN.Stamp.Remove" : "JN.Common.Delete")}</button>`;
    } else if (noteId) {
      this.contextMenu.innerHTML = `
        <button type="button" data-action="card-stamp">${t("JN.Stamp.Add")}</button>
        `;
    } else this.contextMenu.innerHTML = `
      <button type="button" data-action="note">${t("JN.Context.NewNote")}</button>
      <button type="button" data-action="label">${t("JN.Context.NewLabel")}</button>
    `;
    const rootRect = this.root.getBoundingClientRect();
    this.contextMenu.style.left = `${clientX - rootRect.left}px`;
    this.contextMenu.style.top = `${clientY - rootRect.top}px`;
    this.contextMenu.style.display = "flex";
    const menuRect = this.contextMenu.getBoundingClientRect();
    const left = Math.min(clientX - rootRect.left, rootRect.width - menuRect.width - 6);
    const top = Math.min(clientY - rootRect.top, rootRect.height - menuRect.height - 6);
    this.contextMenu.style.left = `${Math.max(6, left)}px`;
    this.contextMenu.style.top = `${Math.max(6, top)}px`;

    this.contextMenu.querySelectorAll("button").forEach(button => {
      button.addEventListener("click", ev => {
        ev.stopPropagation();
        const action = button.dataset.action;
        if (action === "delete-private") {
          this.#closeContextMenu();
          this.callbacks.onDeleteNote?.(noteId);
          return;
        }
        if (button.dataset.stampColor) {
          color = button.dataset.stampColor;
          if (labelId) this.callbacks.onStampColor?.(labelId, color);
          this.contextMenu.querySelectorAll("[data-stamp-color]").forEach(choice => {
            choice.setAttribute("aria-pressed", String(choice === button));
          });
          return;
        }
        if (button.dataset.stampDefinition) {
          this.#updateCanonicalStamp(noteId, {
            enabled: true,
            definitionId: button.dataset.stampDefinition,
            ...(canonicalInk ? { ink: canonicalInk } : {}),
            ...(canonicalSize ? { size: canonicalSize } : {})
          }, legacyStampLabelId);
          this.#closeContextMenu();
          return;
        }
        if (button.dataset.stampSwatch) {
          const swatch = this.#stampSwatchDefinitions()
            .find(entry => entry.definition.id === button.dataset.stampSwatch);
          if (swatch) {
            canonicalInk = swatch.color;
            this.#updateCanonicalStamp(noteId, { ink: swatch.color }, legacyStampLabelId);
            this.contextMenu.querySelectorAll("[data-stamp-swatch]").forEach(choice => {
              choice.setAttribute("aria-pressed", String(choice === button));
            });
            // Every artwork preview uses the current ink; retint them together.
            this.contextMenu.querySelectorAll(".jn-stamp-art").forEach(art => {
              art.style.setProperty("--jn-stamp-ink", swatch.color);
            });
          }
          return;
        }
        if (action === "remove-stamp") {
          this.#updateCanonicalStamp(noteId, {
            enabled: false,
            definitionId: null,
            ...(canonicalInk ? { ink: canonicalInk } : {}),
            ...(canonicalSize ? { size: canonicalSize } : {})
          }, legacyStampLabelId);
          this.#closeContextMenu();
          return;
        }
        if (action === "card-stamp") {
          this.#openContextMenu(clientX, clientY, { noteId, editStamp: true });
          return;
        }
        if (button.dataset.stampCorner) {
          corner = button.dataset.stampCorner;
          if (labelId) this.callbacks.onStampCorner?.(labelId, corner);
          this.contextMenu.querySelectorAll("[data-stamp-corner]").forEach(choice => {
            choice.setAttribute("aria-pressed", String(choice === button));
          });
          return;
        }
        if (button.dataset.stamp) this.callbacks.onAttachStamp?.(noteId, button.dataset.stamp, color, corner);
        else if (action === "remove-label") this.callbacks.onRemoveLabel?.(labelId);
        else if (action === "edit-label") this.callbacks.onEditLabel(labelId);
        else if (action === "note") {
          this.callbacks.onCreateNoteAt?.(point.x, point.y, {});
        } else if (action === "label") this.callbacks.onAddLabelAt(point.x, point.y);
        this.#closeContextMenu();
      });
    });

    const sizeInput = this.contextMenu.querySelector("[data-stamp-size]");
    const sizeOutput = this.contextMenu.querySelector("[data-stamp-size-value]");
    if (canonicalPicker && sizeInput) {
      sizeInput.addEventListener("input", () => {
        const size = this.#stampSize(sizeInput.value);
        canonicalSize = size;
        if (sizeOutput) sizeOutput.textContent = String(size);
      });
      sizeInput.addEventListener("change", () => {
        const size = this.#stampSize(sizeInput.value);
        canonicalSize = size;
        sizeInput.value = String(size);
        if (sizeOutput) sizeOutput.textContent = String(size);
        this.#updateCanonicalStamp(noteId, { size }, legacyStampLabelId);
      });
    }
  }

  #bindPointerEvents() {
    let drag = null;
    let lastLabelClick = null;
    let lastCardClick = null;
    let lastBoardClick = null;
    const capturePointer = ev => {
      try { this.root.setPointerCapture(ev.pointerId); } catch { /* synthetic pointer */ }
    };

    // Hover/editing fade is pure class toggling on the existing mask shapes. No path or DOM
    // rebuild happens here, so a busy board stays responsive.
    this.root.addEventListener("pointerover", ev => {
      const card = ev.target.closest?.(".jn-card");
      if (!card || !this.world.contains(card)) return;
      const id = card.dataset.id;
      if (id === this.hoverNoteId) return;
      this.hoverNoteId = id;
      this.#syncMaskState();
    });
    this.root.addEventListener("pointerout", ev => {
      const card = ev.target.closest?.(".jn-card");
      if (!card) return;
      if (ev.relatedTarget && card.contains(ev.relatedTarget)) return;
      if (this.hoverNoteId !== card.dataset.id) return;
      this.hoverNoteId = null;
      this.#syncMaskState();
    });
    this.root.addEventListener("focusin", ev => {
      if (!ev.target.matches?.("input, textarea")) return;
      const card = ev.target.closest?.(".jn-card");
      if (!card) return;
      this.focusedNoteId = card.dataset.id;
      this.#syncMaskState();
    });
    this.root.addEventListener("focusout", ev => {
      if (!ev.target.matches?.("input, textarea")) return;
      const card = ev.target.closest?.(".jn-card");
      if (!card) return;
      if (ev.relatedTarget && card.contains(ev.relatedTarget)) return;
      if (this.focusedNoteId === card.dataset.id) this.focusedNoteId = null;
      this.#syncMaskState();
    });

    this.root.addEventListener("click", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      if (ev.button !== 0 || ev.target.closest(`.jn-context-menu, .jn-floating-toolbar, .jn-floating-popover, .jn-note-controls, .jn-note-popover, .jn-selection-bar, .jn-route-chooser, ${PATCH_NOTES_SELECTOR}, input, textarea`)) return;
      if (!this.linkPlacement) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.#pickLinkPoint(ev);
    }, { capture: true });

    this.root.addEventListener("click", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      const box = ev.target.closest(".jn-note-body input.jn-task-checkbox");
      if (!box) return;
      ev.preventDefault();
      ev.stopPropagation();
      const noteId = box.closest(".jn-card")?.dataset.id;
      if (!noteId) return;
      if (this.readOnly) return this.#warnReadOnly();
      if (this.#isLocked(noteId)) return this.#warnLocked();
      const content = box.closest(".jn-note-body");
      const index = [...content.querySelectorAll('input[type="checkbox"]')].indexOf(box);
      if (index >= 0) this.callbacks.onToggleTask?.(noteId, index);
    });

    this.root.addEventListener("keydown", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      if (ev.target.closest(PATCH_NOTES_SELECTOR)) return;
      if ((ev.key === "Delete" || ev.key === "Backspace") && !ev.isComposing && !ev.ctrlKey && !ev.metaKey
          && !ev.altKey && !ev.shiftKey
          && !ev.target.closest("input, textarea, select, [contenteditable]")) {
        // A selected or hovered pin owns this key even when the pin is permanent (main), so the
        // event never falls through to link deletion. #deleteTargetPin itself refuses main pins.
        if (this.deletePinForShortcut(ev)) {
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }
      }
      if ((ev.key === "Delete" || ev.key === "Backspace") && this.selectedLinkId
          && !this.readOnly && !ev.isComposing && !ev.ctrlKey && !ev.metaKey
          && !ev.altKey && !ev.shiftKey && !ev.target.closest("input, textarea, select, [contenteditable]")) {
        ev.preventDefault();
        ev.stopPropagation();
        if (!ev.repeat) {
          const link = this.linksById.get(this.selectedLinkId);
          if (link) this.#requestDeleteLink(link);
          this.#closeLinkToolbar();
        }
        return;
      }
      if (ev.key === "Escape" && this.routeChooser) {
        ev.preventDefault();
        ev.stopPropagation();
        this.#closeRouteChooser({ restoreFocus: true });
        return;
      }
      if (ev.key === "Escape" && this.selectedLinkId) {
        ev.preventDefault();
        ev.stopPropagation();
        this.#closeLinkToolbar({ restoreFocus: true });
        return;
      }
      if (ev.key === "Escape" && this.linkPlacement) {
        ev.preventDefault();
        ev.stopPropagation();
        this.cancelLinkTool();
        this.root.focus({ preventScroll: true });
        return;
      }
      if (ev.key === "Escape" && this.pinInteraction) {
        ev.preventDefault();
        ev.stopPropagation();
        this.#cancelPinInteraction();
        this.#setSelectedPin(null);
        return;
      }
      if (ev.key === "Escape" && (this.selectedPinRef || this.selectedPinRefs.size)) {
        ev.preventDefault();
        ev.stopPropagation();
        this.#clearPinSelection();
        return;
      }
      if (ev.key === "Enter" && this.selectedNoteId
          && !ev.target.closest("input, textarea, select, [contenteditable]")) {
        ev.preventDefault();
        ev.stopPropagation();
        this.#requestEdit(this.selectedNoteId, null);
        return;
      }
    });

    this.root.addEventListener("wheel", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      if (ev.target.closest(PATCH_NOTES_SELECTOR)) return;
      if (ev.target.closest(".jn-route-chooser")) return;
      if (ev.target.closest(".jn-floating-toolbar, .jn-floating-popover")) return;
      if (ev.target.closest(".jn-card input, .jn-card textarea") && !ev.ctrlKey) return;
      // Style shortcuts: while drawing a thread the wheel sets the pen's thickness (Alt: hang);
      // over the selected thread it does the same to that thread. Everywhere else it zooms.
      const wheelTarget = this.#wheelStyleTarget(ev);
      if (wheelTarget) {
        ev.preventDefault();
        this.#wheelStyle(ev, wheelTarget);
        return;
      }
      ev.preventDefault();
      this.#closeContextMenu();
      this.#zoomAt(ev.clientX, ev.clientY, this.view.k * Math.exp(-ev.deltaY * 0.0015));
    }, { passive: false });

    this.root.addEventListener("pointerdown", ev => {
      // The in-place editor, dialogs and floating toolbars live inside this root. Returning
      // before any gesture/capture keeps their real clicks, double-clicks, text selection and
      // caret placement intact instead of retargeting them to `.jn-canvas`.
      if (isProtectedUiTarget(ev.target)) return;
      // Camera control owns the secondary button before card, pin, text and
      // toolbar hit testing. The browser menu is suppressed on this surface.
      if (ev.button === 2) {
        ev.preventDefault();
        this.#closeContextMenu();
        lastBoardClick = null;
        // R1: while the pin tool is armed, the same click only cancels it. It must not pan,
        // create a pin/link, move a pin or open any menu. The next ordinary right-click is
        // unchanged because the tool is now off.
        if (this.#cancelPinToolFromSecondary(ev)) {
          drag = null;
          return;
        }
        this.#cancelPinInteraction();
        try { this.root.setPointerCapture(ev.pointerId); } catch { /* synthetic pointer */ }
        drag = { type: "pan", sx: ev.clientX, sy: ev.clientY,
          vx: this.view.x, vy: this.view.y, moved: 0 };
        return;
      }
      if (ev.button === 0 && !ev.target.closest(".jn-floating-toolbar, .jn-floating-popover, .jn-route-chooser")) {
        if (!ev.target.closest("[data-pin-ref]")) {
          this.#setSelectedPin(null);
          // A press elsewhere ends hover ownership even when no pointermove follows it.
          this.hoverPinRef = null;
        }
        const hit = this.#hitCanvas(ev);
        // The pressed pin is the current target immediately, without waiting for pointermove.
        // This also holds while a click-armed thread is waiting for its second endpoint, so a
        // click that completes a connection still leaves that clicked pin selected.
        if (hit.directPin) {
          this.hoverPinRef = hit.ref;
          if (!this.readOnly && this.selectionMode !== "pins") this.#setSelectedPin(hit.ref);
        }
        if (this.pinInteraction) {
          ev.preventDefault();
          ev.stopPropagation();
          this.#markPinGesture();
          lastBoardClick = null;
          const state = this.pinInteraction;
          const same = hit.directPin && hit.ref === state.sourceRef;
          if (state.mode === "thread" && same && state.movable
              && Date.now() - state.firstAt <= 450) {
            state.mode = "move";
            this.#endLinkPreview();
            // An attached pin moves its owning note; it never converts into a free board pin.
            // Main pins are moved through a Pins-only selection drag so the click-armed link
            // gesture in All mode keeps using them as a connection endpoint.
            if (this.#pinOwnerNoteId(state.sourceRef)) {
              const selected = this.#pinSelectionRefs();
              const refs = selected.includes(state.sourceRef) ? selected : [state.sourceRef];
              state.groupDrag = {
                ref: state.sourceRef,
                sx: ev.clientX,
                sy: ev.clientY,
                moved: 0,
                ...this.#pinGroupOrigins(refs)
              };
              state.mode = "move-owner";
            }
          }
          state.press = { sx: ev.clientX, sy: ev.clientY, moved: 0,
            finish: state.mode === "thread" || state.mode === "move" && !same
              || state.mode === "move-owner" && !same };
          // Capture is taken on the first real movement, not on a plain press.
          return;
        }
        if (hit.directPin && this.selectionMode === "pins") {
          // Pins only: a press selects/drags pins and never starts a link thread. A click that
          // both selects and starts a connection is therefore impossible in this mode.
          ev.preventDefault();
          ev.stopPropagation();
          if (this.excludeMainPins && this.#isMainPinRef(hit.ref)) return;
          this.root.focus({ preventScroll: true });
          this.#markPinGesture();
          lastBoardClick = null;
          drag = this.#pinSelectionDrag(hit.ref, ev);
          return;
        }
        if (hit.directPin && !this.readOnly) {
          ev.preventDefault();
          ev.stopPropagation();
          if (hit.noteId && this.#isLocked(hit.noteId)) {
            this.#warnLocked();
            return;
          }
          this.root.focus({ preventScroll: true });
          this.#markPinGesture();
          lastBoardClick = null;
          this.pinInteraction = { mode: "thread", sourceRef: hit.ref,
            movable: !!this.#pinPoint(hit.ref)?.movable, firstAt: Date.now(),
            press: { sx: ev.clientX, sy: ev.clientY, moved: 0 } };
          this.#startLinkPreview();
          this.#updatePinInteraction(ev);
          return;
        }
        if (this.pinTool && !this.readOnly
            && !ev.target.closest(".jn-link-hit, .jn-pin-link-hit")) {
          ev.preventDefault();
          ev.stopPropagation();
          if (hit.noteId && this.#isLocked(hit.noteId)) {
            this.#warnLocked();
            return;
          }
          drag = { type: "place-pin", sx: ev.clientX, sy: ev.clientY, moved: 0,
            noteId: hit.noteId };
          return;
        }
      }
      if (ev.target.closest(PATCH_NOTES_SELECTOR)) return;
      if (ev.target.closest(".jn-route-chooser")) return;
      if (ev.target.closest(".jn-floating-toolbar, .jn-floating-popover, .jn-note-controls, .jn-note-popover, .jn-selection-bar")) return;
      if (this.selectionMode === "pins" && ev.button === 0
          && !ev.target.closest(".jn-card input, .jn-card textarea, .jn-context-menu")) {
        // Empty canvas, a card, a label or a link all clear/box-select pins in this mode. They
        // never select the card, label or link that happens to sit under the pointer.
        this.root.focus({ preventScroll: true });
        this.#closeContextMenu();
        this.#clearRouteDrop();
        lastBoardClick = null;
        drag = {
          type: "selection", sx: ev.clientX, sy: ev.clientY, moved: 0,
          additive: ev.ctrlKey || ev.metaKey, initialIds: [], initialLabelIds: [],
          initialPinRefs: this.#pinSelectionRefs()
        };
        return;
      }
      if (!this.linkPlacement && !ev.altKey
          && ev.target.closest(".jn-note-body a[href], .jn-note-body input[type=\"checkbox\"]")) return;
      if (this.linkPlacement && ev.button === 0 && !ev.target.closest(".jn-context-menu, input, textarea")) {
        ev.preventDefault();
        lastBoardClick = null;
        return;
      }
      if (ev.target.closest(".jn-card input, .jn-card textarea")) return;
      if (ev.target.closest(".jn-context-menu")) return;
      // A plain press does not become a gesture yet: no pointer capture, no preventDefault,
      // so the browser still delivers the native click/dblclick to the card text. Capture is
      // taken once pointermove proves an actual drag (see the pointermove handler).
      this.root.focus({ preventScroll: true });
      this.#closeContextMenu();
      this.#clearRouteDrop();
      const cardEl = ev.target.closest(".jn-card");
      const cardLocked = cardEl ? this.#isLocked(cardEl.dataset.id) : false;
      const resizeHandle = this.readOnly || cardLocked ? null : ev.target.closest(".jn-card-resize");
      const labelEl = ev.target.closest(".jn-label");
      const stampId = this.readOnly ? null : ev.target.closest("[data-stamp-label-id]")?.dataset.stampLabelId;
      const linkHit = ev.target.closest(".jn-link-hit, .jn-pin-link-hit");
      const pin = this.readOnly ? null : ev.target.closest("[data-pin-index]");
      if (ev.button !== 0 || cardEl || labelEl || linkHit) lastBoardClick = null;

      // Middle mouse always pans, even when the pointer starts over a card, handle, or link.
      if (ev.button === 1) {
        ev.preventDefault();
        drag = { type: "pan", sx: ev.clientX, sy: ev.clientY, vx: this.view.x, vy: this.view.y, moved: 0 };
      } else if (ev.button !== 0) {
        return;
      } else if (pin) {
        const id = pin.closest("[data-id]").dataset.id;
        if (this.#linkLocked(this.linksById.get(id))) {
          this.#warnLocked();
          return;
        }
        const index = Number(pin.dataset.pinIndex);
        const point = this.threads.get(id)?.pins[index];
        if (!point) return;
        drag = { type: "pin", id, index, ox: point.x, oy: point.y,
          sx: ev.clientX, sy: ev.clientY, moved: 0 };
        this.pinDrag = { id, index, ...point };
        this.#markPinGesture();
        lastBoardClick = null;
      } else if (stampId && cardEl) {
        drag = { type: "attached-stamp", id: stampId, sx: ev.clientX, sy: ev.clientY, moved: 0 };
      } else if (resizeHandle) {
        const id = resizeHandle.closest(".jn-card").dataset.id;
        const el = this.cardEls.get(id);
        const box = this.#cardBox(id);
        drag = {
          type: "resize", id, sx: ev.clientX, sy: ev.clientY,
          ow: box.w, oh: box.h, moved: 0, width: box.w, minHeight: box.h
        };
        this.manualPreviewIds.add(id);
        el?.classList.add("jn-sized");
      } else if (cardEl && cardLocked) {
        // A remotely locked note is readable but cannot be selected for any mutation.
        this.#setSelection([], null);
        lastBoardClick = null;
        drag = { type: "locked", moved: 0 };
      } else if (cardEl) {
        const initialLabelIds = [...this.selectedLabelIds];
        this.#highlightLabels([]);
        const id = cardEl.dataset.id;
        const initialIds = [...this.selectedNoteIds];
        const selected = this.selectedNoteIds.has(id) ? [...this.selectedNoteIds] : [id];
        if (selected.some(noteId => this.#isLocked(noteId))) {
          // A lock can arrive while a group is selected. Reject the whole gesture rather than
          // moving an allowed subset of the selection.
          this.#warnLocked();
          drag = { type: "locked", moved: 0 };
          return;
        }
        const origins = new Map(selected.map(noteId => {
          const box = this.#cardBox(noteId);
          const stored = this.layout.cards?.[noteId] ?? {};
          return [noteId, {
            x: box.x,
            y: box.y,
            storedX: Number.isFinite(stored.x) ? stored.x : box.x,
            storedY: Number.isFinite(stored.y) ? stored.y : box.y,
            auto: stored.sizing?.mode !== "manual" || !stored.sizing
          }];
        }));
        if (!this.selectedNoteIds.has(id)) {
          this.selectedNoteIds = new Set([id]);
          this.selectedPinRefs.clear();
          this.#syncPinSelection();
          for (const [noteId, el] of this.cardEls) el.classList.toggle("selected", noteId === id);
          this.#syncSelectionBar();
        }
        // Free pins selected with this note group move by the same world delta. Attached pins
        // already follow their card and are never tracked as independent pin selections.
        const pinOrigins = new Map();
        for (const ref of this.selectedPinRefs) {
          const pinId = ref.startsWith("p:") ? ref.slice(2) : "";
          const data = pinId ? this.layout.pins?.[pinId] : null;
          if (!data || data.noteId) continue;
          const point = this.#pinPoint(ref);
          if (point) pinOrigins.set(ref, { x: point.x, y: point.y });
        }
        drag = {
          type: "card", id, ids: selected, origins, pinOrigins,
          toggle: ev.ctrlKey || ev.metaKey, initialIds, initialLabelIds,
          sx: ev.clientX, sy: ev.clientY, moved: 0, readOnly: this.readOnly
        };
      } else if (labelEl) {
        const id = labelEl.dataset.id;
        const data = this.layout.labels?.[id] ?? { x: 0, y: 0 };
        drag = { type: "label", id, sx: ev.clientX, sy: ev.clientY, ox: data.x, oy: data.y, moved: 0,
          toggle: ev.ctrlKey || ev.metaKey, readOnly: this.readOnly };
      } else if (linkHit) {
        const id = linkHit.dataset.id;
        if (this.#linkLocked(this.linksById.get(id))) {
          this.#warnLocked();
          return;
        }
        const motion = this.threads.get(id)?.motion;
        drag = { type: "link", id, sx: ev.clientX, sy: ev.clientY, moved: 0, x: motion?.x ?? 0, y: motion?.y ?? 0,
          readOnly: this.readOnly };
      } else {
        drag = {
          type: "selection", sx: ev.clientX, sy: ev.clientY, moved: 0,
          additive: ev.ctrlKey || ev.metaKey, initialIds: [...this.selectedNoteIds],
          initialLabelIds: [...this.selectedLabelIds], initialPinRefs: [...this.selectedPinRefs]
        };
      }
    });

    this.root.addEventListener("pointermove", ev => {
      this.lastPointer = { x: ev.clientX, y: ev.clientY };
      if (this.pinInteraction) this.#startEdgePan();
      if (this.pinInteraction) {
        // Do not call elementFromPoint during a pin drag: it can force a synchronous layout
        // before the ghost's new transform is painted. The target under the captured pointer is
        // enough for hover state here.
        this.hoverPinRef = ev.target.closest?.("[data-pin-ref]")?.dataset.pinRef ?? null;
        // Only an active press is a gesture; the armed thread preview after a single click still
        // follows the pointer and must not keep refreshing the board-menu suppression window.
        if (this.pinInteraction.press) this.#markPinGesture();
        const press = this.pinInteraction.press;
        if (press) {
          press.moved = Math.max(press.moved,
            Math.abs(ev.clientX - press.sx) + Math.abs(ev.clientY - press.sy));
          // A real pin gesture owns the pointer now; a click on the pin did not.
          if (press.moved > DRAG_THRESHOLD && !press.captured) {
            capturePointer(ev);
            press.captured = true;
          }
        }
        this.#updatePinInteraction(ev);
        return;
      }
      const pointedPin = this.root.ownerDocument.elementFromPoint?.(ev.clientX, ev.clientY)
        ?.closest?.("[data-pin-ref]") ?? ev.target.closest?.("[data-pin-ref]");
      this.hoverPinRef = pointedPin?.dataset.pinRef ?? null;
      if (this.linkPlacement) {
        const world = this.#toWorld(ev.clientX, ev.clientY);
        const card = this.#linkCardAt(ev);
        const edge = this.#linkEdgeAt(card, world);
        this.edgePin.style.display = edge ? "" : "none";
        if (edge) {
          const { x, y } = cardPointAnchor(edge.box, edge.point);
          this.edgePin.setAttribute("cx", x);
          this.edgePin.setAttribute("cy", y);
        }
        if (this.linkPlacement.source) {
          const anchorHit = this.#linkAnchorAt(card, world, ev.target.closest?.(".jn-pin"));
          let end = { ...world, nx: 0, ny: 0 };
          if (anchorHit) end = this.#anchorWorldAttachment(anchorHit.box, anchorHit.anchor) ?? end;
          else if (edge) end = threadAttachment(edge.box, edge.point);
          this.#updateFreeLinkPreview(end);
        }
        this.#updateLinkTargetPreview(ev, world);
      }
      if (!drag) return;
      const dx = ev.clientX - (drag.sx ?? ev.clientX), dy = ev.clientY - (drag.sy ?? ev.clientY);
      drag.moved = Math.max(drag.moved, Math.abs(dx) + Math.abs(dy));
      // Only a real drag/resize/pin/pan gesture captures the pointer. Holding capture from
      // pointerdown retargeted every later click and dblclick to the canvas root.
      if (drag.moved > DRAG_THRESHOLD && !drag.captured) {
        capturePointer(ev);
        drag.captured = true;
      }

      if (drag.type === "resize") {
        const el = this.cardEls.get(drag.id);
        const sizing = clampManualSizing({
          width: drag.ow + dx / this.view.k,
          minHeight: drag.oh + dy / this.view.k
        });
        if (!sizing) return;
        drag.width = sizing.width;
        drag.minHeight = sizing.minHeight;
        el.style.width = `${sizing.width}px`;
        el.style.minHeight = `${sizing.minHeight}px`;
        el.classList.add("jn-sized");
        this.cardSizes.delete(drag.id);
        this.#queueLinkDraw();
      } else if (drag.type === "pin-selection") {
        if (drag.moved > DRAG_THRESHOLD) this.#previewPinGroupDrag(drag, ev);
      } else if (drag.type === "card") {
        if (drag.readOnly) return;
        for (const id of drag.ids) {
          const el = this.cardEls.get(id);
          const origin = drag.origins.get(id);
          el.style.left = `${origin.x + dx / this.view.k}px`;
          el.style.top = `${origin.y + dy / this.view.k}px`;
        }
        if (drag.pinOrigins?.size) {
          this.groupPinOverrides = new Map([...drag.pinOrigins].map(([ref, origin]) => [
            ref, { x: origin.x + dx / this.view.k, y: origin.y + dy / this.view.k,
              nx: 0, ny: 0, movable: true }
          ]));
        }
        // This redraw is deliberately local-only. The GM write is sent after pointerup, so
        // other clients see one final movement while the dragging client gets a fluid preview.
        this.#queueLinkDraw();
        this.#updateRouteDropTarget(drag, ev);
      } else if (drag.type === "label") {
        if (drag.readOnly) return;
        const el = this.labelEls.get(drag.id);
        const x = drag.ox + dx / this.view.k, y = drag.oy + dy / this.view.k;
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
      } else if (drag.type === "pin" && drag.moved > DRAG_THRESHOLD) {
        const thread = this.threads.get(drag.id);
        if (!thread) return;
        const move = { id: drag.id, index: drag.index, x: drag.ox + dx / this.view.k, y: drag.oy + dy / this.view.k };
        const pins = moveThreadPin(thread.pins, move);
        if (!pins) return;
        this.pinDrag = move;
        thread.pins = pins;
        const mask = this.svg.querySelector("mask");
        const x = Number(mask.getAttribute("x")), y = Number(mask.getAttribute("y"));
        if (move.x < x + 110 || move.x > x + Number(mask.getAttribute("width")) - 110
          || move.y < y + 110 || move.y > y + Number(mask.getAttribute("height")) - 110) {
          const boxes = this.#boxMap();
          this.svg.querySelector("defs").outerHTML = this.#threadMask(boxes, this.threads);
          this.maskShapeEls = new Map([...this.svg.querySelectorAll(".jn-thread-mask-shape")].map(shape => [shape.dataset.noteId, shape]));
          this.#syncMaskState();
        }
        this.#paintThread(drag.id, thread);
      } else if (drag.type === "link" && !drag.readOnly && drag.moved > DRAG_THRESHOLD) {
        const thread = this.threads.get(drag.id);
        if (!thread) return;
        this.movingThreads.delete(drag.id);
        thread.motion.pull(drag.x + dx / this.view.k, drag.y + dy / this.view.k,
          Math.hypot(thread.end.x - thread.start.x, thread.end.y - thread.start.y));
        this.#paintThread(drag.id, thread);
      } else if (drag.type === "pan" && drag.moved > DRAG_THRESHOLD) {
        this.viewUserInitiated = true;
        this.view.x = drag.vx + dx;
        this.view.y = drag.vy + dy;
        this.#applyTransform();
        this.#syncFloatingToolbar();
      } else if (drag.type === "selection") {
        this.#showSelectionBox(drag.sx, drag.sy, ev.clientX, ev.clientY);
      }
    });

    const finishDrag = ev => {
      if (this.pinInteraction?.press) {
        this.#markPinGesture();
        lastBoardClick = null;
        const state = this.pinInteraction;
        const press = state.press;
        state.press = null;
        if (ev.type !== "pointerup") this.#cancelPinInteraction();
        else if (state.mode === "move" || state.mode === "move-owner") {
          if (press.moved > DRAG_THRESHOLD || press.finish) this.#finishPinMove(ev);
          else this.#updatePinInteraction(ev);
        } else if (press.moved > DRAG_THRESHOLD || press.finish) this.#finishPinConnection(ev);
        else {
          // A plain first click arms the thread. Selection feedback already happened on press;
          // the on-pin appearance popover deliberately never opens from a tap.
          this.#updatePinInteraction(ev);
        }
        return;
      }
      if (!drag) return;
      const wasClick = drag.moved <= DRAG_THRESHOLD;
      if ((drag.type === "card" || drag.type === "resize") && !wasClick) this.#flushLinkDraw();

      if (drag.type === "place-pin") {
        if (wasClick && ev.type === "pointerup") {
          const point = this.#toWorld(ev.clientX, ev.clientY);
          // Prefer the note under the original press. Re-hit-testing on pointerup can land on a
          // neighbouring/overlapping card or a pin and make the same edge click materialize on a
          // different note's middle. Re-measure that note first: a stale size cache turns an edge
          // click into a normalized middle coordinate.
          const noteId = drag.noteId || this.#hitCanvas(ev).noteId;
          if (noteId) this.cardSizes.delete(noteId);
          const box = noteId ? this.#cardBox(noteId) : null;
          let local = box ? cardNormalizedPoint(box, point) : point;
          if (box && local) {
            const edge = cardEdgeAt(box, point);
            if (edge.distance * this.view.k <= 10) {
              local = { ...edge.point };
            }
          }
          if (local) this.callbacks.onBoardPinAction?.({ type: "add", noteId,
            x: local.x, y: local.y });
        }
      } else if (drag.type === "pin") {
        this.#markPinGesture();
        lastBoardClick = null;
        const move = this.pinDrag;
        this.pinDrag = null;
        const link = this.linksById.get(drag.id);
        if (move && link && !wasClick && ev.type === "pointerup") {
          this.callbacks.onUpdateLink?.(link.sourceId, link.id, { pinMove: { index: move.index, x: move.x, y: move.y } });
        } else if (!wasClick) {
          this.#flushLinkDraw();
        }
      } else if (drag.type === "pin-selection") {
        if (wasClick) this.#applyPinClick(drag.ref, drag.additive);
        else void this.#commitPinGroupDrag(drag, ev);
      } else if (drag.type === "card") {
        if (wasClick) {
          if (drag.toggle) {
            const ids = new Set(drag.initialIds ?? this.selectedNoteIds);
            if (ids.has(drag.id)) ids.delete(drag.id); else ids.add(drag.id);
            const next = [...ids];
            this.#setSelection(next, next.length === 1 && !drag.initialLabelIds.length ? next[0] : null, drag.initialLabelIds);
          } else {
            this.#setSelection([drag.id], drag.id);
          }
        } else {
          if (drag.readOnly) return;
          const moves = drag.ids.map(id => {
            const el = this.cardEls.get(id);
            const origin = drag.origins.get(id);
            const liveX = Number.parseFloat(el.style.left);
            const liveY = Number.parseFloat(el.style.top);
            // For automatic cards the stored x/y may lag the origin-derived position. Send the
            // stored point translated by the same world delta so the server's origin
            // compensation (nextX - storedX) equals the actual drag, not a size jump.
            const x = origin?.auto && Number.isFinite(liveX) && Number.isFinite(origin.x)
              ? origin.storedX + (liveX - origin.x) : liveX;
            const y = origin?.auto && Number.isFinite(liveY) && Number.isFinite(origin.y)
              ? origin.storedY + (liveY - origin.y) : liveY;
            return { noteId: id, x, y };
          }).filter(move => Number.isFinite(move.x) && Number.isFinite(move.y));
          if (moves.length > 1) this.callbacks.onMoveCards?.(moves);
          else if (moves.length === 1) this.callbacks.onMoveCard?.(moves[0].noteId, moves[0].x, moves[0].y);
          if (drag.pinOrigins?.size) {
            const pinDx = (ev.clientX - drag.sx) / this.view.k;
            const pinDy = (ev.clientY - drag.sy) / this.view.k;
            const targets = new Map([...drag.pinOrigins].map(([ref, origin]) => [
              ref, { x: origin.x + pinDx, y: origin.y + pinDy }
            ]));
            this.groupPinOverrides = new Map([...targets].map(([ref, point]) => [
              ref, { ...point, nx: 0, ny: 0, movable: true }
            ]));
            this.pendingGroupPinMoves = targets;
            if (this.groupPinDropTimer !== null) globalThis.clearTimeout(this.groupPinDropTimer);
            this.groupPinDropTimer = globalThis.setTimeout(() => {
              this.groupPinDropTimer = null;
              if (!this.pendingGroupPinMoves.size) return;
              this.pendingGroupPinMoves.clear();
              this.groupPinOverrides.clear();
              this.#flushLinkDraw();
            }, 2000);
            const writes = [];
            for (const [ref, point] of targets) {
              writes.push(this.callbacks.onBoardPinAction?.({
                type: "move", ref, noteId: "", x: point.x, y: point.y
              }));
            }
            Promise.allSettled(writes).then(results => {
              if (!results.some(result => result.status === "rejected" || result.value === false)) return;
              for (const ref of targets.keys()) {
                this.pendingGroupPinMoves.delete(ref);
                this.groupPinOverrides.delete(ref);
              }
              if (this.pendingGroupPinMoves.size) return;
              if (this.groupPinDropTimer !== null) globalThis.clearTimeout(this.groupPinDropTimer);
              this.groupPinDropTimer = null;
              this.#flushLinkDraw();
            });
          }
          // The note move is committed exactly as before. Only after that does an explicit
          // drop chooser appear; without a confirmed choice, route topology is never touched.
          // A cancelled pointer (pointercancel/lost capture) must drop the route highlight and
          // preview instead of leaving a stale target behind.
          if (ev.type === "pointerup") {
            this.#updateRouteDropTarget(drag, ev);
            if (this.routeDrop && drag.ids.length === 1
                && typeof this.callbacks.onRouteNoteOnLink === "function") {
              this.#openRouteChooser({
                linkId: this.routeDrop.linkId, noteId: drag.id,
                clientX: ev.clientX, clientY: ev.clientY
              });
            }
          } else {
            this.#clearRouteDrop();
          }
        }
      } else if (drag.type === "resize" && !wasClick) {
        if (this.#isLocked(drag.id)) {
          this.manualPreviewIds.delete(drag.id);
          this.#warnLocked();
          this.cardSizes.delete(drag.id);
          this.#flushLinkDraw();
        } else {
          this.callbacks.onResizeCard?.(drag.id, drag.width ?? drag.ow, drag.minHeight ?? drag.oh);
        }
      } else if (drag.type === "resize" && wasClick) {
        this.manualPreviewIds.delete(drag.id);
      } else if (drag.type === "attached-stamp" && wasClick) {
        this.#selectLabel(drag.id);
      } else if (drag.type === "label") {
        if (wasClick && drag.toggle) {
          const labels = new Set(this.selectedLabelIds);
          if (labels.has(drag.id)) labels.delete(drag.id);
          else labels.add(drag.id);
          const notes = this.getSelectedNoteIds();
          this.#setSelection(notes, notes.length === 1 && !labels.size ? notes[0] : null, labels);
          lastLabelClick = null;
          drag = null;
          return;
        }
        this.#selectLabel(drag.id);
        if (wasClick) {
          const { id } = drag;
          const now = Date.now();
          if (!drag.readOnly && !stampUrl(this.layout.labels?.[id]?.stamp)
              && lastLabelClick?.id === id && now - lastLabelClick.at < 420) {
            this.callbacks.onEditLabel(id);
            lastLabelClick = null;
          } else lastLabelClick = { id, at: now };
        } else if (!drag.readOnly) {
          const el = this.labelEls.get(drag.id);
          this.callbacks.onMoveLabel(drag.id, parseFloat(el.style.left), parseFloat(el.style.top));
        }
      } else if (drag.type === "link" && !wasClick) {
        this.lastLinkClick = null;
        if (drag.readOnly) { drag = null; return; }
        const thread = this.threads.get(drag.id);
        if (thread?.motion.moving) {
          if (this.root.ownerDocument.defaultView.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
            thread.motion.retarget(thread.start, thread.end, false);
            this.#paintThread(drag.id, thread);
          } else {
            this.movingThreads.add(drag.id);
            this.#requestThreadFrame();
          }
        }
      } else if (drag.type === "link" && ev.type === "pointerup") {
        const now = Date.now();
        if (this.lastLinkClick?.id === drag.id && now - this.lastLinkClick.at < 420) {
          const link = this.linksById.get(drag.id);
          if (link && !drag.readOnly) this.#requestDeleteLink(link);
          this.lastLinkClick = null;
          this.selectedLinkId = null;
          this.#syncLinkSelection();
          this.#syncFloatingToolbar();
        } else {
          this.#highlightLabels([]);
          this.lastLinkClick = { id: drag.id, at: now };
          this.selectedLinkId = drag.id;
          this.selectedNoteId = null;
          this.selectedNoteIds.clear();
          for (const el of this.cardEls.values()) el.classList.remove("selected");
          this.#syncLinkSelection();
          this.callbacks.onSelectNote(null);
          this.#syncFloatingToolbar();
        }
      } else if (drag.type === "selection") {
        this.#finishSelection(drag, ev.clientX, ev.clientY);
        // Pointer capture can retarget native dblclick. Count consecutive empty-board clicks
        // here, in the same place as the card and label double-click gestures.
        if (wasClick && !drag.additive && ev.type === "pointerup") {
          const now = Date.now();
          if (lastBoardClick && now - lastBoardClick.at < 450
              && Math.hypot(ev.clientX - lastBoardClick.x, ev.clientY - lastBoardClick.y) <= 8) {
            this.#openBoardMenu(ev);
            lastBoardClick = null;
          } else lastBoardClick = { at: now, x: ev.clientX, y: ev.clientY };
        } else lastBoardClick = null;
      }
      if (ev.type !== "pointerup") this.#clearRouteDrop();
      drag = null;
    };
    this.root.addEventListener("pointerup", finishDrag);
    this.root.addEventListener("pointercancel", finishDrag);
    this.root.addEventListener("contextmenu", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      if (this.pinTool) {
        ev.preventDefault();
        ev.stopPropagation();
        this.#cancelPinToolFromSecondary(ev);
        drag = null;
        lastBoardClick = null;
        return;
      }
      if (ev.target.closest(PATCH_NOTES_SELECTOR)) {
        ev.preventDefault();
        return;
      }
      if (ev.target.closest(".jn-floating-toolbar, .jn-floating-popover")) {
        ev.preventDefault();
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
    });
    this.root.addEventListener("auxclick", ev => {
      if (ev.button === 1) ev.preventDefault();
    });

    this.root.addEventListener("dblclick", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      if (ev.target.closest(PATCH_NOTES_SELECTOR)) return;
      if (ev.target.closest(".jn-floating-toolbar, .jn-floating-popover")) return;
      // Pointer capture used to retarget the native double click to `.jn-canvas`. Hit-test the
      // screen point so the card text under the cursor still opens the editor, while editor,
      // history, recovery and other modal surfaces never fall through to the board.
      const layers = this.root.ownerDocument.elementsFromPoint?.(ev.clientX, ev.clientY) ?? [ev.target];
      if (layers.some(element => isProtectedUiTarget(element))) return;
      if (layers.some(element => element.closest?.("[data-pin-ref]"))
          || ev.target.closest("[data-pin-ref]")) return;
      if (layers.some(element => element.closest?.("[data-stamp-label-id], .jn-label"))
          || ev.target.closest("[data-stamp-label-id], .jn-label")) return;
      const layerCard = layers
        .map(element => element.closest?.(".jn-card"))
        .find(card => card && !isProtectedUiTarget(card));
      const targetCard = ev.target.closest(".jn-card") ?? layerCard ?? null;
      // A placeholder click already opened the editor and selected that slot; a following
      // native double click must not reopen the note and discard that selection.
      if (ev.target.closest?.("[data-jn-placeholder]")
          || layers.some(element => element.closest?.("[data-jn-placeholder]"))) return;
      if (ev.target.closest(".jn-card-resize") || layers.some(element => element.closest?.(".jn-card-resize"))) {
        if (this.readOnly) return this.#warnReadOnly();
        const id = targetCard?.dataset.id;
        if (!id) return;
        if (this.#isLocked(id)) return this.#warnLocked();
        this.#previewAutomatic([id]);
        this.callbacks.onAutoSize?.([id]);
        return;
      }
      if (targetCard) {
        if (this.readOnly) return this.#warnReadOnly();
        if (this.#isLocked(targetCard.dataset.id)) return this.#warnLocked();
        ev.preventDefault();
        this.#requestEdit(targetCard.dataset.id, { clientX: ev.clientX, clientY: ev.clientY });
        return;
      }
      this.#openBoardMenu(ev, layers);
    });
  }

  addLabelButton() {
    if (this.readOnly) return this.#warnReadOnly();
    const rect = this.root.getBoundingClientRect();
    const { x, y } = this.#toWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
    this.callbacks.onAddLabelAt(x, y);
  }

  /** Coalesces any external sizing/geometry invalidation into one animation-frame pass. */
  scheduleGeometry() {
    this.#queueLinkDraw();
  }

  /** World-space top-left for a new card centered in the current viewport. */
  newCardPosition(width = 220, height = AUTO_MIN_HEIGHT) {
    const rect = this.root.getBoundingClientRect();
    const center = this.#toWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      x: Math.round(center.x - width / 2),
      y: Math.round(center.y - height / 2)
    };
  }

  /** Snapshot of the current card selection for keyboard actions owned by JournalApp. */
  getSelectedNoteIds() {
    const ids = this.selectedNoteIds.size ? this.selectedNoteIds : [this.selectedNoteId];
    return [...ids].filter(id => this.cardEls.has(id));
  }

  /** Every selected pin ref, attached (`n:`) and free/board (`p:`), in stable order. */
  getSelectedPinRefs() {
    return this.#pinSelectionRefs();
  }

  /** Free board pins only, for callers that move pins independently of their owners. */
  getSelectedFreePinRefs() {
    return this.#pinSelectionRefs().filter(ref =>
      ref.startsWith("p:") && this.layout.pins?.[ref.slice(2)] && !this.layout.pins[ref.slice(2)].noteId);
  }

  getSelectedLabelIds() {
    return [...this.selectedLabelIds].filter(id => this.layout.labels?.[id]);
  }

  /** Clears both the multi-selection and the primary card selection. */
  clearSelection() {
    this.#setSelection([], null);
  }

  /** Pans to and selects a note — used by backlink chips in the editor. */
  focusNote(noteId) {
    const card = this.layout.cards?.[noteId];
    if (!card) return;
    const el = this.cardEls.get(noteId);
    const box = el ? this.#cardBox(noteId) : null;
    const w = box?.w || 220, h = box?.h || AUTO_MIN_HEIGHT;
    const rect = this.root.getBoundingClientRect();
    this.viewUserInitiated = true;
    this.view.x = rect.width / 2 - (card.x + w / 2) * this.view.k;
    this.view.y = rect.height / 2 - (card.y + h / 2) * this.view.k;
    this.#applyTransform();
    this.#setSelection([noteId], noteId);
  }
}
