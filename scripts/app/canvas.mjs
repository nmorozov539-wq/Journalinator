import {
  MAX_THREAD_PINS, THREAD_PIN_RADIUS, cardEdgeAt, cardPointAnchor, moveThreadPin,
  threadAttachment, validThreadPin
} from "../card-ports.mjs";
import {
  MAIN_ANCHOR_ID, anchorWorld, cardNormalizedPoint, isMainAnchor,
  minorOnEdge, nearestAnchor, nearestMinorAnchor, validAnchorId
} from "../anchors.mjs";
import { pinRef } from "../board-pins.mjs";
import {
  pinnedThreadPath, THREAD_PRESETS, threadLayerSpecs
} from "../link-thread.mjs";
import { threadClasses, threadStrokes, threadStyle, updateThreadTails } from "../thread-render.mjs";
import { literalColor, normalizeHex } from "../appearance/schema.mjs";
import {
  applyPenPreset, normalizePen, PEN_STYLE_KEYS, penCreateFields, removePenPreset,
  updatePenStyle, wheelAdjust, wheelSteps
} from "../link-pen.mjs";
import { bindPresetList, renderPresetList } from "./pen-presets-ui.mjs";
import { LINK_COLOR_SLOTS, normalizeLinkColor } from "../link-colors.mjs";
import PatchNotesPanel from "./patch-notes.mjs";
import { t } from "../i18n.mjs";
import { resolveAttachment, resolveLinkCosmetics } from "../presentation.mjs";
import { DEFAULT_STAMP_CORNER, isStampCorner, STAMP_COLORS, STAMP_CORNERS, STAMP_IDS, stampUrl } from "../stamps.mjs";
import { getNoteEditor, noteIsLocked } from "../edit-session.mjs";
import { requestEditReply } from "../socket.mjs";
import {
  AUTO_MIN_HEIGHT, clampManualSizing, createDomMeasure
} from "../sizing/measure.mjs";
import { createBackgroundController } from "./canvas/background.mjs";
import { createCardController } from "./canvas/cards.mjs";
import { createLinkController } from "./canvas/links.mjs";
import { createPinPopoverController } from "./canvas/pin-popover.mjs";
import {
  createPinController, PIN_APPEARANCE_STYLE, PIN_SCREEN_HIT_RADIUS, PIN_SCREEN_HIT_SIZE,
  PIN_WORLD_SIZE
} from "./canvas/pins.mjs";
import { createRouteController } from "./canvas/routes.mjs";
import { createSizingController } from "./canvas/sizing.mjs";
import { createViewportController } from "./canvas/viewport.mjs";
import { noteSearchLabel } from "./note-search.mjs";
import { createSelectionBar } from "./selection-bar.mjs";

