import JournalCanvas from "./canvas.mjs";
import PrivateNoteEditor from "./private-editor.mjs";
import { privateStore } from "../store/private-store.mjs";
import { linkAnchors, moveThreadPin } from "../card-ports.mjs";
import {
  anchorSide, minorOnEdge, nearestMinorAnchor,
  pruneAnchorRegistry, validAnchorId
} from "../anchors.mjs";
import { boardPinRef, normalizePinLink, resolvePin, validPinPosition } from "../board-pins.mjs";
import { layoutDependencies, pruneNoteLinks } from "../board/graph.mjs";
import { hasOwnEntry, isSafeLabelId, isSafeTargetId, own } from "../board/keys.mjs";
import { isLinkColor, normalizeLinkColor } from "../link-colors.mjs";
import {
  LINK_ENDS, LINK_MATERIALS, LINK_PATTERNS, LINK_SLACK, LINK_THICKNESS, MAX_CARD_ANCHORS,
  PIN_STYLES, defaultLinkCosmetics, resolveAttachment
} from "../presentation.mjs";
import {
  creationSeedForEntry, getCreationChoice, openCreationMenu, openCreationPicker,
  resolveCreationSelection
} from "./creation-menu.mjs";
import { creationTypeIdForTemplate } from "./creation-registry.mjs";
import { normalizeCreationTypeId } from "../creation-provenance.mjs";
import { createNoteFromQuery, normalizeTemplateMeta } from "../templates.mjs";
import { getLayout } from "../layouts/registry.mjs";
import { resolveSkin } from "../skins/registry.mjs";
import { originFromBox, validAutoOrigin } from "../sizing/geometry.mjs";
import { attachedStampIds, DEFAULT_STAMP_CORNER, isStampCorner, STAMP_COLORS, stampUrl } from "../stamps.mjs";
import { toggleTaskListItem } from "../markdown.mjs";
import { openHistoryDialog } from "./history-dialog.mjs";
import { imageInsertionForBody, pickImageAsset } from "./image-dialog.mjs";
import {
  PrivateEditCoordinator, createPrivateTransport, findPrivateCoordinator, persistPrivateWorkspace,
  registerPrivateCoordinator
} from "../private/private-session.mjs";
import { deletePrivateHistory } from "../private/private-history.mjs";
import {
  noteAuthorName, noteDateText, noteMatchesQuery, noteSearchExcerpt, noteSearchLabel
} from "./note-search.mjs";
import { t } from "../i18n.mjs";
import { getLinkPen, setLinkPen } from "../pen-store.mjs";
import { validatedCreationAppearance } from "../appearance/creation-defaults.mjs";

const { DialogV2 } = foundry.applications.api;
const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
const MAX_LABEL_TEXT = 500;
const MIN_LABEL_SIZE = 8;
const MAX_LABEL_SIZE = 96;
const MAX_LABEL_COORDINATE = 1_000_000;

function clampLabelCoordinate(value) {
  const number = Number(value);
  return Number.isFinite(number)
    ? Math.max(-MAX_LABEL_COORDINATE, Math.min(MAX_LABEL_COORDINATE, number))
    : null;
}

function clampLabelSize(value, fallback = 14) {
  const number = Number(value);
  return Number.isFinite(number)
    ? Math.max(MIN_LABEL_SIZE, Math.min(MAX_LABEL_SIZE, number))
    : fallback;
}

/** Private stamps store one of the six canonical ink colours; anything else is rejected. */
function privateStampColor(value, fallback = STAMP_COLORS.red) {
  if (value === undefined || value === null || value === "") return fallback;
  return Object.values(STAMP_COLORS).includes(value) ? value : null;
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}

/** The private tab's v2 canvas, shared editor, selection, history, trash and clipboard actions. */
export default class PrivateWorkspace {
  constructor({
    onChange, onSelectionChange, onSend, onStamp, onPinToolChange, onCopy,
    onStampAppearance, resolveNoteAppearance, resolveNoteCreationAppearance,
    resolveCreationAppearance, onUpdateNoteAppearance, onSelectionModeChange, onDeletePins
  } = {}) {
    this.onChange = onChange ?? (() => {});
    this.onSelectionChange = onSelectionChange ?? (() => {});
    this.onSend = onSend ?? (() => {});
    this.onStamp = onStamp ?? (() => {});
    this.onPinToolChange = onPinToolChange ?? (() => {});
    this.onSelectionModeChange = onSelectionModeChange ?? (() => {});
    this.onDeletePins = onDeletePins ?? (() => {});
    this.onCopy = onCopy ?? (() => {});
    this.onStampAppearance = typeof onStampAppearance === "function" ? onStampAppearance : null;
    this.onNoteAppearance = typeof onUpdateNoteAppearance === "function" ? onUpdateNoteAppearance : null;
    this.resolveNoteCreationAppearance = typeof resolveNoteCreationAppearance === "function"
      ? resolveNoteCreationAppearance : null;
    this.resolveCreationAppearance = typeof resolveCreationAppearance === "function"
      ? resolveCreationAppearance : null;
    this.page = null;
    this.workspace = null;
    this.historyDialog = null;
    this.selectedNoteId = null;
    this.history = [];
    this.clipboard = [];
    this.writeTail = Promise.resolve();
    this.undoTail = Promise.resolve();
    this.viewportTimer = null;
    this.pendingViewport = null;
    this.deleteConfirmPending = false;
    this.dimMatch = () => true;
    this.creationContext = null;

    this.canvas = new JournalCanvas({
      onSelectNote: id => {
        this.selectedNoteId = id;
        this.onSelectionChange(this.getSelectedNoteIds());
      },
      onEditNote: (id, point, options) => this.beginEditing(id, point, null, null, options?.slot ?? null),
      onCreateNoteAt: (x, y) => this.openCreationMenuAt({ x, y }),
      onPinToolChange: active => this.onPinToolChange(active),
      onSelectionModeChange: mode => this.onSelectionModeChange(mode),
      onDeletePins: plan => this.onDeletePins(plan),
      onDeletePinsBatch: refs => this.deletePins(refs),
      onViewChange: view => this.#queueViewport(view),
      onMoveCard: (id, x, y) => this.moveCard(id, x, y),
      onMoveCards: moves => this.moveCards(moves),
      onResizeCard: (id, width, height) => this.resizeCard(id, width, height),
      onToggleTask: (id, index) => this.toggleTask(id, index),
      onDeleteNote: id => this.deleteNotes([id]),
      onAddLabelAt: (x, y) => this.addLabel({ x, y }),
      onRemoveLabel: id => this.removeLabel(id),
      onMoveLabel: (id, x, y) => this.updateLabel(id, { x, y }),
      onEditLabel: id => this.editLabel(id),
      onAttachStamp: (noteId, stamp, color, corner) => this.attachStamp(noteId, stamp, color, corner),
      onStampCorner: (id, corner) => this.updateLabel(id, { corner }),
      onStampColor: (id, color) => this.updateLabel(id, { color }),
      onCreateLink: (sourceId, targetId, ports) => this.createLink(sourceId, targetId, ports),
      onUpdateLink: (noteId, linkId, fields) => this.updateLink(noteId, linkId, fields),
      onDeleteLink: (noteId, linkId) => this.deleteLink(noteId, linkId),
      onAddCardAnchor: (noteId, anchor) => this.addCardAnchor(noteId, anchor),
      onMoveCardAnchor: (noteId, anchorId, x, y) => this.moveCardAnchor(noteId, anchorId, x, y),
      onRemoveCardAnchor: (noteId, anchorId) => this.removeCardAnchor(noteId, anchorId),
      onBoardPinAction: action => this.boardPinAction(action),
      getLinkPen: () => getLinkPen(),
      onLinkPenChange: pen => setLinkPen(pen),
      onSetLayout: (ids, layout) => this.applyAppearance(ids, { layout }),
      onSetAppearance: (ids, patch) => this.applyAppearance(ids, patch),
      onAddImage: ids => this.addImageNote(ids),
      onChooseBackground: ids => this.chooseBackground(ids),
      onAutoSize: ids => this.autoSizeNotes(ids),
      onHistory: id => this.openHistory(id),
      onSendNote: id => this.onSend(id),
      onCopyNotes: ids => this.copyNotes(ids),
      onDeleteNotes: ids => this.deleteNotes(ids),
      ...(typeof resolveNoteAppearance === "function" ? { resolveNoteAppearance } : {}),
      ...(typeof onUpdateNoteAppearance === "function"
        ? { onUpdateNoteAppearance: (ids, patch, context) =>
            this.applyNoteAppearanceMany(ids, patch, context) }
        : {})
    });

    this.editor = new PrivateNoteEditor({
      getPage: () => this.page,
      getNote: id => this.getNote(id),
      reloadWorkspace: () => this.reloadWorkspace(),
      onNoteChanged: () => this.onSelectionChange(this.getSelectedNoteIds()),
      onClosed: info => this.#onEditorClosed(info),
      onState: () => this.#positionEditorChrome()
    });
  }

