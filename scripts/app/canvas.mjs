import VisualBoardLayer from "./visual-board-layer.mjs";
import { applyVisualStyle } from "./visual-style.mjs";
import {createLayerController} from './canvas/layers.mjs';
import { anchorWorld, minorOnEdge, validAnchorId } from "../anchors.mjs";
import { normalizePen } from "../link-pen.mjs";
import PatchNotesPanel from "./patch-notes.mjs";
import { t } from "../i18n.mjs";
import { stampUrl } from "../stamps.mjs";
import { getNoteEditor, noteIsLocked } from "../edit-session.mjs";
import { requestEditReply } from "../socket.mjs";
import { AUTO_MIN_HEIGHT, createDomMeasure } from "../sizing/measure.mjs";
import { createBackgroundController } from "./canvas/background.mjs";
import { createContextMenuController } from "./canvas/context-menu.mjs";
import { createCardController } from "./canvas/cards.mjs";
import { createLinkController } from "./canvas/links.mjs";
import { createRightInspector } from "./canvas/right-inspector.mjs";
import { createInspectorController } from "./canvas/inspector.mjs";
import { createPinPopoverController } from "./canvas/pin-popover.mjs";
import { createPinController, PIN_APPEARANCE_STYLE, PIN_SCREEN_HIT_SIZE, PIN_WORLD_SIZE } from "./canvas/pins.mjs";
import { createRouteController } from "./canvas/routes.mjs";
import { createSelectionController } from "./canvas/selection.mjs";
import { createSizingController } from "./canvas/sizing.mjs";
import { createStampController } from "./canvas/stamps.mjs";
import { createViewportController } from "./canvas/viewport.mjs";
import { createDeskCamera } from "./canvas/desk-camera.mjs";
import { createCameraTravel } from "./canvas/camera-travel.mjs";
import { createInputController } from "./canvas/input.mjs";
import { createSelectionBar } from "./selection-bar.mjs";
import { flushAmberThreads } from "../appearance/render/amber-art.mjs";

let canvasSequence = 0;
let threadMaskSequence = 0;