const DRAG_THRESHOLD = 5;
const SVG_NS = "http://www.w3.org/2000/svg";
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
    // Background paint/cache state is owned by the background controller (created below).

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
      onEdit: id => this._requestEdit(id, null),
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
        this.sizing.previewAutomatic(ids);
        return this.callbacks.onAutoSize?.(ids);
      },
      onHistory: id => this.callbacks.onHistory?.(id),
      onSend: id => this.callbacks.onSendNote?.(id),
      onCopy: ids => this.callbacks.onCopyNotes?.(ids),
      onDelete: ids => this.callbacks.onDeleteNotes?.(ids),
      onLocked: () => ui.notifications?.warn(t("JN.Selection.LockedGroup"))
    });
    this.root.appendChild(this.selectionBar.element);

    this.viewport = createViewportController(this);
    this.background = createBackgroundController(this);
    this.cards = createCardController(this);
    this.sizing = createSizingController(this);
    this.routes = createRouteController(this);
    this.links = createLinkController(this);
    this.pins = createPinController(this);
    this.pinPopoverController = createPinPopoverController(this);

    this.#bindPointerEvents();
    this.sizing.bind();
  }

  /**
   * Connects or disconnects the canonical appearance paint path. Delegates to the background
   * controller, which owns the facade-adjacent paint/cache lifecycle.
   */
  setAppearance(appearance = null, backgroundResolved = null) {
    return this.background.setAppearance(appearance, backgroundResolved);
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
      else this.pins.clearSelection();
    } else if (next === "pins" && this.excludeMainPins) {
      // The viewer just excluded mains while some were selected; drop only those refs.
      const refs = this.pins.selectionRefs().filter(ref => !this.pins.isMainRef(ref));
      this.pins.setSelection(refs, refs[0] ?? null);
    }
    this.pins.syncSelection();
    this._syncFloatingToolbar();
    return this;
  }

  /** Clears every incompatible object and any armed pin/link gesture when Pins only starts. */
  #enterPinsSelectionMode() {
    this.#cancelPinInteraction();
    this.cancelLinkTool();
    this.routes.clearRouteDrop();
    this.pinPopoverController.close();
    if (this.pinTool) this.deactivatePinTool();
    this.#setSelection([], null, [], []);
  }

  /** Placement wins over Pins only: arming a tool publishes the switch back to the host. */
  #leavePinsSelectionMode() {
    if (this.selectionMode !== "pins") return false;
    this.selectionMode = "all";
    this.pins.syncSelection();
    this.callbacks.onSelectionModeChange?.("all");
    return true;
  }

  /**
   * Explicit selected-pin appearance command for host UI (for example a toolbar dropdown).
   * Tapping a pin never calls this automatically; it is opt-in and read-only aware.
   */
  openPinAppearance(ref, anchor = null) {
    return this.pinPopoverController.openAppearance(ref, anchor);
  }

  /** Opens the Pin dropdown for the current selection, or the future-pin default with none. */
  openPinDefaults(anchor) {
    return this.pinPopoverController.openDefaults(anchor);
  }

  /** Opens the Pin dropdown for every selected pin ref without altering the selection. */
  openPinSelectionAppearance(anchor = null) {
    return this.pinPopoverController.openSelectionAppearance(anchor);
  }

  /** Host cleanup: remove both listeners and the screen-space editor. */
  closePinPopover() {
    this.pinPopoverController.close();
  }

  // --- Canonical note appearance ------------------------------------------------------------
  // The host resolves one NoteSettings value per note and supplies the renderNote adapter. The
  // renderer owns the body/paper subtree only; the card root, in-place editor, selection/resize
  // chrome, pins and stamps stay host-owned. Without both seams the legacy card render is exact.

  _noteRenderer() {
    const render = this.appearance?.renderers?.renderNote;
    return typeof render === "function" ? render : null;
  }

  _resolveNoteAppearance(noteId) {
    const resolve = this.callbacks?.resolveNoteAppearance;
    if (typeof resolve !== "function" || !this._noteRenderer()) return null;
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
  _applyCanonicalNotePaper(paper, view) {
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

  _applyNoteDiagnostics(el, view) {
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

  /** Host seam for the link controller's canonical link look. */
  _resolveLinkAppearance(context) {
    return this.#resolveLinkAppearance(context);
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

  /** Host seam for the link controller's markup placeholder. */
  _canonicalHostMarkup(appearance, strokes) {
    return this.#canonicalHostMarkup(appearance, strokes);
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

  /** Host seam for the link controller's canonical stroke mount. */
  _mountCanonicalLink(host, appearance, path, start, end, options = {}) {
    return this.#mountCanonicalLink(host, appearance, path, start, end, options);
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
    this.cards.renderCard(note, stamp ?? null, width);
    this.cardRenderKeys.set(noteId, this.cards.cardRenderKey(note, stamp ?? null, width));
    this.#syncSelectionBar();
    this._syncFloatingToolbar();
    this.pins.syncSelection();
    this.refreshGeometry();
    return true;
  }

  /** Applies a clamped pan/zoom view and notifies the host. Delegates to the viewport controller. */
  setView(view = {}) {
    return this.viewport.setView(view);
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
        const image = this.cards.stampImage(id, data, url);
        image.classList.toggle("jn-stamp-private", !!data.hidden);
        attached.set(data.noteId, image);
      } else {
        seenLabels.add(id);
        this.cards.renderLabel(id, data);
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
      const renderKey = this.cards.cardRenderKey(note, stamp, availableWidth, pinsByNote, labelsByNote);
      if (!deferGeometry && !previewReset.has(note._id) && this.cardEls.has(note._id)
          && this.cardRenderKeys.get(note._id) === renderKey
          && !this.unmeasuredCards.has(note._id)) {
        continue;
      }
      for (const key of [...this.pinAliases.keys()]) {
        if (key.startsWith(`${note._id}\u0000`)) this.pinAliases.delete(key);
      }
      this.cards.renderCard(note, stamp, availableWidth);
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
    this.pins.renderBoardPins();
    this.pins.syncSelection();
    this.pinPopoverController.sync();

    for (const [id, el] of [...this.labelEls]) {
      if (!seenLabels.has(id)) { el.remove(); this.labelEls.delete(id); }
    }
    if (this.linkPlacement?.source && !this.cardEls.has(this.linkPlacement.source.id)) this.cancelLinkTool();
    if (this.hoverNoteId && !this.cardEls.has(this.hoverNoteId)) this.hoverNoteId = null;
    if (this.focusedNoteId && !this.cardEls.has(this.focusedNoteId)) this.focusedNoteId = null;
    const chooserTarget = this.routeChooserTarget;
    if (chooserTarget && (!this.cardEls.has(chooserTarget.noteId)
        || !this.linksById.has(chooserTarget.linkId))) {
      this.routes.closeRouteChooser();
    }

    if (!deferGeometry) this.refreshGeometry();
    else for (const id of this.cardEls.keys()) this.unmeasuredCards.add(id);
    this._syncFloatingToolbar();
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
      this.viewport.centerOnContent();
      this.hasCentered = true;
    }
    // Size/position every dirty card before pins and threads read the boxes, so the whole
    // board uses one coherent geometry pass.
    this.sizing.applyGeometry(this.root.clientWidth > 0 ? this.root.clientWidth : null);
    this.viewport.applyTransform();
    this.links.flushLinkDraw();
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
        this.links.queueLinkDraw();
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
        this.background.paint();
      };
      view.addEventListener("resize", this.windowResize);
    }
    if (!this.rootResizeObserver && typeof ResizeObserver === "function") {
      this.rootResizeObserver = new ResizeObserver(() => {
        this.#repositionFloatingPopoverOnResize();
        this.background.paint();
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
    this.pinPopoverController.close();
    this.floatingToolbar.hidden = true;
    this.floatingToolbar.replaceChildren();
    this.floatingToolbarSignature = "none";
    if (this.threadFrame !== null) this.root.ownerDocument.defaultView.cancelAnimationFrame(this.threadFrame);
    if (this.zoomFrame !== null) this.root.ownerDocument.defaultView.cancelAnimationFrame(this.zoomFrame);
    this.threadFrame = this.threadTime = null;
    this.zoomFrame = null;
    this.viewport.stopEdgePan();
    this.root.ownerDocument.defaultView?.clearTimeout(this.wheelHintTimer);
    if (this.wheelEdit?.timer) this.root.ownerDocument.defaultView?.clearTimeout(this.wheelEdit.timer);
    this.wheelEdit = null;
    this.threads.clear();
    this.pinDrag = null;
    this.pins.cancelDragFrame();
    this.#cancelPinInteraction();
    this.#clearPendingPinDrop();
    this.pinTarget = null;
    this.snappedPinEl = null;
    this.movingThreads.clear();
    this.routes.closeRouteChooser();
    this.routes.clearRouteDrop();
    this.sizing.dispose();
    if (this.ownsMeasure) this.measure?.dispose?.();
  }

  /** Releases canvas-owned appearance paint nodes; safe to call more than once. */
  dispose() {
    this.background.dispose();
    this.pinPopoverController.close();
  }

  setDimMatch(dimMatch) {
    this.dimMatch = dimMatch;
    for (const note of this.notes ?? []) {
      this.cardEls.get(note._id)?.classList.toggle("jn-dimmed", !dimMatch(note));
    }
    this._drawLinks();
    this._syncFloatingToolbar();
  }

  _warnReadOnly() {
    ui.notifications?.warn(t("JN.TopBar.Offline"));
  }

  /** True when another client (or another tab) currently owns the editing lease. */
  #isLocked(noteId) {
    return noteIsLocked(noteId);
  }

  /** Public lock check used by JournalApp before mounting the editor. */
  isNoteLocked(noteId) {
    return this.#isLocked(noteId);
  }

  /**
   * Content height of the mounted in-place source, independent of the card's current
   * minimum height. The mirror is in flow and includes its 20 px padding, so this can be
   * used directly as a paper-height floor. Returns 0 when no editor is mounted or layout
   * cannot be measured (detached/jsdom cards).
   */
  _editorContentHeight(note, el) {
    if (!note || this.editingNoteId !== note._id) return 0;
    const inner = el?.querySelector?.(".jn-source-mirror-inner");
    const mirror = inner ?? el?.querySelector?.(".jn-source-mirror");
    const height = Number(mirror?.offsetHeight ?? 0);
    return Number.isFinite(height) && height > 0 ? Math.ceil(height) : 0;
  }

  // --- Pin façade ---------------------------------------------------------------------------
  // Canonical pin projection, selection/group drag, pin links and deletion live in
  // canvas/pins.mjs; these seams keep the public canvas API and the link/route controllers
  // stable while the input controller remains here until the final extraction.

  /** Host seam for the route controller's pin feature gate. */
  _pinsOn() {
    return this.pins.pinsOn();
  }

  /** Host seam for canonical PinSettings resolution (card and popover controllers). */
  _resolvePinAppearance(context) {
    return this.pins.resolveAppearance(context);
  }

  /** Host seam: render one card's attachment pins (card controller). */
  _renderCardPins(el, note, cardData, attachment) {
    return this.pins.renderCardPins(el, note, cardData, attachment);
  }

  /** Host seam: a pin's live/attached world point (link and route controllers). */
  _pinPoint(ref, boxes = null) {
    return this.pins.point(ref, boxes);
  }

  /** Link draw flush seam: keep pin heads aligned with the settled geometry. */
  _syncPinPositions() {
    this.pins.syncPositions();
  }

  /** Link draw flush seam: repaint pin-link nodes after the note links. */
  _drawPinLinks() {
    this.pins.drawPinLinks();
  }

  /** Host seam for legacy endpoint-dot visibility (link controller). */
  _visibleEndpointPin(noteId, anchorId) {
    return this.pins.visibleEndpointPin(noteId, anchorId);
  }

  /** Removable/main split and unique connected-link count for the current pin selection. */
  getPinDeletionPlan() {
    return this.pins.deletionPlan();
  }

  /** Host prompt entry point for Delete/Backspace on a pin selection. */
  requestDeleteSelectedPins() {
    return this.pins.requestDeleteSelected();
  }

  /** Grouped batch delete after the host confirmation. One callback, all refs at once. */
  async deletePins(refs) {
    return this.pins.deletePins(refs);
  }

  /** Host seam: cancel the transient pin gesture (pin controller deletion). */
  _cancelPinInteraction(options) {
    return this.#cancelPinInteraction(options);
  }

  /** Host seam: replace the object selection for a Pins-only click (pin controller). */
  _setSelection(ids, primary = null, labelIds = [], pinRefs = []) {
    return this.#setSelection(ids, primary, labelIds, pinRefs);
  }

  /** Persisted anchor projected onto its card edge. Live pin drags use `pinOverride`. */
  #cardAnchor(noteId, anchorId) {
    if (!validAnchorId(anchorId)) return null;
    const anchors = this.layout.cards?.[noteId]?.anchors;
    const anchor = anchors && Object.hasOwn(anchors, anchorId) ? anchors[anchorId] : null;
    if (!anchor) return null;
    return minorOnEdge(anchor, this._cardBox(noteId));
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

  /** Host seam for a persisted anchor projection (link and route controllers). */
  _cardAnchor(noteId, anchorId) {
    return this.#cardAnchor(noteId, anchorId);
  }

  /** Host seam for a world anchor attachment (link and route controllers). */
  _anchorWorldAttachment(box, anchor) {
    return this.#anchorWorldAttachment(box, anchor);
  }

  /** Host seam for a link endpoint attachment (link controller). */
  _anchorAttachment(noteId, box, anchorId) {
    return this.#anchorAttachment(noteId, box, anchorId);
  }

  _warnLocked() {
    ui.notifications?.warn(t("JN.Lock.LockedAction"));
  }

  /** GM-only force unlock, after the exact confirmation copy. No passphrase is involved. */
  async _confirmUnlock(noteId) {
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
  _requestEdit(id, point = null, options = null) {
    if (this.readOnly) return this._warnReadOnly();
    if (!id) return;
    if (this.#isLocked(id)) return this._warnLocked();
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

  /** One card-box map per geometry pass; callers never rebuild it per link/pin. */
  _boxMap() {
    return this.cards.boxMap();
  }

  /** Measured card box used by links, pins and the viewport fit. */
  _cardBox(id) {
    return this.cards.cardBox(id);
  }

  /** Public measured card box, e.g. for main-pin projection from the app/editor. */
  cardBox(id) {
    return this._cardBox(id);
  }

  /** Full note-link rebuild/update; the link controller owns the SVG and its fast path. */
  _drawLinks() {
    return this.links.drawLinks();
  }


  /**
   * Deselects the link (and with it the right-panel inspector). `restoreFocus` is for Escape:
   * focus goes back to the link's source card or the canvas.
   */
  #closeLinkToolbar({ restoreFocus = false } = {}) {
    const link = this.selectedLinkId ? this.linksById.get(this.selectedLinkId) : null;
    this.selectedLinkId = null;
    this.#syncLinkSelection();
    this._syncFloatingToolbar();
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
    const selected = this.pins.selectionRefs();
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
        if (this.pins.isMainRef(this.hoverPinRef)
            || this.pins.point(this.hoverPinRef)?.movable !== true) {
          ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
        } else {
          this.pins.deleteTargetPin(this.hoverPinRef);
        }
        return true;
      }
      return false;
    }
    const ref = this.pins.deleteRef();
    if (!ref) {
      // A ref left behind by a render/pin removal must not consume the shortcut as a no-op.
      if (this.selectedPinRef || this.hoverPinRef) this.pins.syncSelection();
      return false;
    }
    if (!repeat) {
      // Delete/Backspace is an explicit command: end any click-armed thread first. A permanent
      // main pin still refuses the delete, but must not leave the next pin click interpreted as
      // the second half of a connection instead of a fresh selection.
      this.#cancelPinInteraction();
      if (this.pins.isMainRef(ref) || this.pins.point(ref)?.movable !== true) {
        ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
      } else {
        this.pins.deleteTargetPin(ref);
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
    this._syncFloatingToolbar();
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

  _syncFloatingToolbar() {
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


  /** Fits every card (or the given selection) into the viewport. Delegates to the viewport. */
  fitNotes(ids = null) {
    return this.viewport.fitNotes(ids);
  }

  /** Applies board pattern/theme knobs. Delegates to the viewport controller. */
  setTheme(theme) {
    return this.viewport.setTheme(theme);
  }

  /**
   * Post-transform integration for the viewport controller: repaint the background, refresh
   * zoom-compensated pin chrome, keep the selection toolbar aligned and notify the host.
   */
  _afterViewTransform() {
    this.background.paint();
    this._syncZoomComp();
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
  _syncZoomComp() {
    const k = this.view.k || 1;
    const comp = 1 / k;
    this.root.style.setProperty("--jn-zoom-comp", String(comp));
    this.root.style.setProperty("--jn-main-pin-size", `${PIN_WORLD_SIZE}px`);
    this.root.style.setProperty("--jn-pin-hit-size", `${PIN_SCREEN_HIT_SIZE / k}px`);
    this.pins.syncCanonicalSizes();
    if (this.pinPopover) this.pinPopoverController.reposition(this.pinPopover.anchor);
  }

  _queueZoomComp() {
    if (this.zoomFrame !== null) return;
    const win = this.root.ownerDocument.defaultView;
    if (!win?.requestAnimationFrame) { this._syncZoomComp(); return; }
    this.zoomFrame = win.requestAnimationFrame(() => {
      this.zoomFrame = null;
      this._syncZoomComp();
    });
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
    this.pins.syncSelection();
    this.#syncLinkSelection();
    for (const [id, el] of this.cardEls) el.classList.toggle("selected", this.selectedNoteIds.has(id));
    this._syncFloatingToolbar();
    this._syncFloatingToolbar();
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
    const topLeft = this.viewport.toWorld(left, top);
    const bottomRight = this.viewport.toWorld(right, bottom);
    const x0 = Math.min(topLeft.x, bottomRight.x), x1 = Math.max(topLeft.x, bottomRight.x);
    const y0 = Math.min(topLeft.y, bottomRight.y), y1 = Math.max(topLeft.y, bottomRight.y);
    if (this.selectionMode === "pins") {
      // Pins only: attached pins stay stable refs; owners/labels/links are never added.
      const refs = new Set(drag.additive ? drag.initialPinRefs ?? [] : []);
      for (const pin of this.pinLayer.querySelectorAll("[data-pin-ref]")) {
        const ref = pin.dataset.pinRef;
        if (this.excludeMainPins && this.pins.isMainRef(ref)) continue;
        const point = this.pins.point(ref);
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
      const point = this.pins.point(ref);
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
  // The viewport controller owns the loop. Call sites below use this.viewport.startEdgePan()
  // and this.viewport.stopEdgePan().

  togglePinTool() {
    if (this.readOnly) return this._warnReadOnly();
    // Placement and Pins-only selection have explicit precedence: arming placement ends it.
    this.#leavePinsSelectionMode();
    this.pinTool = !this.pinTool;
    this.root.classList.toggle("jn-placing-pin", this.pinTool);
    this.callbacks.onPinToolChange?.(this.pinTool);
    if (!this.pinTool) this.#cancelPinInteraction();
    // With the tool armed and nothing selected the right panel edits the pen.
    this._syncFloatingToolbar();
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
    this._syncFloatingToolbar();
    return true;
  }


  #hitCanvas(ev) {
    const layers = this.root.ownerDocument.elementsFromPoint?.(ev.clientX, ev.clientY) ?? [ev.target];
    const elements = [...layers, ev.target].filter(element => this.root.contains(element));
    const pin = elements.find(element => element.closest?.("[data-pin-ref]"))?.closest("[data-pin-ref]");
    if (pin) return { ref: pin.dataset.pinRef, noteId: pin.dataset.noteId ?? "", directPin: true };
    const card = elements.find(element => element.closest?.(".jn-card"))?.closest(".jn-card");
    if (!card) {
      const world = this.viewport.toWorld(ev.clientX, ev.clientY);
      for (const [id] of [...this.cardEls].reverse()) {
        const box = this._cardBox(id);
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
    const point = this.viewport.toWorld(ev.clientX, ev.clientY);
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
    this.pins.cancelDragFrame();
    this.viewport.stopEdgePan();
    const ghost = this.pinInteraction.ghost;
    this.pinInteraction = null;
    if (!pending) this.pinOverride = null;
    this.#endLinkPreview();
    if (!pending) {
      ghost?.remove();
      for (const pin of this.root.querySelectorAll("[data-pin-ref]")) pin.style.visibility = "";
    }
    this.links.flushLinkDraw();
  }

  _updatePinInteraction(ev) {
    const state = this.pinInteraction;
    if (!state) return;
    // A pin drag runs while the root transform is fixed. Cache its viewport rect once so a
    // pointermove never forces a fresh layout just to convert client to world coordinates.
    state.rect ??= this.root.getBoundingClientRect();
    const point = this.viewport.toWorld(ev.clientX, ev.clientY, state.rect);
    if (state.mode === "move-owner") {
      const drag = state.groupDrag;
      if (!drag) return;
      drag.moved = Math.max(drag.moved, Math.abs(ev.clientX - drag.sx) + Math.abs(ev.clientY - drag.sy));
      for (const pin of this.root.querySelectorAll("[data-pin-ref]")) {
        if (pin.dataset.pinRef === state.sourceRef) pin.style.visibility = "hidden";
      }
      this.pins.previewGroupDrag(drag, ev);
      return;
    }
    if (state.mode === "thread") {
      const start = this.pins.point(state.sourceRef);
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
      this.pins.scheduleDragPaint();
    }
  }

  #finishPinConnection(ev) {
    const state = this.pinInteraction;
    if (!state || state.mode !== "thread") return;
    const target = this.#hitCanvas(ev).ref;
    if (target && target !== state.sourceRef && this.pins.point(target)) {
      const owner = this.pins.ownerNoteId(target);
      if (owner && this.#isLocked(owner)) {
        this._warnLocked();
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
      if (drag) void this.pins.commitGroupDrag(drag, ev);
      return;
    }
    const point = this.viewport.toWorld(ev.clientX, ev.clientY, state.rect ?? null);
    const noteId = this.#hitCanvas(ev).noteId;
    if (noteId && this.#isLocked(noteId)) {
      this._warnLocked();
      this.#cancelPinInteraction();
      return;
    }
    if (noteId) this.cardSizes.delete(noteId);
    const box = noteId ? this._cardBox(noteId) : null;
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
        this.links.flushLinkDraw();
      }
    }).catch(() => {
      if (this.pendingPinDrop === pending) {
        this.#clearPendingPinDrop();
        this.links.flushLinkDraw();
      }
    });
    setTimeout(() => {
      if (this.pendingPinDrop === pending) {
        this.#clearPendingPinDrop();
        this.links.flushLinkDraw();
      }
    }, 2000);
  }

  toggleLinkTool() {
    if (this.readOnly) return this._warnReadOnly();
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
    this.pins.highlightSnapped(null, null);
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
    const box = this._cardBox(id);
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
    if (!card || !this.pins.pinsOn()) return null;
    const id = card.dataset.id;
    const note = this.notes.find(item => item._id === id);
    if (!note) return null;
    const attachment = resolveAttachment(note);
    const box = this._cardBox(id);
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
    if (!edge || !this.pins.pinsOn()) return null;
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
    const world = this.viewport.toWorld(ev.clientX, ev.clientY);
    const card = this.#linkCardAt(ev);
    const anchorHit = this.#linkAnchorAt(card, world, ev.target.closest?.(".jn-pin"));
    const edge = anchorHit ? null : this.#linkEdgeAt(card, world);
    const reusable = edge ? this.#reusableEdgeAnchor(edge) : null;
    const target = anchorHit ?? reusable ?? (edge && this.pins.pinsOn()
      ? { ...edge, anchor: { kind: "minor", ...edge.point } } : edge);
    const { source, pins } = this.linkPlacement;
    if (target?.id && this.#isLocked(target.id)) {
      this._warnLocked();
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
    const box = this._cardBox(source.id);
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


  /** Live link-tool magnet preview: an existing pin or the proposed new minor point. */
  #updateLinkTargetPreview(ev, world) {
    if (!this.linkPlacement || !this.pinTarget) return;
    const card = this.#linkCardAt(ev);
    const anchorHit = this.#linkAnchorAt(card, world, ev.target.closest?.(".jn-pin"));
    const edge = anchorHit ? null : this.#linkEdgeAt(card, world);
    const reusable = edge ? this.#reusableEdgeAnchor(edge) : null;
    if (!anchorHit && !edge) {
      this.pinTarget.style.display = "none";
      this.pins.highlightSnapped(null, null);
      return;
    }
    const hit = anchorHit ?? reusable ?? edge;
    const worldPoint = anchorHit
      ? anchorWorld(anchorHit.box, anchorHit.anchor)
      : reusable ? anchorWorld(reusable.box, reusable.anchor) : cardPointAnchor(hit.box, hit.point);
    if (!worldPoint) {
      this.pinTarget.style.display = "none";
      this.pins.highlightSnapped(null, null);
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
    this.pins.highlightSnapped(hit.id ?? null, hit.anchorId ?? null);
  }

  _stampColor(color) {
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

  _paintCanonicalStamp(note, el, { legacyStamp = false } = {}) {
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
    const box = this._cardBox(note._id);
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
    if (this.readOnly) return this._warnReadOnly();
    const point = this.viewport.toWorld(clientX, clientY);
    if (editStamp) labelId ??= this.cardEls.get(noteId)?.querySelector(".jn-card-stamps .jn-stamp")?.dataset.stampLabelId;
    const label = this.layout.labels?.[labelId];
    let corner = isStampCorner(label?.corner) ? label.corner : DEFAULT_STAMP_CORNER;
    let color = this._stampColor(label?.color);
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
      this.links.syncMaskState();
    });
    this.root.addEventListener("pointerout", ev => {
      const card = ev.target.closest?.(".jn-card");
      if (!card) return;
      if (ev.relatedTarget && card.contains(ev.relatedTarget)) return;
      if (this.hoverNoteId !== card.dataset.id) return;
      this.hoverNoteId = null;
      this.links.syncMaskState();
    });
    this.root.addEventListener("focusin", ev => {
      if (!ev.target.matches?.("input, textarea")) return;
      const card = ev.target.closest?.(".jn-card");
      if (!card) return;
      this.focusedNoteId = card.dataset.id;
      this.links.syncMaskState();
    });
    this.root.addEventListener("focusout", ev => {
      if (!ev.target.matches?.("input, textarea")) return;
      const card = ev.target.closest?.(".jn-card");
      if (!card) return;
      if (ev.relatedTarget && card.contains(ev.relatedTarget)) return;
      if (this.focusedNoteId === card.dataset.id) this.focusedNoteId = null;
      this.links.syncMaskState();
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
      if (this.readOnly) return this._warnReadOnly();
      if (this.#isLocked(noteId)) return this._warnLocked();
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
        this.routes.closeRouteChooser({ restoreFocus: true });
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
        this.pins.setSelected(null);
        return;
      }
      if (ev.key === "Escape" && (this.selectedPinRef || this.selectedPinRefs.size)) {
        ev.preventDefault();
        ev.stopPropagation();
        this.pins.clearSelection();
        return;
      }
      if (ev.key === "Enter" && this.selectedNoteId
          && !ev.target.closest("input, textarea, select, [contenteditable]")) {
        ev.preventDefault();
        ev.stopPropagation();
        this._requestEdit(this.selectedNoteId, null);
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
      this.viewport.zoomAt(ev.clientX, ev.clientY, this.view.k * Math.exp(-ev.deltaY * 0.0015));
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
          this.pins.setSelected(null);
          // A press elsewhere ends hover ownership even when no pointermove follows it.
          this.hoverPinRef = null;
        }
        const hit = this.#hitCanvas(ev);
        // The pressed pin is the current target immediately, without waiting for pointermove.
        // This also holds while a click-armed thread is waiting for its second endpoint, so a
        // click that completes a connection still leaves that clicked pin selected.
        if (hit.directPin) {
          this.hoverPinRef = hit.ref;
          if (!this.readOnly && this.selectionMode !== "pins") this.pins.setSelected(hit.ref);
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
            if (this.pins.ownerNoteId(state.sourceRef)) {
              const selected = this.pins.selectionRefs();
              const refs = selected.includes(state.sourceRef) ? selected : [state.sourceRef];
              state.groupDrag = {
                ref: state.sourceRef,
                sx: ev.clientX,
                sy: ev.clientY,
                moved: 0,
                ...this.pins.groupOrigins(refs)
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
          if (this.excludeMainPins && this.pins.isMainRef(hit.ref)) return;
          this.root.focus({ preventScroll: true });
          this.#markPinGesture();
          lastBoardClick = null;
          drag = this.pins.selectionDrag(hit.ref, ev);
          return;
        }
        if (hit.directPin && !this.readOnly) {
          ev.preventDefault();
          ev.stopPropagation();
          if (hit.noteId && this.#isLocked(hit.noteId)) {
            this._warnLocked();
            return;
          }
          this.root.focus({ preventScroll: true });
          this.#markPinGesture();
          lastBoardClick = null;
          this.pinInteraction = { mode: "thread", sourceRef: hit.ref,
            movable: !!this.pins.point(hit.ref)?.movable, firstAt: Date.now(),
            press: { sx: ev.clientX, sy: ev.clientY, moved: 0 } };
          this.#startLinkPreview();
          this._updatePinInteraction(ev);
          return;
        }
        if (this.pinTool && !this.readOnly
            && !ev.target.closest(".jn-link-hit, .jn-pin-link-hit")) {
          ev.preventDefault();
          ev.stopPropagation();
          if (hit.noteId && this.#isLocked(hit.noteId)) {
            this._warnLocked();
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
        this.routes.clearRouteDrop();
        lastBoardClick = null;
        drag = {
          type: "selection", sx: ev.clientX, sy: ev.clientY, moved: 0,
          additive: ev.ctrlKey || ev.metaKey, initialIds: [], initialLabelIds: [],
          initialPinRefs: this.pins.selectionRefs()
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
      this.routes.clearRouteDrop();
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
        if (this.links.linkLocked(this.linksById.get(id))) {
          this._warnLocked();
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
        const box = this._cardBox(id);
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
          this._warnLocked();
          drag = { type: "locked", moved: 0 };
          return;
        }
        const origins = new Map(selected.map(noteId => {
          const box = this._cardBox(noteId);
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
          this.pins.syncSelection();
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
          const point = this.pins.point(ref);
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
        if (this.links.linkLocked(this.linksById.get(id))) {
          this._warnLocked();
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
      if (this.pinInteraction) this.viewport.startEdgePan();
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
        this._updatePinInteraction(ev);
        return;
      }
      const pointedPin = this.root.ownerDocument.elementFromPoint?.(ev.clientX, ev.clientY)
        ?.closest?.("[data-pin-ref]") ?? ev.target.closest?.("[data-pin-ref]");
      this.hoverPinRef = pointedPin?.dataset.pinRef ?? null;
      if (this.linkPlacement) {
        const world = this.viewport.toWorld(ev.clientX, ev.clientY);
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
        this.links.queueLinkDraw();
      } else if (drag.type === "pin-selection") {
        if (drag.moved > DRAG_THRESHOLD) this.pins.previewGroupDrag(drag, ev);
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
        this.links.queueLinkDraw();
        this.routes.updateRouteDropTarget(drag, ev, DRAG_THRESHOLD);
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
          const boxes = this._boxMap();
          this.links.rebuildThreadMask(boxes);
        }
        this.links.paintThread(drag.id, thread);
      } else if (drag.type === "link" && !drag.readOnly && drag.moved > DRAG_THRESHOLD) {
        const thread = this.threads.get(drag.id);
        if (!thread) return;
        this.movingThreads.delete(drag.id);
        thread.motion.pull(drag.x + dx / this.view.k, drag.y + dy / this.view.k,
          Math.hypot(thread.end.x - thread.start.x, thread.end.y - thread.start.y));
        this.links.paintThread(drag.id, thread);
      } else if (drag.type === "pan" && drag.moved > DRAG_THRESHOLD) {
        this.viewUserInitiated = true;
        this.view.x = drag.vx + dx;
        this.view.y = drag.vy + dy;
        this.viewport.applyTransform();
        this._syncFloatingToolbar();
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
          else this._updatePinInteraction(ev);
        } else if (press.moved > DRAG_THRESHOLD || press.finish) this.#finishPinConnection(ev);
        else {
          // A plain first click arms the thread. Selection feedback already happened on press;
          // the on-pin appearance popover deliberately never opens from a tap.
          this._updatePinInteraction(ev);
        }
        return;
      }
      if (!drag) return;
      const wasClick = drag.moved <= DRAG_THRESHOLD;
      if ((drag.type === "card" || drag.type === "resize") && !wasClick) this.links.flushLinkDraw();

      if (drag.type === "place-pin") {
        if (wasClick && ev.type === "pointerup") {
          const point = this.viewport.toWorld(ev.clientX, ev.clientY);
          // Prefer the note under the original press. Re-hit-testing on pointerup can land on a
          // neighbouring/overlapping card or a pin and make the same edge click materialize on a
          // different note's middle. Re-measure that note first: a stale size cache turns an edge
          // click into a normalized middle coordinate.
          const noteId = drag.noteId || this.#hitCanvas(ev).noteId;
          if (noteId) this.cardSizes.delete(noteId);
          const box = noteId ? this._cardBox(noteId) : null;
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
          this.links.flushLinkDraw();
        }
      } else if (drag.type === "pin-selection") {
        if (wasClick) this.pins.applyClick(drag.ref, drag.additive);
        else void this.pins.commitGroupDrag(drag, ev);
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
              this.links.flushLinkDraw();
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
              this.links.flushLinkDraw();
            });
          }
          // The note move is committed exactly as before. Only after that does an explicit
          // drop chooser appear; without a confirmed choice, route topology is never touched.
          // A cancelled pointer (pointercancel/lost capture) must drop the route highlight and
          // preview instead of leaving a stale target behind.
          if (ev.type === "pointerup") {
            this.routes.updateRouteDropTarget(drag, ev, DRAG_THRESHOLD);
            if (this.routeDrop && drag.ids.length === 1
                && typeof this.callbacks.onRouteNoteOnLink === "function") {
              this.routes.openRouteChooser({
                linkId: this.routeDrop.linkId, noteId: drag.id,
                clientX: ev.clientX, clientY: ev.clientY
              });
            }
          } else {
            this.routes.clearRouteDrop();
          }
        }
      } else if (drag.type === "resize" && !wasClick) {
        if (this.#isLocked(drag.id)) {
          this.manualPreviewIds.delete(drag.id);
          this._warnLocked();
          this.cardSizes.delete(drag.id);
          this.links.flushLinkDraw();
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
            this.links.paintThread(drag.id, thread);
          } else {
            this.movingThreads.add(drag.id);
            this.links.requestThreadFrame();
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
          this._syncFloatingToolbar();
        } else {
          this.#highlightLabels([]);
          this.lastLinkClick = { id: drag.id, at: now };
          this.selectedLinkId = drag.id;
          this.selectedNoteId = null;
          this.selectedNoteIds.clear();
          for (const el of this.cardEls.values()) el.classList.remove("selected");
          this.#syncLinkSelection();
          this.callbacks.onSelectNote(null);
          this._syncFloatingToolbar();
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
      if (ev.type !== "pointerup") this.routes.clearRouteDrop();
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
        if (this.readOnly) return this._warnReadOnly();
        const id = targetCard?.dataset.id;
        if (!id) return;
        if (this.#isLocked(id)) return this._warnLocked();
        this.sizing.previewAutomatic([id]);
        this.callbacks.onAutoSize?.([id]);
        return;
      }
      if (targetCard) {
        if (this.readOnly) return this._warnReadOnly();
        if (this.#isLocked(targetCard.dataset.id)) return this._warnLocked();
        ev.preventDefault();
        this._requestEdit(targetCard.dataset.id, { clientX: ev.clientX, clientY: ev.clientY });
        return;
      }
      this.#openBoardMenu(ev, layers);
    });
  }

  addLabelButton() {
    if (this.readOnly) return this._warnReadOnly();
    const rect = this.root.getBoundingClientRect();
    const { x, y } = this.viewport.toWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
    this.callbacks.onAddLabelAt(x, y);
  }

  /** Coalesces any external sizing/geometry invalidation into one animation-frame pass. */
  scheduleGeometry() {
    this.links.queueLinkDraw();
  }

  /** World-space top-left for a new card centered in the current viewport. */
  newCardPosition(width = 220, height = AUTO_MIN_HEIGHT) {
    const rect = this.root.getBoundingClientRect();
    const center = this.viewport.toWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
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
    return this.pins.selectionRefs();
  }

  /** Free board pins only, for callers that move pins independently of their owners. */
  getSelectedFreePinRefs() {
    return this.pins.selectionRefs().filter(ref =>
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
    const box = el ? this._cardBox(noteId) : null;
    const w = box?.w || 220, h = box?.h || AUTO_MIN_HEIGHT;
    const rect = this.root.getBoundingClientRect();
    this.viewUserInitiated = true;
    this.view.x = rect.width / 2 - (card.x + w / 2) * this.view.k;
    this.view.y = rect.height / 2 - (card.y + h / 2) * this.view.k;
    this.viewport.applyTransform();
    this.#setSelection([noteId], noteId);
  }
}