  #viewFlushTimer() {
    if (this.viewportTimer !== null) {
      globalThis.clearTimeout?.(this.viewportTimer);
      this.viewportTimer = null;
    }
  }

  /** Save the pending user viewport before the page changes or the workspace is destroyed. */
  #flushViewport() {
    this.#viewFlushTimer();
    const pending = this.pendingViewport;
    this.pendingViewport = null;
    if (!pending) return;
    const page = privateStore.findById(pending.pageId);
    if (!page) return;
    const status = privateStore.inspectWorkspace(page);
    if (!status?.ok) return;
    // Target the captured page directly: the queued setPage may already have swapped this.page.
    void persistPrivateWorkspace({
      page,
      workspace: status.workspace,
      privateStore,
      expectedRev: status.rev,
      mutator: data => { data.layout.viewport = pending.value; },
      pinsEnabled: this.#pinsEnabled()
    }).catch(() => { /* a failed viewport save is cosmetic */ });
  }

  setPage(page) {
    this.#flushViewport();
    const nextPage = page ?? null;
    // Read first: an incompatible workspace must leave the previous page/workspace pair intact.
    const nextWorkspace = nextPage ? privateStore.read(nextPage) : null;
    const changed = this.page?.id !== nextPage?.id;
    this.page = nextPage;
    this.workspace = nextWorkspace;
    if (changed) {
      this.selectedNoteId = null;
      this.history = [];
      this.canvas.hasCentered = false;
      this.canvas.view = { x: 0, y: 0, k: 1 };
      const viewport = nextWorkspace?.layout?.viewport;
      if (viewport && Number.isFinite(viewport.x) && Number.isFinite(viewport.y)
          && Number.isFinite(viewport.zoom) && viewport.zoom > 0) {
        this.canvas.setView({ x: viewport.x, y: viewport.y, k: viewport.zoom });
      }
    }
    if (this.selectedNoteId && !this.workspace?.notes?.[this.selectedNoteId]) this.selectedNoteId = null;
  }

  /** Coalesced viewport persistence: one write per gesture, tied to its workspace page. */
  #queueViewport(view) {
    if (!this.page?.id || !view) return;
    if (!Number.isFinite(view.x) || !Number.isFinite(view.y)
        || !Number.isFinite(view.k) || view.k <= 0) return;
    const stored = this.workspace?.layout?.viewport;
    if (!stored && Math.abs(view.x) < 0.5 && Math.abs(view.y) < 0.5
        && Math.abs(view.k - 1) < 0.001) {
      return; // the initial centered view is not a user viewport change
    }
    if (stored && Math.abs(stored.x - view.x) < 0.5
        && Math.abs(stored.y - view.y) < 0.5 && Math.abs(stored.zoom - view.k) < 0.001) {
      return;
    }
    this.pendingViewport = {
      pageId: this.page.id,
      value: { x: view.x, y: view.y, zoom: view.k }
    };
    if (this.viewportTimer !== null) {
      globalThis.clearTimeout?.(this.viewportTimer);
      this.viewportTimer = null;
    }
    this.viewportTimer = globalThis.setTimeout?.(() => {
      this.viewportTimer = null;
      const pending = this.pendingViewport;
      this.pendingViewport = null;
      if (!pending || this.page?.id !== pending.pageId) return;
      void this.persistWorkspace(data => {
        data.layout.viewport = pending.value;
      }, { silent: true, notify: false });
    }, 150);
    this.viewportTimer?.unref?.();
  }

  #page() {
    return this.page ? privateStore.findById(this.page.id) ?? this.page : null;
  }

  notes() {
    return this.page && this.workspace ? privateStore.noteViews(this.page, this.workspace) : [];
  }

  layout() {
    return this.workspace?.layout ?? { cards: {}, labels: {}, pins: {}, pinLinks: {}, viewport: null };
  }

  getNote(id) {
    if (!this.page || !this.workspace || !id) return null;
    const note = this.workspace.notes[id];
    return note ? privateStore.noteView(this.page, note) : null;
  }

  #noteLabel(noteId) {
    const note = this.getNote(noteId);
    return note ? noteSearchLabel(note) : "";
  }

  getBacklinks(noteId) {
    if (!this.workspace?.notes?.[noteId]) return [];
    const found = new Map();
    for (const note of Object.values(this.workspace.notes)) {
      if (note.id === noteId) continue;
      if (note.links?.some(link => link.targetId === noteId)) found.set(note.id, this.#noteLabel(note.id));
    }
    const self = this.workspace.notes[noteId];
    for (const link of self.links ?? []) {
      const target = this.workspace.notes[link.targetId];
      if (target) found.set(target.id, this.#noteLabel(target.id));
    }
    return [...found].map(([id, name]) => ({ id, name }));
  }

  renderInto(canvasSlot) {
    if (!this.page) return;
    this.canvas.mount(canvasSlot);
    this.canvas.selectedNoteId = this.selectedNoteId;
    this.canvas.gmMode = false;
    this.canvas.readOnly = false;
    try {
      this.canvas.pinsEnabled = game.settings?.get?.("fvtt-journalinator", "pinsEnabled") !== false;
    } catch {
      this.canvas.pinsEnabled = true;
    }
    this.canvas.update(this.notes(), this.layout(), {
      deferGeometry: true,
      dimMatch: this.dimMatch
    });
    if (this.editor.isEditing) {
      const card = this.canvas.cardEls.get(this.editor.noteId);
      if (card) {
        this.canvas.setEditingNote(this.editor.noteId);
        card.classList.add("jn-editing");
        if (this.editor.root.parentElement !== card) card.appendChild(this.editor.root);
      }
    }
  }

  /** Local canvas-only refresh used during editing; never rebuilds the app or editor DOM. */
  refreshCanvas() {
    if (!this.page || !this.canvas.root.isConnected) return;
    this.canvas.selectedNoteId = this.selectedNoteId;
    this.canvas.update(this.notes(), this.layout(), { dimMatch: this.dimMatch });
    if (this.editor.isEditing) {
      this.canvas.setEditingNote(this.editor.noteId);
      this.canvas.cardEls.get(this.editor.noteId)?.classList.add("jn-editing");
    }
  }

  /** Re-reads confirmed workspace data after an editor/transport write. */
  reloadWorkspace() {
    const page = this.#page();
    if (!page) return;
    const workspace = privateStore.read(page);
    this.page = page;
    this.workspace = workspace;
    if (this.selectedNoteId && !this.workspace.notes[this.selectedNoteId]) this.selectedNoteId = null;
    this.refreshCanvas();
  }

  setDimMatch(match) {
    this.dimMatch = match;
    this.canvas.setDimMatch(match);
  }

  focusNote(id) {
    this.selectedNoteId = id;
    this.canvas.focusNote(id);
  }

  getSelectedNoteIds() {
    const ids = this.canvas.getSelectedNoteIds();
    if (ids.length) return ids;
    return this.selectedNoteId && this.workspace?.notes?.[this.selectedNoteId] ? [this.selectedNoteId] : [];
  }

  getSelectedLabelIds() {
    return this.canvas.getSelectedLabelIds();
  }

  #box(card, note) {
    const definition = getLayout(note?.layout);
    if (card?.sizing?.mode === "manual"
        && Number.isFinite(card.sizing.width) && Number.isFinite(card.sizing.minHeight)) {
      return { x: card.x, y: card.y, w: card.sizing.width, h: card.sizing.minHeight,
        rotation: card.rotation ?? 0 };
    }
    return {
      x: Number.isFinite(card?.x) ? card.x : 0,
      y: Number.isFinite(card?.y) ? card.y : 0,
      w: Number.isFinite(card?.width) && card.width > 0 ? card.width : definition.widths[definition.widths.length - 1],
      h: Number.isFinite(card?.height) && card.height > 0 ? card.height : definition.minHeight,
      rotation: Number.isFinite(card?.rotation) ? card.rotation : 0
    };
  }

  /**
   * Reusable non-UI persistence seam for the confirmed private workspace.
   *
   * Clones the current workspace, lets the caller mutate it, runs the historical
   * anchor/link normalization and persists with an explicit workspace revision.
   * It syncs `workspace` on success and mirrors the old `#save` recovery path on
   * failure. UI output is unchanged: `#save` below is the only existing caller.
   */
  async persistWorkspace(mutator, { silent = false, expectedRev = null, notify = true } = {}) {
    // Capture the target page at enqueue time so a later setPage cannot retarget this write.
    const pageId = this.page?.id ?? null;
    const run = this.writeTail.then(
      () => this.#persistWorkspaceNow(mutator, { silent, expectedRev, notify, pageId }),
      () => this.#persistWorkspaceNow(mutator, { silent, expectedRev, notify, pageId })
    );
    this.writeTail = run.then(() => undefined, () => undefined);
    return run;
  }

  async #persistWorkspaceNow(mutator, { silent = false, expectedRev = null, notify = true, pageId = null } = {}) {
    if (!pageId || this.page?.id !== pageId) return { ok: false, reason: "pageChanged" };
    const page = this.#page();
    if (!page || page.id !== pageId) return { ok: false, reason: "pageChanged" };
    let status;
    try {
      status = privateStore.inspectWorkspace(page);
    } catch (error) {
      status = { ok: false, error };
    }
    if (!status?.ok) {
      const error = status?.error ?? new Error("incompatible private workspace");
      if (notify) ui.notifications?.warn(error.message);
      return {
        ok: false,
        reason: "incompatible",
        error
      };
    }
    // Data and expected revision come from one snapshot, so a page another tab already advanced
    // is never overwritten with this tab's stale in-memory copy.
    const rev = Number.isInteger(expectedRev) ? expectedRev : status.rev;
    try {
      const result = await persistPrivateWorkspace({
        page,
        workspace: status.workspace,
        privateStore,
        expectedRev: rev,
        mutator,
        pinsEnabled: this.#pinsEnabled()
      });
      if (result?.aborted) return { ok: false, reason: "rejected" };
      if (this.page?.id !== pageId) {
        return { ok: false, reason: "pageChanged", rev: result.rev };
      }
      this.workspace = result.workspace;
      if (!silent) this.onChange();
      return { ok: true, workspace: result.workspace, rev: result.rev };
    } catch (err) {
      if (notify) ui.notifications?.warn(err.message);
      let reason = err?.name === "JN.Private.IncompatibleFormat" ? "incompatible" : "storage-failed";
      let after = null;
      try { after = privateStore.inspectWorkspace(this.#page()); } catch { /* keep the generic reason */ }
      if (after?.ok && after.rev !== rev) reason = "staleRevision";
      if (this.page?.id === pageId) {
        try { this.reloadWorkspace(); } catch { /* keep the last confirmed workspace */ }
        if (!silent) this.onChange();
      }
      return {
        ok: false,
        reason,
        rev: after?.ok ? after.rev : null,
        error: err
      };
    }
  }

  async #save(mutator, { silent = false } = {}) {
    return (await this.persistWorkspace(mutator, { silent })).ok;
  }

  /** Viewer preference/context supplied by the app: entries, presets and chosen row. */
  setCreationContext({ entries = [], presets = [], selection = null, onSelect = null } = {}) {
    this.creationContext = { entries, presets, selection, onSelect };
  }

  /** Opens the picker from a toolbar chevron; selecting only changes the future default. */
  openCreationPickerForToolbar(anchor) {
    const context = this.creationContext;
    if (!context) return null;
    const menu = openCreationPicker({
      anchor,
      entries: context.entries,
      presets: context.presets,
      selection: context.selection,
      t,
      onSelect: selection => context.onSelect?.(selection),
      onClose: () => anchor?.setAttribute?.("aria-expanded", "false")
    });
    anchor?.setAttribute?.("aria-expanded", "true");
    return menu;
  }

  /** Opens the shared creation picker, anchored to a toolbar button or board point. */
  openCreationMenuAt({ x = 0, y = 0, clientX, clientY, anchor = null } = {}) {
    if (!this.page) return null;
    const rect = this.canvas.root.getBoundingClientRect?.() ?? { left: 0, top: 0 };
    const screenX = Number.isFinite(clientX) && clientX > 0
      ? clientX
      : rect.left + this.canvas.view.x + x * this.canvas.view.k;
    const screenY = Number.isFinite(clientY) && clientY > 0
      ? clientY
      : rect.top + this.canvas.view.y + y * this.canvas.view.k;
    if (this.creationContext) {
      return openCreationPicker({
        anchor,
        clientX: screenX,
        clientY: screenY,
        entries: this.creationContext.entries,
        presets: this.creationContext.presets,
        selection: this.creationContext.selection,
        t,
        onSelect: selection => {
          this.creationContext.onSelect?.(selection);
          void this.createFromSelection(selection, { x, y });
        }
      });
    }
    return openCreationMenu({
      anchor,
      clientX: screenX,
      clientY: screenY,
      t,
      onChoose: templateId => { void this.createFromTemplate(templateId, { x, y }); }
    });
  }

  async createFromSelection(selection, { x = 0, y = 0 } = {}) {
    const context = this.creationContext;
    if (!context) return null;
    const resolved = resolveCreationSelection(selection, {
      entries: context.entries, presets: context.presets
    });
    if (!resolved.ok) {
      ui.notifications?.warn(t("JN.Creation.UnavailableNotice"));
      return null;
    }
    return this.createFromEntry(resolved.entry, {
      x, y, appearance: resolved.appearance ?? null
    });
  }

  async createFromEntry(entry, { x = 0, y = 0, appearance = null } = {}) {
    if (!this.page) return null;
    const seed = creationSeedForEntry(entry);
    return this.#createNote({
      body: seed.body,
      layout: seed.layout,
      skin: seed.skin,
      template: seed.template,
      creationTypeId: entry.id,
      x,
      y,
      focus: seed.focus,
      appearance
    });
  }

  async createFromTemplate(templateId, { x = 0, y = 0 } = {}) {
    if (!this.page) return null;
    const choice = getCreationChoice(templateId);
    return this.#createNote({
      body: choice.body,
      layout: choice.layout,
      skin: choice.skin,
      template: choice.template,
      creationTypeId: creationTypeIdForTemplate(choice.id),
      x,
      y,
      focus: choice.focus
    });
  }

  /** Quick-switcher creation: typed text is a real first-line heading; empty is Blank. */
  createFromQuery(query, { x = 0, y = 0 } = {}) {
    const created = createNoteFromQuery(query);
    return this.#createNote({ ...created, x, y });
  }

  async #createNote({
    body = "", layout = "plain", skin = null, template = null, creationTypeId = null,
    x = 0, y = 0, focus = "body-start", appearance = null
  }) {
    const cards = this.workspace?.layout?.cards ?? {};
    const notes = this.workspace?.notes ?? {};
    let note;
    let card;
    try {
      const creationAppearance = appearance === null
        ? validatedCreationAppearance(this.resolveNoteCreationAppearance?.() ?? null)
        : validatedCreationAppearance(appearance);
      ({ note, card } = privateStore.makeNote({
        body, layout, skin, template, creationTypeId, appearance: creationAppearance, x, y, cards, notes
      }));
    } catch {
      ui.notifications?.warn(t("JN.Creation.Failed"));
      return null;
    }
    const ok = await this.#save(data => {
      data.notes[note.id] = note;
      data.layout.cards[note.id] = card;
    }, { silent: true });
    if (!ok) return null;
    this.selectedNoteId = note.id;
    this.canvas.selectedNoteId = note.id;
    this.refreshCanvas();
    this.onSelectionChange(this.getSelectedNoteIds());
    // Every creation template opens in place, including Blank and an empty quick-switcher
    // create. Document/Profile pass their seeded title slot so it is selected for replacement.
    const slot = template?.slots?.title === true ? "title" : null;
    await this.beginEditing(note.id, null, focus, privateStore.noteView(this.page, note), slot);
    return note.id;
  }

  /** Compatibility entry point for old create-button calls; always a Blank template. */
  createNoteAt({ x = 0, y = 0, templateId = "blank" } = {}) {
    return this.createFromTemplate(templateId, { x, y });
  }

  async beginEditing(noteId, point = null, focus = null, noteOverride = null, slot = null) {
    if (!noteId || !this.page) return { ok: false };
    if (this.editor.isEditing) {
      if (this.editor.noteId === noteId) {
        if (slot) this.editor.editor?.selectPlaceholder?.(slot);
        else if (point) this.editor.editor?.focusAtPoint(point.clientX, point.clientY);
        else if (focus) this.editor.focusDestination(focus);
        this.onSelectionChange(this.getSelectedNoteIds());
        return { ok: true, type: "alreadyEditing" };
      }
      await this.editor.close();
    }
    const note = noteOverride ?? this.getNote(noteId);
    const card = this.canvas.cardEls.get(noteId);
    if (!note || !card) return { ok: false, reason: "missing" };
    this.selectedNoteId = noteId;
    this.canvas.selectedNoteId = noteId;
    this.canvas.setEditingNote(noteId);
    card.classList.add("jn-editing");
    const result = await this.editor.open(noteId, { host: card, note, point, focus });
    if (!result?.ok) {
      this.canvas.setEditingNote(null);
      card.classList.remove("jn-editing");
      this.onSelectionChange(this.getSelectedNoteIds());
      return result;
    }
    if (slot && this.editor.editor?.selectPlaceholder?.(slot)) {
      // Placeholder text is selected for replacement.
    }
    this.#positionEditorChrome();
    this.onSelectionChange(this.getSelectedNoteIds());
    return result;
  }

  #positionEditorChrome() {
    const noteId = this.editor.noteId;
    const card = noteId ? this.canvas.cardEls.get(noteId) : null;
    const toolbar = this.editor.editor?.root?.querySelector?.(".jn-editor-toolbar");
    if (!card || !toolbar) return;
    const rootRect = this.canvas.root.getBoundingClientRect?.() ?? { top: 0 };
    const toolbarRect = toolbar.getBoundingClientRect?.() ?? { top: 0 };
    this.editor.editor.root.classList.toggle("jn-toolbar-below",
      toolbarRect.top < (rootRect.top ?? 0) + 8);
  }

  #onEditorClosed({ noteId } = {}) {
    this.canvas.setEditingNote(null);
    this.canvas.cardEls.get(noteId)?.classList.remove("jn-editing");
    try { this.reloadWorkspace(); } catch { /* incompatible reload is handled by the app */ }
    this.onSelectionChange(this.getSelectedNoteIds());
  }

  /** Narrow metadata write for the pin extras; body/text never goes through here. */
  async updateNote(id, patch = {}) {
    if (!this.workspace?.notes?.[id]) return false;
    return this.#save(data => {
      const note = data.notes[id];
      if (!note) return;
      if (patch.attachment && typeof patch.attachment === "object" && !Array.isArray(patch.attachment)) {
        const current = resolveAttachment({ attachment: note.attachment });
        note.attachment = resolveAttachment({
          attachment: { ...current, ...patch.attachment }
        });
      }
      note.updatedAt = Date.now();
    });
  }

  /** @deprecated Kept for callers that still patch pin attachment fields. */
  setNotesAttachment(ids, fields = {}) {
    const targets = ids.filter(id => this.workspace?.notes?.[id]);
    if (!targets.length || !PIN_STYLES.includes(fields.pinStyle)) return false;
    return this.#save(data => {
      for (const id of targets) {
        const note = data.notes[id];
        if (!note) continue;
        const current = resolveAttachment({ attachment: note.attachment });
        note.attachment = resolveAttachment({
          attachment: { ...current, pinStyle: fields.pinStyle }
        });
        note.updatedAt = Date.now();
      }
    });
  }

  /** Short local lease around one private write (no GM, no shared preview). */
  /** The open editor's coordinator, only when it is editing exactly this private note. */
  #editorCoordinator(pageId, noteId) {
    const editor = this.editor;
    if (!editor?.isEditing) return null;
    const coordinator = editor.coordinator;
    if (!coordinator) return null;
    if (coordinator.workspacePageId !== pageId || coordinator.noteId !== noteId) return null;
    return coordinator;
  }

  async #withLease(noteId, action, { checkpoint = true } = {}) {
    const page = this.#page();
    if (!page || !this.workspace?.notes?.[noteId]) return null;
    // Only borrow the coordinator that the currently open editor owns for this same note.
    const editorCoordinator = this.#editorCoordinator(page.id, noteId);
    const stale = findPrivateCoordinator(page.id, noteId);
    if (stale && stale !== editorCoordinator) {
      try { stale.release?.(); } catch { /* already released */ }
      try { stale.dispose?.(); } catch { /* listener cleanup is best effort */ }
    }
    const ownsCoordinator = !editorCoordinator;
    const coordinator = editorCoordinator ?? new PrivateEditCoordinator({
      worldId: game.world?.id ?? "",
      userId: game.user?.id ?? "",
      workspacePageId: page.id,
      noteId
    });
    const transport = createPrivateTransport({
      privateStore,
      pageProvider: () => this.#page(),
      workspacePage: page,
      noteId,
      userId: game.user?.id ?? "",
      coordinator
    });
    if (ownsCoordinator) registerPrivateCoordinator(coordinator);
    let grant = null;
    try {
      grant = await transport.begin({ noteId });
      if (grant?.type !== "noteEditGranted") {
        ui.notifications?.warn(t("JN.Lock.LockedAction"));
        return null;
      }
      return await action(transport, grant);
    } finally {
      if (grant?.type === "noteEditGranted" && ownsCoordinator) {
        try {
          if (checkpoint) await transport.end({ noteId, lease: grant.lease });
        } catch (error) {
          console.error("Journalinator: private lease release failed", error);
        }
        try { coordinator.release(); } catch { /* already released */ }
      }
      if (ownsCoordinator) {
        try { coordinator.dispose(); } catch { /* listener cleanup is best effort */ }
      }
      // Any write may have advanced the shared workspace revision, including a write on a
      // different note while this editor stays open. Refresh it unconditionally.
      try { this.editor?.transport?.refreshWorkspaceRevision?.(); } catch { /* best effort */ }
    }
  }

  /** Layout/skin only; body, revision and links stay untouched. */
  async applyAppearance(ids, patch = {}) {
    const targets = (Array.isArray(ids) ? ids : []).filter(id => this.workspace?.notes?.[id]);
    if (!targets.length || !patch || typeof patch !== "object") return false;
    let applied = false;
    for (const noteId of targets) {
      const note = this.workspace.notes[noteId];
      const layout = patch.layout === "profile" || patch.layout === "plain"
        ? patch.layout
        : (note.layout === "profile" ? "profile" : "plain");
      const clean = {};
      for (const key of ["paper", "font", "torn", "backgroundImage"]) {
        if (Object.hasOwn(patch, key)) clean[key] = patch[key];
      }
      const skin = resolveSkin({ ...resolveSkin(note.skin), ...clean });
      const reply = await this.#withLease(noteId, transport => transport.appearance({
        noteId, layout, skin
      }), { checkpoint: false });
      if (reply?.type === "noteAppearanceAck") applied = true;
    }
    if (applied) {
      try { this.reloadWorkspace(); } catch { /* app handles incompatible reload */ }
      this.onSelectionChange(this.getSelectedNoteIds());
    }
    return applied;
  }

  /**
   * Runs a canonical note-stamp write inside the private note's local lease so
   * the appearance adapter sees the same coordinator/workspace revision as the
   * existing private appearance path.
   */
  async applyStampAppearance(noteId, fields, context = {}) {
    if (!this.onStampAppearance || !noteId || !this.workspace?.notes?.[noteId]) return false;
    const result = await this.#withLease(noteId, (transport, grant) => this.onStampAppearance(
      noteId,
      fields,
      { ...context, lease: grant.lease, workspaceRevision: grant.workspaceRev }
    ), { checkpoint: false });
    if (result === true || result?.ok === true) {
      try { this.reloadWorkspace(); } catch { /* app handles incompatible reload */ }
      this.onChange?.();
      return true;
    }
    return false;
  }

  /** Create a free private label; the canvas opens the text editor on double-click. */
  async addLabel({ x = 0, y = 0, text = null, size = 14, color = "" } = {}) {
    if (!this.page || !this.workspace) return false;
    const left = clampLabelCoordinate(x);
    const top = clampLabelCoordinate(y);
    if (left === null || top === null) return false;
    if (text !== null && typeof text !== "string") return false;
    if (!Number.isFinite(size)) return false;
    if (color === undefined || color === null) color = "";
    if (typeof color !== "string") return false;
    const ink = color === "" ? "" : privateStampColor(color, "");
    if (ink === null) return false;
    let labelId = foundry.utils.randomID();
    while (hasOwnEntry(this.workspace.layout?.labels, labelId)) labelId += "x";
    if (!isSafeLabelId(labelId)) return false;
    const ok = await this.#save(data => {
      if (!data.layout.labels || typeof data.layout.labels !== "object") data.layout.labels = {};
      data.layout.labels[labelId] = {
        text: (text ?? t("JN.Label.Default")).slice(0, MAX_LABEL_TEXT),
        x: left,
        y: top,
        size: clampLabelSize(size),
        color: ink,
        stamp: "",
        noteId: "",
        corner: DEFAULT_STAMP_CORNER
      };
    });
    return ok;
  }

  /** Move, retitle, resize or recolour one private label with the same bounds as shared. */
  async updateLabel(id, fields = {}) {
    if (!isSafeLabelId(id) || !hasOwnEntry(this.workspace?.layout?.labels, id)) return false;
    if (!fields || typeof fields !== "object") return false;
    const updates = {};
    if ("text" in fields) {
      if (typeof fields.text !== "string") return false;
      updates.text = fields.text.slice(0, MAX_LABEL_TEXT);
    }
    for (const field of ["x", "y"]) {
      if (!(field in fields)) continue;
      const value = clampLabelCoordinate(fields[field]);
      if (value === null) return false;
      updates[field] = value;
    }
    if ("size" in fields) {
      if (!Number.isFinite(fields.size)) return false;
      updates.size = clampLabelSize(fields.size);
    }
    if ("color" in fields) {
      if (fields.color === undefined || fields.color === null || typeof fields.color !== "string") {
        return false;
      }
      const color = privateStampColor(fields.color, "");
      if (color === null) return false;
      updates.color = color;
    }
    if ("corner" in fields) {
      if (!isStampCorner(fields.corner)) return false;
      updates.corner = fields.corner;
    }
    if (!Object.keys(updates).length) return false;
    let applied = false;
    const ok = await this.#save(data => {
      const target = own(data.layout.labels, id);
      if (!target) return;
      Object.assign(target, updates);
      applied = true;
    });
    return ok && applied;
  }

  /** Prompt for one label's text. An empty result removes the label, like the shared board. */
  async editLabel(id) {
    if (!isSafeLabelId(id) || !hasOwnEntry(this.workspace?.layout?.labels, id)) return false;
    const label = own(this.workspace.layout.labels, id);
    const value = await DialogV2.prompt({
      window: { title: t("JN.Label.Edit") },
      content: `<input type="text" name="value" autofocus maxlength="${MAX_LABEL_TEXT}" value="${esc(label.text ?? "")}">`,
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
    }).catch(() => null);
    if (value === null || value === undefined) return false;
    if (value === "") return this.removeLabel(id);
    return this.updateLabel(id, { text: value });
  }

  /** Attach (or restyle) the one legacy stamp for a private note. */
  async attachStamp(noteId, stamp, color = null, corner = null) {
    if (!this.page || !isSafeTargetId(noteId)
        || !hasOwnEntry(this.workspace?.notes, noteId)) return false;
    if (!stampUrl(stamp)) return false;
    if (corner !== null && !isStampCorner(corner)) return false;
    const ink = privateStampColor(color);
    if (ink === null) return false;
    let applied = false;
    let appliedId = null;
    const ok = await this.#save(data => {
      if (!data.layout.labels || typeof data.layout.labels !== "object") data.layout.labels = {};
      const target = data.layout.labels;
      const existing = attachedStampIds(target, noteId)
        .filter(id => isSafeLabelId(id) && hasOwnEntry(target, id));
      const keepId = existing[0] ?? foundry.utils.randomID();
      if (!isSafeLabelId(keepId)) return;
      for (const duplicate of existing.slice(1)) delete target[duplicate];
      const previous = own(target, keepId);
      target[keepId] = {
        ...(previous ?? {}),
        text: "",
        x: Number.isFinite(previous?.x) ? previous.x : 0,
        y: Number.isFinite(previous?.y) ? previous.y : 0,
        size: clampLabelSize(previous?.size, 14),
        color: ink,
        stamp,
        noteId,
        corner: isStampCorner(corner) ? corner
          : (isStampCorner(previous?.corner) ? previous.corner : DEFAULT_STAMP_CORNER)
      };
      applied = true;
      appliedId = keepId;
    });
    return ok && applied && isSafeLabelId(appliedId);
  }

  /** Remove a private layout label; attached legacy stamps clear with their note. */
  async removeLabel(id) {
    if (!isSafeLabelId(id) || !hasOwnEntry(this.workspace?.layout?.labels, id)) return false;
    const label = own(this.workspace.layout.labels, id);
    return this.#save(data => {
      const ids = label.noteId && stampUrl(label.stamp)
        ? attachedStampIds(data.layout.labels ?? {}, label.noteId).filter(isSafeLabelId) : [id];
      for (const removeId of ids) delete data.layout.labels[removeId];
    });
  }

  async applyNoteAppearanceMany(ids, patch, context = {}) {
    for (const noteId of Array.isArray(ids) ? ids : []) {
      await this.applyNoteAppearance(noteId, patch, context);
    }
    return true;
  }

  /** Canonical note appearance through the private local lease/workspace revision. */
  async applyNoteAppearance(noteId, patch, context = {}) {
    if (!this.onNoteAppearance || !noteId || !this.workspace?.notes?.[noteId]) return false;
    const result = await this.#withLease(noteId, (transport, grant) => this.onNoteAppearance(
      noteId,
      patch,
      { ...context, lease: grant.lease, workspaceRevision: grant.workspaceRev }
    ), { checkpoint: false });
    if (result === true || result?.ok === true) {
      try { this.reloadWorkspace(); } catch { /* app handles incompatible reload */ }
      this.onChange?.();
      return true;
    }
    return false;
  }

  async addImageNote(ids) {
    const noteId = Array.isArray(ids) ? ids[0] : ids;
    if (!noteId) return false;
    if (this.editor.isEditing && this.editor.noteId === noteId) {
      const asset = await pickImageAsset();
      if (!asset) return false;
      return this.editor.editor?.insertImageAsset(asset.src) ?? false;
    }
    const note = this.workspace?.notes?.[noteId];
    if (!note || !this.page) return false;
    const selectedLayout = note.layout === "profile" ? "profile" : "plain";
    const template = note.template ?? null;
    const asset = await pickImageAsset();
    if (!asset?.src) return false;
    const insertion = imageInsertionForBody(note.body, asset.markdown, {
      selectedLayout, template
    });
    if (!insertion || insertion.body === note.body) return false;
    let saved = false;
    await this.#withLease(noteId, async (transport, grant) => {
      const reply = await transport.save({
        noteId,
        sequence: 1,
        baseRevision: Number.isInteger(grant?.revision) ? grant.revision : note.revision,
        body: insertion.body,
        template
      });
      saved = reply?.type === "noteSaveAck";
    }, { checkpoint: false });
    if (saved) {
      this.reloadWorkspace();
      this.onChange();
    } else {
      ui.notifications?.warn(t("JN.Editor.Status.SaveFailed"));
    }
    return saved;
  }

  async chooseBackground(ids) {
    const target = (Array.isArray(ids) ? ids : [])[0];
    const note = this.workspace?.notes?.[target];
    if (!note) return false;
    const current = resolveSkin(note.skin).backgroundImage ?? "";
    const { promptImageSource } = await import("./image-dialog.mjs");
    const src = await promptImageSource(
      t("JN.Skin.BackgroundImage"),
      current,
      t("JN.Skin.BackgroundHint")
    );
    if (src === null || src === undefined) return false;
    return this.applyAppearance([target], { backgroundImage: src.trim() || null });
  }

  /** Auto clears manual overrides; the stable origin is the rotated main-pin world point. */
  async autoSizeNotes(ids) {
    const targets = (Array.isArray(ids) ? ids : []).filter(id => this.workspace?.layout?.cards?.[id]);
    if (!targets.length) return false;
    return this.#save(data => {
      for (const noteId of targets) {
        const card = data.layout.cards[noteId];
        if (!card) continue;
        const note = data.notes[noteId];
        const measured = this.canvas.cardBox(noteId);
        const origin = validAutoOrigin(card.autoSizeOrigin)
          ? { ...card.autoSizeOrigin }
          : originFromBox(measured ?? this.#box(card, note), card.rotation ?? 0);
        card.sizing = { mode: "auto", width: null, minHeight: null };
        card.autoSizeOrigin = origin;
      }
    });
  }

  /** Checkbox click outside editing: one short private lease and one revisioned body save. */
  async toggleTask(noteId, index) {
    const note = this.workspace?.notes?.[noteId];
    if (!note) return false;
    const body = toggleTaskListItem(note.body ?? "", index);
    if (typeof body !== "string") return false;
    const reply = await this.#withLease(noteId, (transport, grant) => transport.save({
      noteId,
      lease: grant.lease,
      sequence: 1,
      baseRevision: Number.isInteger(grant.revision) ? grant.revision : note.revision,
      body
    }));
    if (reply?.type === "noteSaveAck") {
      try { this.reloadWorkspace(); } catch { /* app handles incompatible reload */ }
      return true;
    }
    return false;
  }

  /**
   * Private adapters for the shared history dialog. `recordPreRestore` writes the mandatory
   * checkpoint through the workspace CAS; the transport is rebuilt afterwards so its captured
   * workspace revision includes that checkpoint, then begin/save/end run through T7a.
   */
  #historySession(noteId) {
    const page = this.#page();
    const live = page ? this.#editorCoordinator(page.id, noteId) : null;
    if (page && !live) {
      const stale = findPrivateCoordinator(page.id, noteId);
      if (stale) {
        try { stale.release?.(); } catch { /* already released */ }
        try { stale.dispose?.(); } catch { /* listener cleanup is best effort */ }
      }
    }
    const existing = live;
    const ownsCoordinator = !existing;
    const refreshEditor = () => {
      try { this.editor?.transport?.refreshWorkspaceRevision?.(); } catch { /* best effort */ }
    };
    let coordinator = existing;
    let transport = null;
    const newTransport = () => {
      coordinator ??= registerPrivateCoordinator(new PrivateEditCoordinator({
        worldId: game.world?.id ?? "",
        userId: game.user?.id ?? "",
        workspacePageId: page?.id ?? "",
        noteId
      }));
      transport = createPrivateTransport({
        privateStore,
        pageProvider: () => this.#page(),
        workspacePage: page,
        noteId,
        userId: game.user?.id ?? "",
        coordinator
      });
      return transport;
    };
    const request = async message => {
      if (!page) return { type: "timeout" };
      if (message?.type === "beginNoteEdit") {
        // Restoring while the note is already open in this tab would hand the editor's local
        // lock to a second writer; report the same locked state as the shared dialog.
        if (!ownsCoordinator) {
          return { type: "noteEditDenied", noteId, reason: "locked" };
        }
        return newTransport().begin({ noteId });
      }
      if (message?.type === "saveNoteBody") {
        const active = transport ?? newTransport();
        if (!active.lease) await active.begin({ noteId });
        const reply = await active.save({
          noteId,
          lease: message.lease,
          sequence: message.sequence,
          baseRevision: Number.isInteger(message.baseRevision)
            ? message.baseRevision
            : privateStore.read(this.#page()).notes[noteId]?.revision ?? 0,
          body: message.body
        });
        refreshEditor();
        return reply;
      }
      if (message?.type === "endNoteEdit") {
        if (!transport) return { type: "noteEditEnded", noteId, released: false, saved: false };
        const reply = await transport.end({
          noteId,
          lease: message.lease,
          sequence: message.sequence,
          baseRevision: message.baseRevision,
          body: message.body
        });
        refreshEditor();
        return reply;
      }
      return { type: "timeout" };
    };
    const recordPreRestore = async (targetNoteId, body, revision, authorId) => {
      const currentPage = this.#page();
      if (!currentPage || targetNoteId !== noteId) return;
      const status = privateStore.inspectWorkspace(currentPage);
      if (!status.ok) throw new Error(t("JN.Notices.Incompatible"));
      const result = await privateStore.recordPreRestore(currentPage, noteId, {
        body,
        revision: Number.isInteger(revision) ? revision : 0,
        authorId: authorId || game.user?.id || "",
        at: Date.now()
      }, { expectedRev: status.rev });
      // The checkpoint moved the workspace rev; the restore save must re-begin on the new data,
      // and any editor open on another note must refresh its own transport too.
      transport = null;
      refreshEditor();
      return result;
    };
    return {
      request,
      recordPreRestore,
      close() {
        if (!ownsCoordinator || !coordinator) return;
        try { coordinator.release?.(); } catch { /* the lock may already be released */ }
        try { coordinator.dispose?.(); } catch { /* listener cleanup is best effort */ }
      }
    };
  }

  /** Shared history modal with workspace-local adapters; never touches shared history. */
  openHistory(noteId) {
    const page = this.page;
    const note = this.getNote(noteId);
    if (!page || !note) return null;
    const adapters = this.#historySession(noteId);
    let dialog;
    dialog = openHistoryDialog({
      noteId,
      note,
      list: () => privateStore.listHistory(page, noteId),
      recordPreRestore: adapters.recordPreRestore,
      requestEditReply: adapters.request,
      currentAuthorId: game.user?.id ?? "",
      isLocked: () => false,
      notify: (level, message) => ui.notifications?.[level]?.(message),
      onRestored: () => {
        try { this.reloadWorkspace(); } catch { /* app handles incompatible reload */ }
        this.onChange();
      },
      onClose: () => {
        adapters.close();
        if (this.historyDialog === dialog) this.historyDialog = null;
      },
      t
    });
    this.historyDialog = dialog;
    return dialog;
  }

  moveCard(id, x, y) {
    const card = this.workspace?.layout?.cards?.[id];
    if (!card || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    return this.#save(data => {
      const target = data.layout.cards[id];
      if (!target) return;
      const dx = x - (target.x ?? 0);
      const dy = y - (target.y ?? 0);
      const note = data.notes[id];
      const measured = this.canvas.cardBox(id);
      const origin = validAutoOrigin(target.autoSizeOrigin)
        ? target.autoSizeOrigin
        : originFromBox(measured ?? this.#box(target, note), target.rotation ?? 0);
      target.x = x;
      target.y = y;
      target.autoSizeOrigin = { x: origin.x + dx, y: origin.y + dy };
    });
  }

  moveCards(moves) {
    if (!Array.isArray(moves) || !moves.length) return false;
    return this.#save(data => {
      for (const move of moves) {
        const target = data.layout.cards[move?.noteId];
        if (!target || !Number.isFinite(move.x) || !Number.isFinite(move.y)) continue;
        const dx = move.x - (target.x ?? 0);
        const dy = move.y - (target.y ?? 0);
        const measured = this.canvas.cardBox(move.noteId);
        const origin = validAutoOrigin(target.autoSizeOrigin)
          ? target.autoSizeOrigin
          : originFromBox(measured ?? this.#box(target, data.notes[move.noteId]), target.rotation ?? 0);
        target.x = move.x;
        target.y = move.y;
        target.autoSizeOrigin = { x: origin.x + dx, y: origin.y + dy };
      }
    });
  }

  /** Resize enters manual sizing; automatic origin is retained for a later Auto toggle. */
  resizeCard(id, width, height) {
    if (!this.workspace?.layout?.cards?.[id]) return false;
    return this.#save(data => {
      const card = data.layout.cards[id];
      if (!card) return;
      card.sizing = {
        mode: "manual",
        width: clamp(width, 160, 800, 300),
        minHeight: clamp(height, 80, 1600, 120)
      };
    });
  }

  async deleteNotes(ids) {
    const noteIds = ids.filter(id => this.workspace?.notes?.[id]);
    if (!noteIds.length) return false;
    const undoId = foundry.utils.randomID();
    const deletedAt = Date.now();
    let pushed = null;
    let deleted = 0;
    const ok = await this.#save(data => {
      for (const id of noteIds) {
        const note = data.notes[id];
        if (!note) continue;
        // History stays with the trash entry; only permanent deletion removes it.
        data.trash.unshift({ note, card: data.layout.cards[id] ?? null, deletedAt, undoId });
        delete data.notes[id];
        delete data.layout.cards[id];
        deleted += 1;
      }
      if (deleted > 0) {
        pushed = { noteIds, undoId };
        this.history.push(pushed);
      }
    });
    if (!ok) {
      if (pushed) this.history = this.history.filter(entry => entry !== pushed);
      return false;
    }
    if (pushed) {
      while (this.history.length > 20) this.history.shift();
    } else {
      return false;
    }
    if (noteIds.includes(this.selectedNoteId)) this.selectedNoteId = null;
    this.canvas.clearSelection();
    ui.notifications?.info(t("JN.Delete.Notice", { count: deleted }));
    this.onChange();
    return true;
  }

  async deleteSelected() {
    const labelIds = this.getSelectedLabelIds();
    const noteIds = this.getSelectedNoteIds();
    if (!labelIds.length && !noteIds.length) return;
    if (noteIds.length > 1) {
      if (this.deleteConfirmPending) return;
      this.deleteConfirmPending = true;
      let confirmed;
      try {
        confirmed = await DialogV2.confirm({
          window: { title: t("JN.Delete.ConfirmTitle") },
          content: `<p>${t("JN.Delete.ConfirmMultiplePrivate", { count: noteIds.length })}</p>`
        });
      } finally {
        this.deleteConfirmPending = false;
      }
      if (!confirmed) return;
    }
    const undoId = foundry.utils.randomID();
    const deletedAt = Date.now();
    let pushed = null;
    let deleted = 0;
    const ok = await this.#save(data => {
      for (const id of labelIds) {
        const label = data.layout.labels[id];
        if (!label) continue;
        const ids = label.noteId && stampUrl(label.stamp)
          ? attachedStampIds(data.layout.labels, label.noteId) : [id];
        for (const removeId of ids) delete data.layout.labels[removeId];
      }
      for (const id of noteIds) {
        const note = data.notes[id];
        if (!note) continue;
        data.trash.unshift({ note, card: data.layout.cards[id] ?? null, deletedAt, undoId });
        delete data.notes[id];
        delete data.layout.cards[id];
        deleted += 1;
      }
      if (deleted > 0) {
        pushed = { noteIds, undoId };
        this.history.push(pushed);
      }
    });
    if (!ok) {
      if (pushed) this.history = this.history.filter(entry => entry !== pushed);
      return;
    }
    if (pushed) while (this.history.length > 20) this.history.shift();
    if (noteIds.includes(this.selectedNoteId)) this.selectedNoteId = null;
    this.canvas.clearSelection();
    if (deleted) ui.notifications?.info(t("JN.Delete.Notice", { count: deleted }));
    this.onChange();
  }

  undo() {
    const run = this.undoTail.then(() => this.#undoNow(), () => this.#undoNow());
    this.undoTail = run.then(() => undefined, () => undefined);
    return run;
  }

  async #undoNow() {
    // Wait for any in-flight delete/write so the delete's undo entry is already recorded.
    await this.writeTail;
    const deletion = this.history.at(-1);
    if (!deletion) return false;
    let restored = 0;
    const ok = await this.#save(data => {
      const keep = [];
      for (const entry of data.trash) {
        if (entry.undoId !== deletion.undoId) { keep.push(entry); continue; }
        data.notes[entry.note.id] = entry.note;
        if (entry.card) data.layout.cards[entry.note.id] = entry.card;
        restored += 1;
      }
      data.trash = keep;
    });
    // Consume the undo entry only after persistence succeeds and actually restored something.
    if (ok && restored > 0 && this.history.at(-1) === deletion) this.history.pop();
    this.onChange();
    return ok && restored > 0;
  }

  async restoreTrash(key) {
    const restoredUndoIds = new Set();
    const ok = await this.#save(data => {
      const keep = [];
      for (const entry of data.trash) {
        const matches = entry.undoId === key || (!entry.undoId && entry.note?.id === key);
        if (key && !matches) { keep.push(entry); continue; }
        data.notes[entry.note.id] = entry.note;
        if (entry.card) data.layout.cards[entry.note.id] = entry.card;
        if (entry.undoId) restoredUndoIds.add(entry.undoId);
      }
      data.trash = keep;
    });
    if (ok && restoredUndoIds.size) {
      this.history = this.history.filter(entry => !restoredUndoIds.has(entry.undoId));
    }
    this.onChange();
  }

  /** Emptying the trash permanently deletes those notes, their graph and private history. */
  async emptyTrash() {
    await this.#save(data => {
      const noteIds = new Set((data.trash ?? [])
        .map(entry => entry?.note?.id)
        .filter(id => typeof id === "string" && id));
      if (!noteIds.size) { data.trash = []; return; }
      const dependencies = layoutDependencies(data.layout, noteIds);
      for (const id of dependencies.labels) delete data.layout.labels?.[id];
      for (const id of dependencies.pins) delete data.layout.pins?.[id];
      for (const id of dependencies.pinLinks) delete data.layout.pinLinks?.[id];
      for (const id of noteIds) delete data.layout.cards?.[id];
      const removedPins = new Set(dependencies.pins.map(id => `p:${id}`));
      for (const note of Object.values(data.notes ?? {})) {
        const pruned = pruneNoteLinks(note, noteIds, removedPins);
        if (pruned.changed) note.links = pruned.links;
      }
      data.trash = [];
      const result = deletePrivateHistory(data, [...noteIds]);
      data.history = result.workspace.history;
    });
    this.onChange();
  }

  async openTrash() {
    const trashed = (this.workspace?.trash ?? [])
      .filter(entry => entry?.note?.id)
      .map(entry => ({ ...entry, key: entry.undoId ?? entry.note.id }));
    const grouped = new Map();
    for (const entry of trashed) {
      if (!grouped.has(entry.key)) grouped.set(entry.key, []);
      grouped.get(entry.key).push(entry);
    }
    const groups = [...grouped].map(([key, entries]) => {
      const note = entries[0]?.note;
      const view = note ? privateStore.noteView(this.page, note) : null;
      const label = view ? noteSearchLabel(view) : t("JN.Search.EmptyNote");
      const excerpt = view ? noteSearchExcerpt(view) : "";
      const author = view ? noteAuthorName(view) : "";
      const created = view ? noteDateText(view, "created") : "";
      const deletedAt = entries.find(entry => Number.isFinite(entry.deletedAt))?.deletedAt;
      const date = Number.isFinite(deletedAt)
        ? new Date(deletedAt).toLocaleString(game.i18n?.lang || undefined) : "";
      const meta = date
        ? t("JN.Trash.DeletedByYouAt", { date: esc(date) })
        : t("JN.Trash.MetadataUnknown");
      const details = [excerpt, author, created].filter(Boolean).join(" · ");
      const html = `
      <div class="jn-trash-row">
        <span class="jn-trash-title">${esc(label)}</span>
        ${details ? `<span class="jn-trash-excerpt">${esc(details)}</span>` : ""}
        <span class="jn-trash-meta">${meta}</span>
        <button type="button" class="jn-trash-restore" data-id="${key}">${t("JN.Common.Restore")}</button></div>`;
      const matches = query => !query.trim() || entries.some(entry => {
        const entryNote = entry?.note;
        const entryView = entryNote ? privateStore.noteView(this.page, entryNote) : null;
        return entryView
          ? noteMatchesQuery(entryView, query, noteAuthorName(entryView))
          : false;
      });
      return { key, html, matches };
    });
    await DialogV2.wait({
      window: { title: t("JN.Trash.Title") },
      content: `<label class="jn-trash-search-wrap">
          <input type="search" class="jn-trash-search" autocomplete="off"
            aria-label="${esc(t("JN.Trash.SearchLabel"))}" placeholder="${esc(t("JN.Trash.Search"))}">
        </label>
        <div class="jn-trash-results" role="region" aria-live="polite" aria-label="${esc(t("JN.Trash.Title"))}"></div>` +
        (groups.length ? `<button type="button" class="jn-trash-empty">${t("JN.Trash.EmptyButton")}</button>` : ""),
      buttons: [{ action: "close", label: t("JN.Common.Close"), default: true }],
      rejectClose: false,
      render: (event, dialog) => {
        const root = dialog.element;
        const input = root.querySelector(".jn-trash-search");
        const results = root.querySelector(".jn-trash-results");
        const paint = query => {
          if (!groups.length) {
            results.innerHTML = `<p class="journalinator-empty jn-trash-empty-message">${t("JN.Trash.Empty")}</p>`;
            return;
          }
          const filtered = groups.filter(group => group.matches(query));
          if (!filtered.length) {
            results.innerHTML = `<p class="journalinator-empty jn-trash-no-match">${t("JN.Trash.NoMatches")}</p>`;
            return;
          }
          results.innerHTML = `<p class="jn-trash-hint">${t("JN.Trash.RecoverableHint")}</p>
            <div class="jn-trash-list">${filtered.map(group => group.html).join("")}</div>`;
          results.querySelectorAll(".jn-trash-restore").forEach(button => {
            button.addEventListener("click", async () => {
              await this.restoreTrash(button.dataset.id);
              dialog.close();
            });
          });
        };
        input?.addEventListener("input", () => paint(input.value));
        paint("");
        root.querySelector(".jn-trash-empty")?.addEventListener("click", async () => {
          const confirmed = await DialogV2.confirm({
            window: { title: t("JN.Trash.EmptyConfirmTitle") },
            content: `<p>${t("JN.Trash.EmptyConfirm")}</p>`
          });
          if (confirmed) await this.emptyTrash();
          dialog.close();
        });
      }
    });
  }

  /** In-memory v2 clipboard for the private canvas. */
  copyNotes(ids) {
    const entries = (Array.isArray(ids) ? ids : [])
      .map(id => this.workspace?.notes?.[id])
      .filter(Boolean)
      .map(note => {
        const creationTypeId = normalizeCreationTypeId(note.creationTypeId);
        return {
          body: note.body,
          layout: note.layout,
          skin: resolveSkin(note.skin),
          template: normalizeTemplateMeta(note.template),
          ...(creationTypeId ? { creationTypeId } : {}),
          ...(note.appearance && typeof note.appearance === "object"
            ? { appearance: JSON.parse(JSON.stringify(note.appearance)) } : {})
        };
      });
    if (!entries.length) return false;
    this.clipboard = entries;
    this.onCopy?.(entries);
    ui.notifications?.info(t("JN.Clipboard.Copied", { count: entries.length }));
    return true;
  }

  async pasteNotes(entries, { x = 0, y = 0 } = {}) {
    if (!this.page || !Array.isArray(entries) || !entries.length) return [];
    const ids = [];
    const ok = await this.#save(data => {
      for (const entry of entries) {
        const { note, card } = privateStore.makeNote({
          body: typeof entry?.body === "string" ? entry.body : "",
          layout: entry?.layout === "profile" ? "profile" : "plain",
          skin: entry?.skin ?? null,
          template: normalizeTemplateMeta(entry?.template),
          creationTypeId: entry?.creationTypeId ?? null,
          appearance: entry?.appearance && typeof entry.appearance === "object"
            ? entry.appearance : null,
          x, y,
          cards: data.layout.cards,
          notes: data.notes
        });
        data.notes[note.id] = note;
        data.layout.cards[note.id] = card;
        ids.push(note.id);
      }
    });
    if (!ok || !ids.length) return [];
    this.selectedNoteId = ids.at(-1);
    this.onChange();
    return ids;
  }

  async pasteClipboard(position = {}) {
    if (!this.clipboard.length) return [];
    return this.pasteNotes(this.clipboard, position);
  }

  async destroy() {
    this.#flushViewport();
    try { this.historyDialog?.close?.(); } catch { /* best effort */ }
    this.historyDialog = null;
    try {
      await this.editor.destroy();
    } catch (error) {
      console.error("Journalinator: private editor teardown failed", error);
    }
    this.canvas.disconnectGeometry?.();
    this.canvas.root.remove();
    this.editor.root.remove();
  }

  #anchorPoint(value) {
    return Math.min(1, Math.max(0, value));
  }

  /** Pins are an optional world feature; an unset legacy setting still means enabled. */
  #pinsEnabled() {
    try {
      return game.settings?.get?.("fvtt-journalinator", "pinsEnabled") !== false;
    } catch {
      return true;
    }
  }

  /** Own/valid anchor on a private card, never a prototype or dotted-path lookup. */
  #cardAnchor(card, anchorId) {
    return validAnchorId(anchorId) && card?.anchors && Object.hasOwn(card.anchors, anchorId)
      ? card.anchors[anchorId] : null;
  }

  /** Note id named by a private pin ref (`p:pinId` or `n:noteId:anchorId`). */
  #pinRefNoteId(ref, data = this.workspace) {
    if (typeof ref !== "string") return "";
    if (ref.startsWith("p:")) {
      return data?.layout?.pins?.[ref.slice(2)]?.noteId ?? "";
    }
    if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      return split > 0 ? ref.slice(2, split) : "";
    }
    return "";
  }

  /** Another tab (or stale local lock) owns this private note's editor lock. */
  #noteLockedByOther(noteId) {
    const page = this.#page();
    if (!page || !noteId) return false;
    const existing = findPrivateCoordinator(page.id, noteId);
    const coordinator = existing ?? new PrivateEditCoordinator({
      worldId: game.world?.id ?? "",
      userId: game.user?.id ?? "",
      workspacePageId: page.id,
      noteId
    });
    let state;
    try {
      state = coordinator.state();
    } finally {
      if (!existing) {
        try { coordinator.dispose(); } catch { /* listener cleanup is best effort */ }
      }
    }
    return !!state?.held && !state?.byUs;
  }

  /**
   * True when any private link (including a trashed note's link, which returns on restore)
   * references this note's canonical main anchor as an endpoint or route waypoint.
   */
  #mainPinReferenced(noteId, data = this.workspace) {
    if (!data || !noteId) return false;
    const owners = [
      ...Object.values(data.notes ?? {}),
      ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)
    ];
    for (const note of owners) {
      for (const link of note.links ?? []) {
        if (note.id === noteId && link.sourceAnchorId === "main") return true;
        if (link.targetId === noteId && link.targetAnchorId === "main") return true;
        if ((link.routeAnchors ?? []).some(entry =>
          entry?.noteId === noteId && entry?.anchorId === "main")) return true;
        if (link.sourcePinRef === `n:${noteId}:main` || link.targetPinRef === `n:${noteId}:main`) {
          return true;
        }
      }
    }
    const mainRef = `n:${noteId}:main`;
    for (const link of Object.values(data.layout?.pinLinks ?? {})) {
      if (link.source === mainRef || link.target === mainRef) return true;
    }
    return false;
  }

  /** A minor anchor is safe to delete only when no private link still names it. */
  #anchorReferenced(noteId, anchorId, data) {
    const owners = [
      ...Object.values(data.notes ?? {}),
      ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)
    ];
    for (const note of owners) {
      for (const link of note.links ?? []) {
        if (note.id === noteId && link.sourceAnchorId === anchorId) return true;
        if (link.targetId === noteId && link.targetAnchorId === anchorId) return true;
        if ((link.routeAnchors ?? []).some(entry =>
          entry?.noteId === noteId && entry?.anchorId === anchorId)) return true;
        if (link.sourcePinRef === `n:${noteId}:${anchorId}`
            || link.targetPinRef === `n:${noteId}:${anchorId}`) return true;
      }
    }
    const anchorRef = `n:${noteId}:${anchorId}`;
    for (const link of Object.values(data?.layout?.pinLinks ?? {})) {
      if (link.source === anchorRef || link.target === anchorRef) return true;
    }
    return false;
  }

  /**
   * Applies one anchor reference/spec pair from a canvas link gesture. Existing ids win; a new
   * minor spec is materialized locally because private workspaces have no GM write authority
   * round-trip. A spec landing on an existing minor reuses that pin instead of stacking another.
   * Returns the anchor id (or "" when neither is usable).
   */
  #linkAnchor(data, noteId, anchorId, spec, pinAppearance = null) {
    const card = data.layout.cards[noteId];
    if (!card) return "";
    if (validAnchorId(anchorId) && this.#cardAnchor(card, anchorId)) {
      if (anchorId === "main" && resolveAttachment(data.notes[noteId]).mainPinEnabled === false) {
        return "";
      }
      return anchorId;
    }
    // With pins disabled, existing anchors remain usable render data but a link gesture must not
    // silently materialize a new minor. The plain point/side fallback is used instead.
    if (!this.#pinsEnabled()) return "";
    if (spec?.kind !== "minor" || !Number.isFinite(spec.x) || !Number.isFinite(spec.y)) return "";
    const box = this.#box(card, data.notes[noteId]);
    const reuse = nearestMinorAnchor(box, card.anchors ?? {}, spec);
    if (reuse) return reuse.id;
    const anchors = { ...(card.anchors ?? {}) };
    if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) return "";
    const id = `minor-${foundry.utils.randomID()}`;
    const point = minorOnEdge(spec, box);
    anchors[id] = {
      kind: "minor",
      x: point.x,
      y: point.y,
      createdBy: this.page ? privateStore.ownerId(this.page) || "" : "",
      ...(pinAppearance ? { appearance: JSON.parse(JSON.stringify(pinAppearance)) } : {})
    };
    card.anchors = anchors;
    return id;
  }

  async createLink(sourceId, targetId, ports) {
    if (sourceId === targetId) return;
    if (this.#noteLockedByOther(sourceId) || this.#noteLockedByOther(targetId)) return false;
    let appearance, pinAppearance;
    try {
      appearance = validatedCreationAppearance(await this.resolveCreationAppearance?.("link"),
        { allowedCategories: ["link"] });
      pinAppearance = validatedCreationAppearance(await this.resolveCreationAppearance?.("pin"),
        { allowedCategories: ["pin"] });
    } catch { return false; }
    return this.#save(data => {
      const source = data.notes[sourceId];
      if (!source || !data.notes[targetId]) return false;
      const anchors = linkAnchors(ports);
      const sourceAnchorId = this.#linkAnchor(data, sourceId, ports?.sourceAnchorId, ports?.sourceAnchor,
        pinAppearance);
      const targetAnchorId = this.#linkAnchor(data, targetId, ports?.targetAnchorId, ports?.targetAnchor,
        pinAppearance);
      const external = { sourceAnchorId, targetAnchorId };
      const existing = source.links.find(link => link.targetId === targetId);
      if (existing) {
        if (!anchors.sourcePoint || !anchors.targetPoint) return false;
        Object.assign(existing, anchors, external, { origin: "drawn", edited: true });
        return;
      }
      source.links.push({
        id: foundry.utils.randomID(), targetId, ...anchors, ...external,
        ...defaultLinkCosmetics(), routeAnchors: [],
        label: "", direction: "one", color: "", lineStyle: "solid",
        origin: "drawn", edited: false, createdBy: this.page ? privateStore.ownerId(this.page) || "" : "",
        ...(appearance ? { appearance } : {})
      });
    });
  }

  /**
   * One all-or-nothing private pin batch delete. Every ref is validated (existence, owner,
   * minor-only anchor, live note) before the single workspace save mutates anything.
   */
  async deletePins(refs) {
    if (!this.#pinsEnabled()) return false;
    if (!this.workspace || !Array.isArray(refs) || !refs.length || refs.length > 2000) return false;
    const layout = this.workspace.layout ?? {};
    const pins = layout.pins ?? {};
    const seen = new Set();
    const removals = [];
    for (const ref of refs) {
      if (typeof ref !== "string" || !ref || seen.has(ref)) return false;
      seen.add(ref);
      if (ref.startsWith("p:")) {
        const id = ref.slice(2);
        const pin = pins[id];
        if (!validAnchorId(id) || !pin || pin.isDefault) return false;
        if (pin.noteId && !this.workspace.notes?.[pin.noteId]) return false;
        removals.push({ ref, kind: "p", id, ownerId: pin.noteId ?? "" });
      } else if (ref.startsWith("n:")) {
        const split = ref.indexOf(":", 2);
        if (split < 0) return false;
        const ownerId = ref.slice(2, split), anchorId = ref.slice(split + 1);
        const anchor = layout.cards?.[ownerId]?.anchors?.[anchorId];
        if (!this.workspace.notes?.[ownerId] || !validAnchorId(anchorId)
            || anchor?.kind !== "minor") return false;
        removals.push({ ref, kind: "n", ownerId, anchorId });
      } else return false;
    }
    const owners = new Set(removals.map(rem => rem.ownerId).filter(Boolean));
    // Any note whose links/pin-links change is part of the lock set, mirroring the shared path.
    for (const note of Object.values(this.workspace.notes ?? {})) {
      for (const link of note.links ?? []) {
        if (seen.has(link.sourcePinRef) || seen.has(link.targetPinRef)) owners.add(note.id);
        for (const rem of removals) {
          if (rem.kind !== "n") continue;
          if (note.id === rem.ownerId && link.sourceAnchorId === rem.anchorId) owners.add(note.id);
          if (link.targetId === rem.ownerId && link.targetAnchorId === rem.anchorId) owners.add(note.id);
        }
      }
    }
    for (const link of Object.values(this.workspace.layout?.pinLinks ?? {})) {
      if (!seen.has(link.source) && !seen.has(link.target)) continue;
      for (const ref of [link.source, link.target]) {
        const noteId = this.#pinRefNoteId(ref);
        if (noteId && this.workspace.notes?.[noteId]) owners.add(noteId);
      }
    }
    if ([...owners].some(id => this.#noteLockedByOther(id))) return false;
    return this.#save(data => {
      // Re-validate against the cloned workspace before the first mutation.
      for (const rem of removals) {
        if (rem.kind === "p") {
          if (!data.layout.pins?.[rem.id] || data.layout.pins[rem.id].isDefault) return false;
        } else if (data.layout.cards?.[rem.ownerId]?.anchors?.[rem.anchorId]?.kind !== "minor") return false;
      }
      for (const rem of removals) {
        if (rem.kind === "p") {
          delete data.layout.pins[rem.id];
          continue;
        }
        delete data.layout.cards[rem.ownerId].anchors[rem.anchorId];
      }
      for (const [id, link] of Object.entries(data.layout.pinLinks ?? {})) {
        if (seen.has(link.source) || seen.has(link.target)) delete data.layout.pinLinks[id];
      }
      for (const note of Object.values(data.notes ?? {})) {
        note.links = (note.links ?? []).filter(link => {
          if (seen.has(link.sourcePinRef) || seen.has(link.targetPinRef)) return false;
          for (const rem of removals) {
            if (rem.kind !== "n") continue;
            if (note.id === rem.ownerId && link.sourceAnchorId === rem.anchorId) return false;
            if (link.targetId === rem.ownerId && link.targetAnchorId === rem.anchorId) return false;
          }
          return true;
        });
      }
      for (const entry of data.trash ?? []) {
        const note = entry?.note;
        if (!note) continue;
        note.links = (note.links ?? []).filter(link => {
          if (seen.has(link.sourcePinRef) || seen.has(link.targetPinRef)) return false;
          for (const rem of removals) {
            if (rem.kind !== "n") continue;
            if (note.id === rem.ownerId && link.sourceAnchorId === rem.anchorId) return false;
            if (link.targetId === rem.ownerId && link.targetAnchorId === rem.anchorId) return false;
          }
          return true;
        });
      }
    });
  }

  async boardPinAction(action) {
    if (!this.#pinsEnabled()) return false;
    if (!this.workspace || !["add", "move", "connect", "delete", "updateLink", "deleteLink"].includes(action?.type)) return false;
    let appearance = null;
    if (action.type === "add" || action.type === "connect") {
      const category = action.type === "add" ? "pin" : "link";
      try {
        appearance = validatedCreationAppearance(await this.resolveCreationAppearance?.(category),
          { allowedCategories: [category] });
      } catch { return false; }
    }
    return this.#save(data => {
      const layout = data.layout;
      layout.pins ??= {};
      layout.pinLinks ??= {};
      const boxes = new Map(Object.entries(layout.cards).map(([id, card]) => [
        id, this.#box(card, data.notes[id])
      ]));
      if (action.type === "add") {
        if (action.noteId && !layout.cards[action.noteId]) return false;
        if (action.noteId && this.#noteLockedByOther(action.noteId)) return false;
        if (!validPinPosition(action.noteId, action.x, action.y)) return false;
        if (Object.keys(layout.pins).length >= 2000) return false;
        const id = foundry.utils.randomID();
        layout.pins[id] = { noteId: action.noteId ?? "", x: action.x, y: action.y,
          isDefault: false, ...(appearance ? { appearance } : {}) };
        return;
      }
      if (action.type === "connect") {
        if (action.source === action.target || !resolvePin(action.source, layout, boxes)
            || !resolvePin(action.target, layout, boxes)) return false;
        const connectOwners = [
          this.#pinRefNoteId(action.source, data), this.#pinRefNoteId(action.target, data)
        ].filter(Boolean);
        if ([...new Set(connectOwners)].some(id => this.#noteLockedByOther(id))) return false;
        if (Object.values(layout.pinLinks).some(link => link.source === action.source
            && link.target === action.target || link.source === action.target
            && link.target === action.source)) return false;
        if (Object.keys(layout.pinLinks).length >= 4000) return false;
        layout.pinLinks[foundry.utils.randomID()] = {
          ...normalizePinLink({ source: action.source, target: action.target }, action.style),
          ...(appearance ? { appearance } : {})
        };
        return;
      }
      if (action.type === "updateLink" || action.type === "deleteLink") {
        if (!validAnchorId(action.linkId) || !Object.hasOwn(layout.pinLinks, action.linkId)) return false;
        const link = layout.pinLinks[action.linkId];
        for (const ref of [link.source, link.target]) {
          const owner = this.#pinRefNoteId(ref);
          if (owner && this.#noteLockedByOther(owner)) return false;
        }
        if (action.type === "deleteLink") delete layout.pinLinks[action.linkId];
        else layout.pinLinks[action.linkId] = normalizePinLink(layout.pinLinks[action.linkId], action.fields);
        return;
      }
      if (action.type === "delete") {
        const ref = action.ref;
        if (typeof ref !== "string" || ref.length > 200) return false;
        let oldNoteId = "", anchorId = "";
        if (ref.startsWith("p:")) {
          const id = ref.slice(2);
          if (!validAnchorId(id) || !Object.hasOwn(layout.pins, id)
              || layout.pins[id].isDefault) return false;
          if (layout.pins[id].noteId && this.#noteLockedByOther(layout.pins[id].noteId)) return false;
          delete layout.pins[id];
        } else if (ref.startsWith("n:")) {
          const split = ref.indexOf(":", 2);
          if (split < 0) return false;
          oldNoteId = ref.slice(2, split);
          anchorId = ref.slice(split + 1);
          if (!this.workspace.notes?.[oldNoteId] || !validAnchorId(anchorId)
              || this.#noteLockedByOther(oldNoteId)) return false;
          const anchors = layout.cards[oldNoteId]?.anchors;
          if (anchors?.[anchorId]?.kind !== "minor") return false;
          delete anchors[anchorId];
        } else return false;
        const cleanupOwners = [
          ...Object.values(data.notes ?? {}),
          ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)
        ];
        const affected = new Set(oldNoteId ? [oldNoteId] : []);
        for (const note of cleanupOwners) {
          for (const link of note.links ?? []) {
            if (link.sourcePinRef === ref || link.targetPinRef === ref
                || (oldNoteId && note.id === oldNoteId && link.sourceAnchorId === anchorId)
                || (oldNoteId && link.targetId === oldNoteId && link.targetAnchorId === anchorId)) {
              affected.add(note.id);
            }
          }
        }
        for (const link of Object.values(layout.pinLinks)) {
          if (link.source !== ref && link.target !== ref) continue;
          for (const endpoint of [link.source, link.target]) {
            const owner = this.#pinRefNoteId(endpoint, data);
            if (owner) affected.add(owner);
          }
        }
        if ([...affected].some(id => this.#noteLockedByOther(id))) return false;
        for (const [id, link] of Object.entries(layout.pinLinks)) {
          if (link.source === ref || link.target === ref) delete layout.pinLinks[id];
        }
        for (const note of cleanupOwners) {
          note.links = (note.links ?? []).filter(link => link.sourcePinRef !== ref
            && link.targetPinRef !== ref
            && !(note.id === oldNoteId && link.sourceAnchorId === anchorId)
            && !(link.targetId === oldNoteId && link.targetAnchorId === anchorId));
        }
        return;
      }
      if (action.noteId && !layout.cards[action.noteId]) return false;
      if (action.noteId && this.#noteLockedByOther(action.noteId)) return false;
      if (!validPinPosition(action.noteId, action.x, action.y)) return false;
      const ref = action.ref;
      const previousOwner = this.#pinRefNoteId(ref, data);
      if (previousOwner && this.#noteLockedByOther(previousOwner)) return false;
      let id = ref?.startsWith("p:") ? ref.slice(2) : "";
      let convertedAppearance = null;
      if (!id && ref?.startsWith("n:")) {
        const split = ref.indexOf(":", 2);
        if (split < 0) return false;
        const oldNoteId = ref.slice(2, split), anchorId = ref.slice(split + 1);
        if (!data.notes?.[oldNoteId] || !validAnchorId(anchorId)
            || this.#noteLockedByOther(oldNoteId)) return false;
        const card = layout.cards[oldNoteId], anchor = card?.anchors?.[anchorId];
        if (!anchor || anchor.kind !== "minor") return false;
        convertedAppearance = anchor.appearance && typeof anchor.appearance === "object"
          ? JSON.parse(JSON.stringify(anchor.appearance)) : null;
        if (Object.keys(layout.pins).length >= 2000) return false;
        id = foundry.utils.randomID();
        delete card.anchors[anchorId];
        const newRef = boardPinRef(id);
        const owners = [
          ...Object.values(data.notes ?? {}),
          ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)
        ];
        const affected = new Set([oldNoteId]);
        for (const note of owners) {
          for (const link of note.links ?? []) {
            if ((note.id === oldNoteId && link.sourceAnchorId === anchorId)
                || (link.targetId === oldNoteId && link.targetAnchorId === anchorId)) {
              affected.add(note.id);
            }
          }
        }
        for (const link of Object.values(layout.pinLinks)) {
          if (link.source !== ref && link.target !== ref) continue;
          for (const endpoint of [link.source, link.target]) {
            const owner = this.#pinRefNoteId(endpoint, data);
            if (owner) affected.add(owner);
          }
        }
        if ([...affected].some(owner => this.#noteLockedByOther(owner))) return false;
        for (const note of owners) for (const link of note.links ?? []) {
          if (note.id === oldNoteId && link.sourceAnchorId === anchorId) {
            link.sourcePinRef = newRef;
            link.sourceAnchorId = "";
          }
          if (link.targetId === oldNoteId && link.targetAnchorId === anchorId) {
            link.targetPinRef = newRef;
            link.targetAnchorId = "";
          }
          if (Array.isArray(link.routeAnchors)) {
            link.routeAnchors = link.routeAnchors.filter(entry =>
              !(entry?.noteId === oldNoteId && entry?.anchorId === anchorId));
          }
        }
        for (const link of Object.values(layout.pinLinks)) {
          if (link.source === ref) link.source = newRef;
          if (link.target === ref) link.target = newRef;
        }
      } else if (!validAnchorId(id) || !Object.hasOwn(layout.pins, id)) return false;
      layout.pins[id] = {
        ...(layout.pins[id] ?? {}), noteId: action.noteId ?? "", x: action.x, y: action.y,
        isDefault: false,
        ...(layout.pins[id]?.appearance ? {} : (convertedAppearance ? { appearance: convertedAppearance } : {}))
      };
    });
  }

  async addCardAnchor(noteId, anchor = {}) {
    if (!this.#pinsEnabled() || this.#noteLockedByOther(noteId)) return null;
    const card = this.workspace?.layout?.cards?.[noteId];
    if (!card) return null;
    if (anchor.kind !== "minor" || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) return null;
    if (Object.keys(card.anchors ?? {}).length >= MAX_CARD_ANCHORS) return null;
    const currentBox = this.#box(card, this.workspace.notes[noteId]);
    const reuse = nearestMinorAnchor(currentBox,
      card.anchors ?? {}, minorOnEdge(anchor, currentBox));
    if (reuse) return reuse.id;
    let appearance;
    try {
      appearance = validatedCreationAppearance(await this.resolveCreationAppearance?.("pin"),
        { allowedCategories: ["pin"] });
    } catch { return null; }
    const id = `minor-${foundry.utils.randomID()}`;
    const ok = await this.#save(data => {
      const target = data.layout.cards[noteId];
      if (!target) return false;
      const anchors = { ...(target.anchors ?? {}) };
      if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) return false;
      const point = minorOnEdge(anchor, this.#box(target, data.notes[noteId]));
      anchors[id] = {
        kind: "minor",
        x: point.x,
        y: point.y,
        createdBy: this.page ? privateStore.ownerId(this.page) || "" : "",
        ...(appearance ? { appearance } : {})
      };
      target.anchors = anchors;
    });
    return ok ? id : null;
  }

  async moveCardAnchor(noteId, anchorId, x, y) {
    if (!this.#pinsEnabled() || this.#noteLockedByOther(noteId)) return false;
    if (!validAnchorId(anchorId) || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    return this.#save(data => {
      const card = data.layout.cards[noteId];
      const anchor = this.#cardAnchor(card, anchorId);
      if (!anchor || anchor.kind === "main") return false;
      const box = this.#box(card, data.notes[noteId]);
      const moved = minorOnEdge({ ...anchor, x, y }, box);
      const anchors = { ...(card.anchors ?? {}) };
      anchors[anchorId] = moved;
      card.anchors = anchors;
      const side = anchorSide(moved, box);
      // Keep every private link (including a trashed owner's, which returns on restore) pointing
      // at the moved anchor through its normalized point/side fallback.
      const owners = [
        ...Object.values(data.notes ?? {}),
        ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)
      ];
      for (const owner of owners) {
        for (const link of owner.links ?? []) {
          if (owner.id === noteId && link.sourceAnchorId === anchorId) {
            link.sourcePoint = { x: moved.x, y: moved.y };
            if (side) link.sourceSide = side;
          }
          if (link.targetId === noteId && link.targetAnchorId === anchorId) {
            link.targetPoint = { x: moved.x, y: moved.y };
            if (side) link.targetSide = side;
          }
        }
      }
    });
  }

  async removeCardAnchor(noteId, anchorId) {
    if (!this.#pinsEnabled() || this.#noteLockedByOther(noteId)) return false;
    if (!validAnchorId(anchorId) || !this.workspace?.layout?.cards?.[noteId]) return false;
    if (this.#anchorReferenced(noteId, anchorId, this.workspace)) return false;
    return this.#save(data => {
      const card = data.layout.cards[noteId];
      const anchor = this.#cardAnchor(card, anchorId);
      if (!card || !anchor || anchor.kind === "main") return false;
      if (this.#anchorReferenced(noteId, anchorId, data)) return false;
      const anchors = { ...(card.anchors ?? {}) };
      delete anchors[anchorId];
      card.anchors = anchors;
    });
  }

  async setMainPinEnabled(noteId, enabled) {
    if (typeof enabled !== "boolean" || !this.workspace?.notes?.[noteId]) return false;
    if (!this.#pinsEnabled() || this.#noteLockedByOther(noteId)) return false;
    // Private workspaces have no link-redistribution engine. Disabling while links still point
    // at `main` would leave them dangling forever, so this remains a shared-canvas-only action;
    // the editor qualifies the toggle instead of pretending it works here.
    if (!enabled && this.#mainPinReferenced(noteId)) {
      ui.notifications?.warn(t("JN.Pin.PrivateSharedOnly"));
      return false;
    }
    return this.updateNote(noteId, { attachment: { mainPinEnabled: enabled } });
  }

  async updateLink(noteId, linkId, fields = {}) {
    const current = this.workspace?.notes?.[noteId]?.links.find(item => item.id === linkId);
    if (!current) return false;
    const affected = [noteId, current.targetId,
      ...(current.routeAnchors ?? []).map(entry => entry?.noteId).filter(Boolean)];
    if ([...new Set(affected)].some(id => this.#noteLockedByOther(id))) return false;
    return this.#save(data => {
      const link = data.notes[noteId]?.links.find(item => item.id === linkId);
      if (!link) return false;
      const sourceCard = data.layout.cards[noteId];
      const targetCard = data.layout.cards[link.targetId];
      const sourceAnchorChange = typeof fields.sourceAnchorId === "string";
      const targetAnchorChange = typeof fields.targetAnchorId === "string";
      // Reject a dotted/prototype/malformed id before any cosmetic field is applied. A valid id
      // that simply has no local pin yet is kept as legacy data (its fallback point/side stays).
      if (sourceAnchorChange && fields.sourceAnchorId !== ""
          && !validAnchorId(fields.sourceAnchorId)) return false;
      if (targetAnchorChange && fields.targetAnchorId !== ""
          && !validAnchorId(fields.targetAnchorId)) return false;
      if (sourceAnchorChange && fields.sourceAnchorId === "main"
          && resolveAttachment(data.notes[noteId]).mainPinEnabled === false) return false;
      if (targetAnchorChange && fields.targetAnchorId === "main"
          && resolveAttachment(data.notes[link.targetId]).mainPinEnabled === false) return false;
      if (typeof fields.label === "string") link.label = fields.label.slice(0, 200);
      if (["none", "one", "two"].includes(fields.direction)) link.direction = fields.direction;
      if (isLinkColor(fields.color)) link.color = normalizeLinkColor(fields.color);
      if (fields.lineStyle === "solid" || fields.lineStyle === "dashed") link.lineStyle = fields.lineStyle;
      if (LINK_MATERIALS.includes(fields.material)) link.material = fields.material;
      if (Number.isFinite(fields.thickness)) {
        link.thickness = Math.min(LINK_THICKNESS.max, Math.max(LINK_THICKNESS.min, fields.thickness));
      }
      if (Number.isFinite(fields.slack)) {
        link.slack = Math.min(LINK_SLACK.max, Math.max(LINK_SLACK.min, fields.slack));
      }
      if (LINK_PATTERNS.includes(fields.pattern)) {
        link.pattern = fields.pattern;
        if (fields.lineStyle === undefined) {
          link.lineStyle = fields.pattern === "interrupted" ? "dashed" : "solid";
        }
      }
      if (LINK_ENDS.includes(fields.ends)) link.ends = fields.ends;
      if (typeof fields.secondaryColor === "string") {
        link.secondaryColor = isLinkColor(fields.secondaryColor)
          ? normalizeLinkColor(fields.secondaryColor) : "";
      }
      // Anchor ids are cosmetic attachment points; link identity and target are never editable
      // here. A changed anchor also refreshes its point/side fallback for hidden/later exports.
      if (sourceAnchorChange) {
        link.sourceAnchorId = fields.sourceAnchorId;
        const anchor = this.#cardAnchor(sourceCard, fields.sourceAnchorId);
        if (anchor) {
          link.sourcePoint = { x: anchor.x, y: anchor.y };
          link.sourceSide = anchorSide(anchor, this.#box(sourceCard, data.notes[noteId]));
        }
      }
      if (targetAnchorChange) {
        link.targetAnchorId = fields.targetAnchorId;
        const anchor = this.#cardAnchor(targetCard, fields.targetAnchorId);
        if (anchor) {
          link.targetPoint = { x: anchor.x, y: anchor.y };
          link.targetSide = anchorSide(anchor, this.#box(targetCard, data.notes[link.targetId]));
        }
      }
      const pins = moveThreadPin(link.pins, fields.pinMove);
      if (pins) link.pins = pins;
      link.edited = true;
    });
  }

  async deleteLink(noteId, linkId) {
    const current = this.workspace?.notes?.[noteId]?.links.find(item => item.id === linkId);
    if (!current) return false;
    const affected = [noteId, current.targetId,
      ...(current.routeAnchors ?? []).map(entry => entry?.noteId).filter(Boolean)];
    if ([...new Set(affected)].some(id => this.#noteLockedByOther(id))) return false;
    return this.#save(data => {
      const note = data.notes[noteId];
      if (!note) return false;
      note.links = note.links.filter(link => link.id !== linkId);
      const owners = [...Object.values(data.notes ?? {}),
        ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)];
      for (const { noteId: id, anchors } of pruneAnchorRegistry(data.layout.cards, owners)) {
        data.layout.cards[id].anchors = anchors;
      }
    });
  }

}