function sameKeySet(keys, previous) {
  if (keys.length !== previous.size) return false;
  for (const key of keys) if (!previous.has(key)) return false;
  return true;
}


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
    this.threadMaskId = `jn-thread-mask-${++threadMaskSequence}`;
    this.view = { x: 0, y: 0, k: 1 };
    this.hasCentered = false;
    this.viewUserInitiated = false;
    this.notes = [];
    this.notesById = new Map();
    this.layout = { cards: {}, labels: {}, viewport: null };
    this.boardMapSignature = null;
    this.hasRenderedOnce = false;
    // Notes that arrived a document-hook before their layout card. They stay unrendered until
    // the card exists so a new note cannot flash at the world origin and then jump.
    this.deferredCardNotes = new Set();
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
    this.linkGeometryKeys = null;
    // Set by an authoritative document update until the link/pin graph is rebuilt for it.
    // A queued geometry-only frame must never treat the previous graph as current.
    this.linkStructureDirty = false;
    this.linkCosmeticsCache = new WeakMap();
    this.linkGroupEls = new Map();
    this.linkHitEls = new Map();
    this.maskShapeEls = new Map();
    this.maskShapePoints = new Map();
    this.pinDrag = null;
    this.pinTool = false;
    this.notePlacement = false;
    this.notePlacementBlankNoteId = null;
    this.pinInteraction = null;
    this.lastPinGestureAt = 0;
    this.selectedPinRef = null;
    this.selectedPinRefs = new Set();
    // Pins-only selection is a viewer mode; attached pins stay stable pin refs instead of
    // selecting their owning note. All mode preserves the historical note-owned selection.
    this.selectionMode = "all";
    this.excludeMainPins = false;
    this.selectBoardsOnly = false;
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
    // Membership snapshot for validating narrow position-only update hints without re-keying cards.
    this.layoutMembershipSnapshot = null;
    this.boxMapCache = null;
    // Frozen per-pass box snapshot while refreshGeometry runs. Link/pin code invalidates
    // boxMapCache mid-pass; this keeps the settled geometry from being rebuilt twice.
    this.geometryBoxes = null;
    // Last settled geometry/pin points, used to turn a full-board refresh into work that is
    // proportional to the cards and free pins that actually changed.
    this.geometryBoxesSnapshot = new Map();
    this.pinPointSnapshot = new Map();
    this.lastAppliedView = null;
    this._zoomCompViewK = null;
    this.lastAppliedConnection = null;
    this.autoSizes = new Map();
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
    this.selectedLinkIds = new Set();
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
    // Thread fade is a delayed hover/class toggle on the existing mask silhouettes: only
    // links crossing an active note receive the mask, and paths/SVG nodes stay in place.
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
        <svg class="jn-link-hits jn-pin-link-hits" aria-hidden="true"></svg>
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
    this.visualBoards = new VisualBoardLayer(this);
    this.svg = this.root.querySelector(".jn-links");
    this.pinLinksSvg = this.root.querySelector(".jn-pin-links");
    this.pinLayer = this.root.querySelector(".jn-pin-layer");
    this.linkHits = this.root.querySelector(".jn-link-hits");
    this.pinLinkHits = this.root.querySelector(".jn-pin-link-hits");
    this.selectionBox = this.root.querySelector(".jn-selection-box");
    this.contextMenu = this.root.querySelector(".jn-context-menu");
    this.linkPlacementHint = this.root.querySelector(".jn-link-placement-hint");
    this.floatingToolbar = this.root.querySelector(".jn-floating-toolbar");
    this.floatingPopover = this.root.querySelector(".jn-floating-popover");
    this.pinPopoverElement = this.root.querySelector(".jn-pin-popover");
    this.pinSelectionStatus = this.root.querySelector(".jn-pin-selection-status");
    this.floatingPopoverId = `jn-floating-popover-${++canvasSequence}`;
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
    this.measure = callbacks?.measure ?? createDomMeasure({
      document: this.root.ownerDocument,
      fontRevision: () => this.fontVersion,
      imageRevision: () => this.imageVersion
    });
    this.patchNotes = new PatchNotesPanel();
    this.patchNotes.appendTo(this.root);
    this.editingNoteId = null;
    this.layers = createLayerController(this);
    this.selectionBar = createSelectionBar({
      t,
      onEdit: id => this._requestEdit(id, null),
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
      onAddImage: ids => this.callbacks.onAddImage?.(ids),
      onHistory: id => this.callbacks.onHistory?.(id),
      onSend: (id, trigger) => this.callbacks.onSendNote?.(id, trigger),
      onCopy: ids => this.callbacks.onCopyNotes?.(ids),
      onDelete: ids => this.callbacks.onDeleteNotes?.(ids),
      onLocked: () => ui.notifications?.warn(t("JN.Selection.LockedGroup")),
      layerController: this.layers,
      onPopoverChange: state => this._selectionBarPopoverChange(state)
    });
    this.root.appendChild(this.selectionBar.element);
    // The outer inspector reserves the history row; inner toolbars must not add that offset again.
    for (const toolbar of [this.selectionBar.element, this.floatingToolbar]) {
      toolbar.style.setProperty("top", "auto", "important");
    }

    this.viewport = createViewportController(this);
    this.deskCamera = createDeskCamera(this);
    this.cameraTravel = createCameraTravel(this);
    this.background = createBackgroundController(this);
    this.cards = createCardController(this);
    this.sizing = createSizingController(this);
    this.routes = createRouteController(this);
    this.links = createLinkController(this);
    this.pins = createPinController(this);
    this.pinPopoverController = createPinPopoverController(this);
    this.selection = createSelectionController(this);
    this.inspector = createInspectorController(this);
    this.rightInspector = createRightInspector(this);
    this.stamps = createStampController(this);
    this.contextMenuController = createContextMenuController(this);
    this.input = createInputController(this);

    this.input.bind();
    this.sizing.bind();
  }

  /**
   * Connects or disconnects the canonical appearance paint path. Delegates to the background
   * controller, which owns the facade-adjacent paint/cache lifecycle.
   */
  setAppearance(appearance = null, backgroundResolved = null) {
    applyVisualStyle(this.root);
    return this.background.setAppearance(appearance, backgroundResolved);
  }

  /**
   * Viewer selection mode. "pins" makes every pin (attached or free) its own selectable object;
   * "all" keeps the historical behavior where an attached pin selects its owner note.
   * Entering Pins only ends placement gestures and clears incompatible object selections.
   */
  setSelectionMode({ mode, excludeMainPins, selectBoardsOnly } = {}) {
    const next = ["all", "notes", "pins", "links"].includes(mode) ? mode : "all";
    const changed = next !== this.selectionMode;
    const boardsOnly = selectBoardsOnly === true;
    const boardsChanged = boardsOnly !== this.selectBoardsOnly;
    this.selectionMode = next;
    this.selectBoardsOnly = boardsOnly;
    this.excludeMainPins = next === "pins" && !boardsOnly ? !!excludeMainPins : false;
    if (changed) {
      if (next === "pins") this.input.enterPinsSelectionMode();
      else this.pins.clearSelection();
    } else if (next === "pins" && this.excludeMainPins) {
      // The viewer just excluded mains while some were selected; drop only those refs.
      const refs = this.pins.selectionRefs().filter(ref => !this.pins.isMainRef(ref));
      this.pins.setSelection(refs, refs[0] ?? null);
    }
    if (boardsOnly && (changed || boardsChanged)) {
      this.input?.cancelPinInteraction?.();
      this.routes?.clearRouteDrop?.();
      this.selection.setSelection([], null, [], [], []);
    }
    this.pins.syncSelection();
    this._syncFloatingToolbar();
    return this;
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
    const card = paper.closest?.(".jn-card");
    if (!rendererPaper) {
      card?.style.removeProperty('filter');
      for (const property of ["--jn-note-ink", "--jn-paper-ink", "--jn-paper-ink-soft"]) {
        card?.style.removeProperty(property);
      }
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
    if (card && rendererPaper.dataset.jnAppearanceShadow) {
      if (rendererPaper.dataset.jnAppearanceShadowScope === "paper") {
        card.style.filter = "";
      } else {
        card.style.filter = rendererPaper.dataset.jnAppearanceShadow;
        paper.style.boxShadow = "none";
      }
    }
    if (!cardRotation && tilt && card) {
      // Rotate the root, not the paper: selection outline, hit area and resize
      // handle must keep sharing the visible paper rectangle.
      card.style.setProperty("--jn-note-rotation", `${tilt[1]}deg`);
    }
    paper.style.removeProperty("transform");
    if (card) {
      // The in-place source is a sibling of the paper, so mirror the canonical ink/font
      // custom properties onto the card root. The open editor then inherits the chosen
      // theme while its textarea/selection/IME stay untouched.
      const ink = paper.style.getPropertyValue("--jn-note-ink").trim();
      const paperInk = paper.style.getPropertyValue("--jn-paper-ink").trim() || ink;
      const softInk = paper.style.getPropertyValue("--jn-paper-ink-soft").trim() || paperInk;
      const font = paper.style.getPropertyValue("--jn-note-font").trim();
      for (const [property, value] of [
        ["--jn-note-ink", ink],
        ["--jn-paper-ink", paperInk],
        ["--jn-paper-ink-soft", softInk],
        ["--jn-note-font", font]
      ]) {
        if (value) card.style.setProperty(property, value);
        else card.style.removeProperty(property);
      }
    }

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


  /** Host seam for the link controller's canonical link look. */
  _resolveLinkAppearance(context) {
    return this.inspector.resolveLinkAppearance(context);
  }


  /** Host seam for the link controller's markup placeholder. */
  _canonicalHostMarkup(appearance, strokes) {
    return this.inspector.canonicalHostMarkup(appearance, strokes);
  }

  /** Host seam for the link controller's canonical stroke mount. */
  _mountCanonicalLink(host, appearance, path, start, end, options = {}) {
    return this.inspector.mountCanonicalLink(host, appearance, path, start, end, options);
  }


  /** Re-render one note's card (preview/lease changes) without touching the rest of the board. */
  refreshNote(noteId) {
    const note = this.notesById.get(noteId);
    if (!note || !this.cardEls.has(noteId)) return false;
    const el = this.cardEls.get(noteId);
    const stamp = el.querySelector(":scope > .jn-card-stamps > .jn-stamp");
    const width = this.root.clientWidth > 0 ? this.root.clientWidth : null;
    // Store the same key inputs the full update path uses. Omitting attached pins/labels here
    // makes every later document update see a key mismatch and needlessly re-render the card.
    const pinsByNote = new Map();
    const labelsByNote = new Map();
    for (const [id, pin] of Object.entries(this.layout.pins ?? {})) {
      if (pin?.noteId !== noteId) continue;
      if (!pinsByNote.has(noteId)) pinsByNote.set(noteId, []);
      pinsByNote.get(noteId).push([id, pin]);
    }
    for (const [id, label] of Object.entries(this.layout.labels ?? {})) {
      if (label?.noteId !== noteId) continue;
      if (!labelsByNote.has(noteId)) labelsByNote.set(noteId, []);
      labelsByNote.get(noteId).push([id, label]);
    }
    this.cards.renderCard(note, stamp ?? null, width);
    this.layers.sync();
    this.cardRenderKeys.set(noteId,
      this.cards.cardRenderKey(note, stamp ?? null, width, pinsByNote, labelsByNote));
    this.selection.syncSelectionBar();
    this.pins.syncSelection();
    this.refreshGeometry();
    return true;
  }

  /** Applies a clamped pan/zoom view and notifies the host. Delegates to the viewport controller. */
  setView(view = {}, options = {}) {
    return this.viewport.setView(view, options);
  }

  /**
   * A narrow hint is only trusted on an already-settled board with unchanged note/layout
   * membership and rendered cards. Anything stale or uncertain returns null for the full loop.
   */
  #resolveDirtyCardIds(dirtyCardIds, { notes, layout, firstRender, deferGeometry, previewReset, dimMatch }) {
    if (dirtyCardIds === null || dirtyCardIds === undefined) return null;
    if (firstRender || deferGeometry || dimMatch || !this.hasRenderedOnce) return null;
    const source = dirtyCardIds instanceof Set ? [...dirtyCardIds]
      : Array.isArray(dirtyCardIds) ? dirtyCardIds : null;
    if (!source || !source.length) return null;
    if (previewReset.size || this.unmeasuredCards.size) return null;
    if (!this.layoutMembershipSnapshot) return null;
    if (!Array.isArray(notes) || !notes.length) return null;
    const hint = new Set();
    for (const id of source) {
      if (typeof id !== "string" || !id || hint.has(id)) return null;
      hint.add(id);
    }
    if (notes.length !== this.notesById.size) return null;
    const nextNoteIds = new Set();
    for (const note of notes) {
      const id = note?._id;
      if (typeof id !== "string" || !id || nextNoteIds.has(id)) return null;
      if (!this.notesById.has(id) || this.deferredCardNotes.has(id)) return null;
      if (!this.cardEls.has(id) || !this.cardRenderKeys.has(id)) return null;
      nextNoteIds.add(id);
    }
    for (const id of this.notesById.keys()) if (!nextNoteIds.has(id)) return null;
    if (this.cardRenderKeys.size !== this.cardEls.size) return null;
    const cards = layout?.cards ?? {};
    const pins = layout?.pins ?? {};
    const labels = layout?.labels ?? {};
    if (!sameKeySet(Object.keys(cards), this.layoutMembershipSnapshot.cards)
        || !sameKeySet(Object.keys(pins), this.layoutMembershipSnapshot.pins)
        || !sameKeySet(Object.keys(labels), this.layoutMembershipSnapshot.labels)) return null;
    for (const id of hint) {
      if (!nextNoteIds.has(id) || !Object.hasOwn(cards, id)) return null;
      if (!this.cardEls.has(id) || !this.cardRenderKeys.has(id)) return null;
    }
    return hint;
  }

  update(notes, layout, { dimMatch, deferGeometry = false, dirtyCardIds = null } = {}) {
    this.boxMapCache = null;
    this.geometryBoxes = null;
    this.linkStructureDirty = true;
    // A document update is authoritative: drop local-only Auto/manual previews. If the write
    // landed, the layout card now says auto/manual; if it failed, the card's sizing is restored.
    const previewReset = new Set([...this.autoPreviewIds, ...this.manualPreviewIds]);
    if (this.autoPreviewIds.size) this.autoPreviewIds.clear();
    if (this.manualPreviewIds.size) this.manualPreviewIds.clear();
    const previouslyKnown = new Set(this.notesById.keys());
    const firstRender = !this.hasRenderedOnce;
    const nextLayout = layout ?? { cards: {}, labels: {} };
    const targetedCardIds = this.#resolveDirtyCardIds(dirtyCardIds, {
      notes, layout: nextLayout, firstRender, deferGeometry, previewReset, dimMatch
    });
    this.notes = notes;
    this.notesById = new Map(notes.map(note => [note._id, note]));
    this.layout = nextLayout;
    const boardMapSignature = JSON.stringify(this.listBoardRects().map(board => [
      board.id, board.name, board.rect.x, board.rect.y, board.rect.w, board.rect.h
    ]));
    const boardMapChanged = this.boardMapSignature !== null
      && boardMapSignature !== this.boardMapSignature;
    this.boardMapSignature = boardMapSignature;
    this.visualBoards.update();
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
          && Math.abs(savedPin.y - pending.y) < 1e-9) this.input.clearPendingPinDrop();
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
    const batchedCards = typeof this.cards.beginBatch === "function";
    if (batchedCards) this.cards.beginBatch();
    try {
      for (const note of notes) {
        // A newly created page can arrive one document-hook before its layout card. Rendering it
        // with the fallback x/y would flash the note at the world origin and then jump; defer only
        // notes that first appear after the canvas has rendered, and keep existing/legacy notes
        // that have no card on their historical fallback path.
        if (!this.layout.cards?.[note._id]) {
          if (!firstRender && !previouslyKnown.has(note._id)) this.deferredCardNotes.add(note._id);
          if (this.deferredCardNotes.has(note._id)) continue;
        } else {
          this.deferredCardNotes.delete(note._id);
        }
        seenCards.add(note._id);
        // Confirmed position-only updates only need the expensive key/render work for moved cards.
        if (targetedCardIds && !targetedCardIds.has(note._id)) continue;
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
    } finally {
      if (batchedCards) this.cards.endBatch();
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
        this.sizingDirty.delete(id);
        this.autoPreviewIds.delete(id);
        this.manualPreviewIds.delete(id);
      }
    }
    for (const id of [...this.deferredCardNotes]) {
      if (!this.notesById.has(id)) this.deferredCardNotes.delete(id);
    }
    for (const pin of this.pinLayer.querySelectorAll("[data-anchor-id]")) {
      if (!seenCards.has(pin.dataset.noteId)) pin.remove();
    }
    this.layers.sync();
    this.pins.renderBoardPins();
    this.pins.syncSelection();
    this.pinPopoverController.sync();

    // Free labels are layout-owned elements, not card children. They were stored but never
    // rendered by the card pass, so render them here and mark them seen for cleanup.
    for (const [id, data] of Object.entries(this.layout.labels ?? {})) {
      if (data?.noteId) continue;
      this.cards.renderLabel(id, data);
      seenLabels.add(id);
    }

    for (const [id, el] of [...this.labelEls]) {
      if (!seenLabels.has(id)) { el.remove(); this.labelEls.delete(id); }
    }
    if (this.linkPlacement?.nodes?.some(node => node.kind === "note" && !this.cardEls.has(node.noteId))
        || this.linkPlacement?.source && !this.cardEls.has(this.linkPlacement.source.noteId ?? "")) {
      this.cancelLinkThread?.();
    }
    const chooserTarget = this.routeChooserTarget;
    if (chooserTarget && (!this.cardEls.has(chooserTarget.noteId)
        || !this.linksById.has(chooserTarget.linkId))) {
      this.routes.closeRouteChooser();
    }

    if (!deferGeometry) this.refreshGeometry();
    else {
      for (const id of this.cardEls.keys()) this.unmeasuredCards.add(id);
      this._syncFloatingToolbar();
    }
    this.layoutMembershipSnapshot = {
      cards: new Set(Object.keys(this.layout.cards ?? {})),
      pins: new Set(Object.keys(this.layout.pins ?? {})),
      labels: new Set(Object.keys(this.layout.labels ?? {}))
    };
    this.hasRenderedOnce = true;
    this.cameraTravel?.revalidate?.();
    if (boardMapChanged && typeof this.root.dispatchEvent === "function") {
      try {
        const view = this.root.ownerDocument?.defaultView;
        const EventCtor = view?.CustomEvent ?? globalThis.CustomEvent;
        if (typeof EventCtor === "function") {
          this.root.dispatchEvent(new EventCtor("journalinatorboardschange", { bubbles: true }));
        }
      } catch { /* board map refresh is best-effort */ }
    }
    return targetedCardIds !== null;
  }

  refreshGeometry(options = {}) {
    const geometryOnly = options?.geometryOnly === true;
    const liveCardDrag = geometryOnly && this.input?.isDraggingCard?.() === true;
    this.input?.flushResizePreview?.();
    this.boxMapCache = null;
    // A deferred render (the app builds the canvas detached, then reconnects it) must measure
    // the finished cards on the connected pass. Do not let a detached fallback or a stale cache
    // position pins after remount, even when an existing ResizeObserver sees no size change.
    if (this.unmeasuredCards.size) {
      for (const id of this.unmeasuredCards) this.cardSizes.delete(id);
    }
    // Size/position every dirty card before pins and threads read the boxes, so the whole
    // board uses one coherent geometry pass. Live drags have nothing to size and must not read
    // clientWidth after their style writes.
    if (this.sizingDirty.size) {
      const width = this.root.clientWidth;
      this.sizing.applyGeometry(width > 0 ? width : null);
    }
    this.visualBoards.paintMoves();
    // Opening framing runs after card measurement so a board fit includes overhanging paper.
    // It only runs while !hasCentered: rerenders, peer updates and later user movement keep the
    // active camera exactly where it is. A live card drag frame is not an opening framing pass.
    if (!this.hasCentered && !liveCardDrag) this.deskCamera.ensureInitialFrame();
    const applied = this.lastAppliedView;
    const connectionChanged = this.lastAppliedConnection !== this.root.isConnected;
    if (!applied || connectionChanged
        || applied.x !== this.view.x || applied.y !== this.view.y || applied.k !== this.view.k) {
      this.viewport.applyTransform();
    } else if (!liveCardDrag) {
      // A same-size shell remount can detach/reconnect without changing the applied view.
      // Recheck board visibility so work created or resized during the detached update is
      // acquired, while the artwork key cache keeps repeated geometry frames free of raster work.
      // A live card drag does not change camera/viewport visibility.
      this.visualBoards.refreshVisibility();
    }
    try {
      // Freeze the settled boxes once. The link/pin controllers still invalidate boxMapCache
      // between their sub-steps; within this pass they read the same snapshot instead of
      // rebuilding a second full card-box map.
      this.geometryBoxes = this.cards.boxMap();
      const dirtyCards = this.#dirtyGeometryCards(this.geometryBoxes);
      const pinSnapshot = this.pins.pointSnapshot(this.geometryBoxes);
      const dirtyPins = this.pins.dirtyPinRefs(this.geometryBoxes, this.pinPointSnapshot, pinSnapshot);
      this.links.flushLinkDraw({
        dirtyCards, dirtyPins, previousBoxes: this.geometryBoxesSnapshot,
        geometryOnly, syncToolbar: !geometryOnly
      });
      this.geometryBoxesSnapshot = new Map(
        [...this.geometryBoxes].map(([id, box]) => [id, { ...box }])
      );
      this.pinPointSnapshot = pinSnapshot;
    } finally {
      this.geometryBoxes = null;
    }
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

  /** Cards whose settled box changed since the previous geometry pass (or appeared/left). */
  #dirtyGeometryCards(boxes) {
    const dirty = new Set();
    const previous = this.geometryBoxesSnapshot;
    for (const [id, box] of boxes) {
      const before = previous.get(id);
      if (!before || before.x !== box.x || before.y !== box.y
          || before.w !== box.w || before.h !== box.h
          || (before.rotation ?? 0) !== (box.rotation ?? 0)) {
        dirty.add(id);
      }
    }
    for (const id of previous.keys()) if (!boxes.has(id)) dirty.add(id);
    return dirty;
  }

  /**
   * Screen-space overlays stay inside the canvas when the app window or canvas root resizes.
   * Both listeners belong to the canvas instance and are removed in disconnectGeometry().
   */
  #bindGeometryResize() {
    const view = this.root.ownerDocument.defaultView;
    if (view && !this.windowResize) {
      this.windowResize = () => {
        this.viewport.invalidate?.();
        if (!this.hasCentered) this.deskCamera.ensureInitialFrame();
        this.#repositionFloatingPopoverOnResize();
        this.background.paint();
      };
      view.addEventListener("resize", this.windowResize);
    }
    if (!this.rootResizeObserver && typeof ResizeObserver === "function") {
      this.rootResizeObserver = new ResizeObserver(entries => {
        const rect = entries[0]?.contentRect;
        const measured = Number(rect?.width) > 0 && Number(rect?.height) > 0
          ? rect
          : this.viewport.measure?.();
        this.viewport.invalidate?.();
        this.visualBoards.setViewportSize(measured);
        if (!this.hasCentered) this.deskCamera.ensureInitialFrame();
        this.cameraTravel?.viewportResized?.(measured);
        this.#repositionFloatingPopoverOnResize();
        const known = Number(measured?.width) > 0 && Number(measured?.height) > 0
          ? { width: Number(measured.width), height: Number(measured.height) }
          : null;
        this.background.paint(known);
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
    this.selection.syncSelectionBar();
    if (this.floatingPopover.hidden) return;
    const anchor = this.floatingPopoverAnchor;
    const rootRect = this.root.getBoundingClientRect();
    if (!anchor?.isConnected || !this.root.isConnected
        || rootRect.width <= 0 || rootRect.height <= 0) {
      this.inspector.closePopover();
      return;
    }
    this.inspector.positionPopover(anchor, this.floatingPopover);
  }

  disconnectGeometry() {
    this.cancelCameraTravel?.({ commit: false, reason: "dispose" });
    this.rightInspector?.destroy();
    this.visualBoards.disconnect();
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
    this.inspector.closePopover();
    this.pinPopoverController.close();
    this.floatingToolbar.hidden = true;
    this.floatingToolbar.replaceChildren();
    this.floatingToolbarSignature = "none";
    if (this.threadFrame !== null) this.root.ownerDocument.defaultView.cancelAnimationFrame(this.threadFrame);
    if (this.zoomFrame !== null) this.root.ownerDocument.defaultView.cancelAnimationFrame(this.zoomFrame);
    this.threadFrame = this.threadTime = null;
    this.zoomFrame = null;
    this.viewport.stopEdgePan();
    this.viewport.dispose?.();
    this.root.ownerDocument.defaultView?.clearTimeout(this.wheelHintTimer);
    if (this.wheelEdit?.timer) this.root.ownerDocument.defaultView?.clearTimeout(this.wheelEdit.timer);
    this.wheelEdit = null;
    this.threads.clear();
    this.pinDrag = null;
    this.pins.cancelDragFrame();
    this.input.cancelPendingResize?.();
    this.input.cancelPinInteraction();
    this.input.clearPendingPinDrop();
    this.input.cancelHoverIntent?.();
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
    this.cancelCameraTravel?.({ commit: false, reason: "dispose" });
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
   * used directly as a paper-height floor. In visual mode the source is parked offscreen at
   * 1 px, so measure the visible visual editor (including its inline controls) and the image
   * chrome instead; never read the card/editor parent height or the hidden mirror. Returns 0
   * when no editor is mounted or layout cannot be measured (detached/jsdom cards).
   */
  _editorContentHeight(note, el) {
    if (!note || this.editingNoteId !== note._id) return 0;
    const editor = el?.querySelector?.(".jn-note-editor");
    if (editor?.dataset?.editorMode === "visual") {
      const visual = editor.querySelector(".jn-visual-editor");
      const chrome = editor.querySelector(".jn-image-chrome");
      let height = 0;
      if (visual && visual.hidden !== true) height += Number(visual.offsetHeight ?? 0);
      if (chrome && chrome.hidden !== true) height += Number(chrome.offsetHeight ?? 0);
      return Number.isFinite(height) && height > 0 ? Math.ceil(height) : 0;
    }
    const inner = el?.querySelector?.(".jn-source-mirror-inner");
    const mirror = inner ?? el?.querySelector?.(".jn-source-mirror");
    const height = Number(mirror?.offsetHeight ?? 0);
    return Number.isFinite(height) && height > 0 ? Math.ceil(height) : 0;
  }

  // --- Pin façade ---------------------------------------------------------------------------
  // Canonical pin projection, selection/group drag, pin links and deletion live in
  // canvas/pins.mjs; these seams keep the public canvas API stable for the link, route,
  // inspector and input controllers.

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
  _syncPinPositions(options) {
    this.pins.syncPositions(options);
  }

  /** Link draw flush seam: repaint pin-link nodes after the note links. */
  _drawPinLinks(options) {
    this.pins.drawPinLinks(options);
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
    return this.input.cancelPinInteraction(options);
  }

  /** Host seam: replace the object selection for a Pins-only click (pin controller). */
  _setSelection(ids, primary = null, labelIds = [], pinRefs = []) {
    return this.selection.setSelection(ids, primary, labelIds, pinRefs);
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
        modal: true,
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
        modal: true,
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
    this.cancelCameraTravel?.({ commit: true, reason: "editing" });
    this.selection.setSelection([id], id);
    this.callbacks.onEditNote?.(id, point, options ?? undefined);
  }

  /**
   * JournalApp marks the note whose in-place editor is mounted. While set, card renders keep
   * the editor DOM and the read body untouched; only position/appearance chrome is refreshed.
   */
  setEditingNote(noteId) {
    if (noteId) this.cancelCameraTravel?.({ commit: true, reason: "editing" });
    const previous = this.editingNoteId;
    this.editingNoteId = noteId ?? null;
    for (const id of [previous, this.editingNoteId]) {
      if (!id) continue;
      this.cardEls.get(id)?.classList.toggle("jn-editing", id === this.editingNoteId);
    }
    // The right-side note-control column stays available while editing (R4); only the
    // link inspector replaces it. Crossing threads fade over this paper without a path rebuild.
    this.selection.syncSelectionBar();
    this.links?.syncMaskState?.();
  }

  mount(slot) {
    slot.appendChild(this.root);
    applyVisualStyle(this.root);
  }

  /** Kept for the app-close path; inline text editing no longer exists. */
  finishInlineText() {}

  /** One card-box map per geometry pass; callers never rebuild it per link/pin. */
  _boxMap() {
    return this.geometryBoxes ?? this.cards.boxMap();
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


  /** Host seam: delete request from the selection/inspector controllers. */
  _requestDeleteLink(link) {
    return this.selection.requestDeleteLink(link);
  }

  /** Host seam: close the link inspector from the selection/inspector controllers. */
  _closeLinkToolbar(options = {}) {
    return this.selection.closeLinkToolbar(options);
  }

  deleteSelectedLink() {
    const selected = this.selectedLinkIds.size ? this.selectedLinkIds : new Set([this.selectedLinkId].filter(Boolean));
    if (this.readOnly || !selected.size) return false;
    for (const id of selected) {
      const link = this.linksById.get(id);
      if (link) this.selection.requestDeleteLink(link);
    }
    this.selection.closeLinkToolbar();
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
      this.input.cancelPinInteraction();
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
      this.input.cancelPinInteraction();
      if (this.pins.isMainRef(ref) || this.pins.point(ref)?.movable !== true) {
        ui.notifications?.warn(t("JN.Pin.MainUndeletable"));
      } else {
        this.pins.deleteTargetPin(ref);
      }
    }
    return true;
  }


  /** Host seam: refresh the floating link/pen toolbar (inspector-owned). */
  _syncFloatingToolbar() {
    return this.inspector.syncFloatingToolbar();
  }

  /** Host seam: refresh the right-edge selection bar (selection-owned). */
  _syncSelectionBar() {
    return this.selection.syncSelectionBar();
  }

  /** One shared owner for all right-edge popovers: note column, Layer, stamp and link. */
  _selectionBarPopoverChange(state) {
    if (!this.rightInspector) return;
    if (state?.open) {
      this.rightInspector.activate("note", {
        panel: state.panel, trigger: state.trigger, close: state.close
      });
    } else {
      this.rightInspector.release("note");
    }
  }




  /** Fits every card (or the given selection) into the viewport. Delegates to the viewport. */
  fitNotes(ids = null) {
    return this.viewport.fitNotes(ids);
  }

  /** Stable [{id, name}] list of valid boards, including empty boards and duplicate names. */
  listBoards() {
    return this.deskCamera.listBoards();
  }

  /** Stable [{id, name, rect}] snapshot for the compact spatial board map. */
  listBoardRects() {
    return this.deskCamera.listBoardRects?.() ?? [];
  }

  /** Fits one named board frame, its rotated overhanging cards and its loose items. */
  fitBoard(id) {
    return this.deskCamera.fitBoard(id);
  }

  /** Fits all board frames, cards and loose items; permits a temporary overview below wheel min. */
  fitDesk() {
    return this.deskCamera.fitDesk();
  }

  /** Explicit animated navigation command for one named board; false for unknown/empty targets. */
  navigateBoard(id) {
    const descriptor = this.deskCamera.boardNavigationTarget?.(id);
    if (!descriptor) return false;
    this.background.cancelScheduledPaint?.();
    return this.cameraTravel.navigate(descriptor) === true;
  }

  /** Explicit animated navigation command for the entire desk; false on an empty desk. */
  navigateDesk() {
    const descriptor = this.deskCamera.deskNavigationTarget?.();
    if (!descriptor) return false;
    this.background.cancelScheduledPaint?.();
    return this.cameraTravel.navigate(descriptor) === true;
  }

  /** Cancels an active navigation travel, optionally recording the interrupted displayed pose. */
  cancelCameraTravel(options = {}) {
    const cancelled = this.cameraTravel?.cancel(options) === true;
    if (cancelled && options?.reason !== "retarget") {
      this._noteCameraIntervention(options?.reason ?? "cancel");
    }
    return cancelled;
  }

  /** Broadcast a manual/non-map camera takeover so the board map can clear a stale target. */
  _noteCameraIntervention(reason = "") {
    if (typeof this.root?.dispatchEvent !== "function") return;
    try {
      const view = this.root.ownerDocument?.defaultView;
      const EventCtor = view?.CustomEvent ?? globalThis.CustomEvent;
      if (typeof EventCtor !== "function") return;
      this.root.dispatchEvent(new EventCtor("journalinatorcameraintervene", {
        bubbles: true,
        detail: { reason }
      }));
    } catch { /* camera map indicator refresh is best-effort */ }
  }

  /**
   * Fits an arbitrary world-space rectangle. Groundwork for "Fit sub-board" and any future
   * world object: the viewport only needs `{x, y, w, h}` (or `width`/`height`) and never has to
   * know what produced it.
   */
  fitBounds(bounds, options = {}) {
    return this.viewport.fitBounds(bounds, options);
  }

  /** Current visible world rectangle, optionally expanded by a world-unit margin. */
  visibleWorldBounds(options = {}) {
    return this.viewport.visibleWorldBounds(options);
  }

  /** Applies board pattern/theme knobs. Delegates to the viewport controller. */
  setTheme(theme) {
    return this.viewport.setTheme(theme);
  }

  /**
   * Live camera variables are scoped to the two small layers that consume them. Rewriting
   * inherited root custom properties would restyle every mounted note card each travel frame.
   */
  _syncScopedCameraCss() {
    const k = this.view.k || 1;
    const names = this.visualBoards?.nameLayer?.style;
    if (names) names.setProperty("--jn-board-zoom", String(k));
    const background = this.backgroundLayer?.style;
    if (background) {
      background.setProperty("--jn-board-zoom", String(k));
      background.setProperty("--jn-board-pattern-pos", `${this.view.x}px ${this.view.y}px`);
    }
  }

  /**
   * Post-transform integration for the viewport controller: repaint the background, refresh
   * zoom-compensated pin chrome, keep the selection toolbar aligned and notify the host.
   */
  _afterViewTransform(options = {}) {
    const zoomChanged = this._zoomCompViewK !== this.view.k;
    this.lastAppliedView = { x: this.view.x, y: this.view.y, k: this.view.k };
    this.lastAppliedConnection = this.root.isConnected;
    const compact=this.root.classList.contains('jn-compact-zoom');
    if(this._compactArtwork && !compact) {
      flushAmberThreads(this.root);
      this.scheduleGeometry();
    }
    this._compactArtwork=compact;
    this._syncScopedCameraCss();
    this.visualBoards.refreshVisibility();
    const size = options?.viewportSize;
    const known = size && Number(size.width) > 0 && Number(size.height) > 0
      ? { width: Number(size.width), height: Number(size.height) }
      : null;
    if (options?.pan === true) {
      // Manual pan keeps the world transform responsive and coalesces the expensive background
      // paint to the latest view once per frame; pan end settles with a full-resolution paint.
      this.background.schedulePaint(known, { travel: true });
    } else {
      this.background.paint(known);
    }
    if (zoomChanged) this._syncZoomComp();
    else if (this.pinPopover) this.pinPopoverController.reposition(this.pinPopover.anchor);
    this.selection.syncSelectionBar();
    if (this.viewUserInitiated) {
      this.viewUserInitiated = false;
      this.callbacks.onViewChange?.({ x: this.view.x, y: this.view.y, k: this.view.k });
    }
  }

  /** Finish a manual pan with one settled background paint and cancel any pending frame. */
  _settlePanBackground() {
    this.viewport.settlePan?.();
    return this.background.settle();
  }

  /**
   * Lightweight post-transform work for one travel frame: keep zoom-tier artwork and the
   * dedicated background layer live using the measured viewport size, without inherited root
   * variable fanout, pin mass sizing, overlay layout reads or geometry rebuilds. The final pose
   * or a displayed interruption settles everything through _afterViewTransform() once.
   */
  _afterCameraTravelFrame(viewportSize = null) {
    this.lastAppliedView = { x: this.view.x, y: this.view.y, k: this.view.k };
    this.lastAppliedConnection = this.root.isConnected;
    const compact = this.root.classList.contains("jn-compact-zoom");
    if (this._compactArtwork && !compact) {
      flushAmberThreads(this.root);
      this.scheduleGeometry();
    }
    this._compactArtwork = compact;
    this._syncScopedCameraCss();
    this.visualBoards.refreshVisibility();
    const known = viewportSize && Number(viewportSize.width) > 0 && Number(viewportSize.height) > 0
      ? { width: Number(viewportSize.width), height: Number(viewportSize.height) }
      : null;
    this.background.paint(known, { travel: true });
  }

  /**
   * Pin heads stay a fixed world size so they keep their proportions with the cards. Only their
   * invisible hit target is zoom-compensated, so a tiny pin at low zoom is still easy to grab and
   * a link endpoint entering that target snaps to it.
   */
  _syncZoomComp() {
    const k = this.view.k || 1;
    this._zoomCompViewK = k;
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

  /** Host seam: re-skin a live draw preview after the pen changed (input-owned). */
  _refreshLinkPreviewStyle() {
    return this.input.refreshLinkPreviewStyle();
  }

  /** Host seam: redraw an active pin/thread drag after edge pan (input-owned). */
  _updatePinInteraction(ev) {
    return this.input.updatePinInteraction(ev);
  }

  /**
   * Note placement toggle. The next left click on the board creates the current toolbar choice
   * under the pointer; right-click or Escape cancels.
   */
  beginNotePlacement() {
    this.visualBoards.deactivate();
    if (this.notePlacement) return false;
    this.notePlacement = true;
    this.notePlacementBlankNoteId = null;
    this.root.dataset.placingNote = "true";
    this.callbacks.onNotePlacementChange?.(true);
    this.root.focus({ preventScroll: true });
    return true;
  }

  cancelNotePlacement() {
    if (!this.notePlacement) return false;
    this.notePlacement = false;
    this.notePlacementBlankNoteId = null;
    delete this.root.dataset.placingNote;
    this.callbacks.onNotePlacementChange?.(false);
    return true;
  }

  /** Pin placement toggle; the gesture body lives in the input controller. */
  togglePinTool() {
    return this.input.togglePinTool();
  }

  deactivatePinTool() {
    return this.input.deactivatePinTool();
  }

  /** Link-tool toggle; the gesture body lives in the input controller. */
  toggleLinkTool() {
    return this.input.toggleLinkTool();
  }

  cancelLinkTool() {
    return this.input.cancelLinkTool();
  }

  cancelLinkThread() {
    return this.input.cancelLinkThread();
  }


  /** Host seam: legacy stamp ink fallback (stamp-owned). */
  _stampColor(color) {
    return this.stamps.stampColor(color);
  }

  /** Host seam: paint the canonical stamp slot for a card (stamp-owned). */
  _paintCanonicalStamp(note, el, options = {}) {
    return this.stamps.paintCanonicalStamp(note, el, options);
  }

  openStampPicker(noteId, trigger) {
    return this.stamps.openPicker(noteId, trigger);
  }

  /** Host seam: open the shared context menu (context-menu-owned). */
  _openContextMenu(clientX, clientY, options = {}) {
    return this.contextMenuController.open(clientX, clientY, options);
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
    this.selection.setSelection([], null);
  }

  /**
   * Hide every selected object immediately while a combined Delete is in flight. The hidden
   * class is independent of selection, so clearing the selection does not reveal the items
   * before the server writes land.
   */
  beginOptimisticDeleteSelection({ noteIds = [], linkIds = [], pinRefs = [], labelIds = [], boardIds = [] } = {}) {
    const hide = element => element?.classList.add("jn-optimistic-deleting");
    for (const id of boardIds) hide(this.visualBoards?.elements?.get(id));
    for (const id of noteIds) hide(this.cardEls.get(id));
    for (const id of labelIds) {
      hide(this.labelEls.get(id));
      for (const el of this.root.querySelectorAll(
        `.jn-card-stamps .jn-stamp[data-stamp-label-id="${CSS.escape(id)}"]`
      )) hide(el);
    }
    const links = new Set(linkIds);
    const pins = new Set(pinRefs);
    for (const group of this.root.querySelectorAll(
      ".jn-links g[data-id], .jn-pin-links g[data-pin-link]"
    )) {
      if (links.has(group.dataset.id ?? group.dataset.pinLink)) hide(group);
    }
    for (const pin of this.pinLayer.querySelectorAll("[data-pin-ref]")) {
      if (pins.has(pin.dataset.pinRef)) hide(pin);
    }
  }

  /** Reveal anything an optimistic delete did not actually remove. */
  endOptimisticDeleteSelection() {
    for (const element of this.root.querySelectorAll(".jn-optimistic-deleting")) {
      element.classList.remove("jn-optimistic-deleting");
    }
  }

  /** Pans to, zooms and selects a note — used by backlinks and Find results. */
  focusNote(noteId) {
    const card = this.layout.cards?.[noteId];
    if (!card) return;
    const descriptor = this.deskCamera?.noteNavigationTarget?.(noteId) ?? null;
    if (descriptor && this.cameraTravel?.navigate(descriptor) === true) {
      this.selection.setSelection([noteId], noteId);
      return;
    }
    const el = this.cardEls.get(noteId);
    const box = el ? this._cardBox(noteId) : null;
    const w = box?.w || 220, h = box?.h || AUTO_MIN_HEIGHT;
    const rect = this.viewport.measure?.() ?? this.root.getBoundingClientRect();
    const target = descriptor?.target ?? null;
    this.viewUserInitiated = true;
    if (target) {
      this.view.x = target.x;
      this.view.y = target.y;
      this.view.k = target.k;
    } else {
      this.view.x = rect.width / 2 - (card.x + w / 2) * this.view.k;
      this.view.y = rect.height / 2 - (card.y + h / 2) * this.view.k;
    }
    this.hasCentered = true;
    this.viewport.applyTransform();
    this.selection.setSelection([noteId], noteId);
  }
}
