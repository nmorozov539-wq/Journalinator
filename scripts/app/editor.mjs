/**
 * In-place shared note editor.
 *
 * One continuous Markdown source surface replaces the old paragraph/block editor. This
 * class owns the editor lifecycle, source-surface DOM/input, image insertion, lease hooks
 * and close. Its separable pieces live in `editor/session-id.mjs` (per-tab/per-page ids),
 * `editor/status.mjs`
 * (status-copy/action policy) and `editor/draft-recovery.mjs` (the interactive recovery
 * loop); the stable exports are re-exported here. Selected-note controls live in the canvas
 * right-side column (`selection-bar.mjs`), not on the paper: there is no horizontal
 * toolbar, add-title ghost or Done action. It composes the approved T6a `NoteEditorSession`
 * and `DraftStore` with the T4a socket adapter, but does not mount the canvas, render
 * cards, size the paper or register board shortcuts. T8 supplies the host; tests inject a
 * fake transport.
 *
 * Constructor options:
 * - `transport`       NoteEditTransport. Omit to lazily build the socket adapter.
 * - `drafts`          DraftStore. Omit for the default per-origin/world/user store; `null` disables.
 * - `claimResolutions` ClaimResolutionStore for durable resolved/dismissed claims (default scoped).
 * - `onState(status)` Called after every session status change.
 * - `onClose(info)`   Called after a successful close with `{noteId, reason, result}`.
 * - `onRequestEdit(id)` Host hint after a forced/lost lease, so it can request editing again.
 * - `onSend(event)`   Reserved host observer for outgoing editor activity (transport is authoritative).
 * - `onNoteChanged(info)` Called after acknowledged saves and appearance changes.
 * - `t`               Translation function; defaults to `../i18n.mjs`.
 * - `now`             Clock function for session/draft timestamps.
 * - `imageDialog`     Test/host override returning `{src, alt, markdown}` or `null`.
 */

import { notesStore } from "../store/notes-store.mjs";
import { registerEditorDocument, unregisterEditorDocument } from "../edit-session.mjs";
import { NoteEditorSession } from "../editor/session.mjs";
import { DraftStore } from "../editor/drafts.mjs";
import { SourceSurface } from "../editor/source-surface.mjs";
import { ImageEditor, standaloneImageInsertionInText } from "../editor/image-editor.mjs";
import { createSecondaryRow } from "../editor/toolbar.mjs";
import { copyToClipboard } from "../editor/recovery.mjs";
import { createSocketTransport } from "../editor/socket-transport.mjs";
import { parseDocument } from "../document/parse.mjs";
import { imageSections } from "../document/image-layout.mjs";
import { normalizeTemplateMeta } from "../templates.mjs";
import { buildImageDialog, buildImageMarkdown, imageInsertionForBody, validateImageSource } from "./image-dialog.mjs";
import { directPastedImageUrl, isDataImageUrl, pastedHttpUrl, probeImageUrl } from "../image-url.mjs";
import { resolveSkin } from "../skins/registry.mjs";
import { t as defaultT } from "../i18n.mjs";
import { getTabSessionId, randomId } from "./editor/session-id.mjs";
import { STATUS_KEYS, statusPresentation } from "./editor/status.mjs";
import { recoverDraft } from "./editor/draft-recovery.mjs";
import { ClaimResolutionStore } from "./editor/claim-recovery.mjs";

export { TAB_SESSION_ID_KEY, getTabSessionId } from "./editor/session-id.mjs";

const MAX_BODY_LENGTH = 200000;

function normalizeNote(noteId, raw) {
  if (!raw) return null;
  const system = raw.system ?? raw;
  if (!system || typeof system !== "object") return null;
  return {
    noteId: raw.noteId ?? raw._id ?? raw.id ?? noteId,
    revision: Number.isInteger(system.revision) ? system.revision : 0,
    body: typeof system.body === "string" ? system.body : "",
    layout: system.layout === "profile" ? "profile" : "plain",
    skin: system.skin ?? raw.skin ?? null,
    template: normalizeTemplateMeta(system.template),
    deleted: system.deleted === true || raw.deleted === true
  };
}

function isNonEmptyTitle(parsed) {
  return Boolean(parsed?.title?.present && parsed.title.empty !== true
    && typeof parsed.title.text === "string" && parsed.title.text.trim().length > 0);
}

/** A pasted single direct image URL becomes standalone Markdown via the existing builder. */
function pastedImageMarkdown(text) {
  const src = directPastedImageUrl(text);
  if (!src) return null;
  const validation = validateImageSource(src);
  if (!validation.ok || !validation.src) return null;
  return buildImageMarkdown({ src: validation.src });
}

const TERMINAL_STATES = new Set(["closed", "disposed"]);
// States in which an editor must never ask the host to reopen/acquire again. A done/escape
// close, a GM force-unlock and a lost lease all end the editing session; only a failed close
// (offline/rejected) may leave it live for a retry.
const ENDED_EDIT_STATES = new Set(["closed", "disposed", "leaseLost", "forced", "denied"]);

export default class NoteEditor {
  /**
   * @param {Object} [options] See the module header for the full option contract.
   */
  constructor(options = {}) {
    this._directSharedEditor = options.directShared === true;
    this._transportOption = options.transport ?? null;
    this._transport = this._transportOption;
    this._transportPromise = null;
    this._draftOption = options.drafts;
    this._drafts = null;
    this._draftsCreated = false;
    // Durable claim resolutions (resolved/dismissed) scoped like drafts. Injectable for tests;
    // lazily built from localStorage in `_ensureClaimResolutions`.
    this._resolutionOption = options.claimResolutions ?? null;
    this._claimResolutions = null;
    this._claimResolutionsCreated = false;

    this._onState = typeof options.onState === "function" ? options.onState : null;
    this._onClose = typeof options.onClose === "function" ? options.onClose : null;
    this._onRequestEdit = typeof options.onRequestEdit === "function" ? options.onRequestEdit : null;
    this._onSend = typeof options.onSend === "function" ? options.onSend : null;
    this._onNoteChanged = typeof options.onNoteChanged === "function" ? options.onNoteChanged : null;
    this._onContentChange = typeof options.onContentChange === "function"
      ? options.onContentChange : null;
    this._t = typeof options.t === "function" ? options.t : defaultT;
    this._now = typeof options.now === "function" ? options.now : () => Date.now();
    this._imageDialogFactory = typeof options.imageDialog === "function" ? options.imageDialog : null;
    this._probeImageUrl = typeof options.probeImageUrl === "function"
      ? options.probeImageUrl : probeImageUrl;
    this._imageLabel = (key, fallback) => {
      let value = null;
      try { value = this._t(key); } catch { value = null; }
      return typeof value === "string" && value && value !== key ? value : fallback;
    };

    this.root = document.createElement("div");
    this.root.className = "jn-note-editor";

    this.noteId = null;
    this._session = null;
    this._sessionId = null;
    this._source = null;
    this._imageEditor = null;
    this._imageSourceMode = false;
    this._pendingImageEdit = null;
    this._pendingImageInsert = false;
    this._pendingImagePaste = null;
    this._imagePasteUndo = [];
    this._imagePasteRedo = [];
    this._applyingImagePasteHistory = false;
    this._ui = null;
    this._parsed = null;
    this._selectedLayout = "plain";
    this._template = null;
    this._skin = null;
    this._host = null;
    this._readOnly = false;
    this._storageUnavailable = false;
    this._pendingPasteIds = [];
    this._hint = null;
    // Claim ids the author chose to leave alone during this app session. A fresh app/reload
    // may offer them again until they expire or are resolved.
    this._dismissedClaims = new Set();

    this._activated = false;
    this._hookStateId = null;
    this._hookForcedId = null;
    this._onPageHide = null;
    this._onPointerDownOutside = null;
    this._closing = false;
    this._closePromise = null;
    this._openSeq = 0;
  }

  /** Borrowed by appearance writes; only the session may release this lease. */
  get appearanceLease() {
    return this.isEditing() && !this._closing ? this._session?.lease ?? null : null;
  }

  get draftBody() { return this._source?.getValue() ?? this._session?.body ?? null; }

  get element() {
    return this.root;
  }

  /**
   * The parse produced by the last document-state update. Read-only measurement aid: the canvas
   * sizing path may reuse it instead of parsing the same source again, and callers must not
   * mutate it. Null when no session/surface is mounted.
   */
  get parsed() {
    return this._parsed;
  }

  // --- Lifecycle -------------------------------------------------------------------------

  /** Registers lease-state and pagehide listeners for the lifetime of the app. */
  activate() {
    if (this._activated) return;
    this._activated = true;
    const hooks = globalThis.Hooks;
    if (hooks?.on) {
      this._hookStateId = hooks.on("journalinatorEditStateChanged", (noteId, state) => {
        this._handleEditStateChanged(noteId, state);
      });
      this._hookForcedId = hooks.on("journalinatorNoteForceUnlocked", payload => {
        this._handleForceUnlocked(payload);
      });
    }
    if (typeof globalThis.addEventListener === "function") {
      this._onPageHide = () => {
        try {
          this._session?.dispose();
        } catch {
          // Pagehide is best-effort; the draft was written by dispose/flushDraft.
        }
      };
      globalThis.addEventListener("pagehide", this._onPageHide);
    }
  }

  /** Saves and releases an open edit without unregistering app hooks. */
  async suspend() {
    if (!this._session) return { ok: true, type: "closed", released: false };
    return this.close({ reason: "suspend" });
  }

  /** Saves/releases, then unregisters hooks and detaches the editor element. */
  async deactivate() {
    this._activated = false;
    this._removeHooks();
    const result = this._session
      ? await this.close({ reason: "deactivate" })
      : { ok: true, type: "closed", released: false };
    this.detach();
    return result;
  }

  _removeHooks() {
    const hooks = globalThis.Hooks;
    if (hooks?.off) {
      if (this._hookStateId !== null) hooks.off("journalinatorEditStateChanged", this._hookStateId);
      if (this._hookForcedId !== null) hooks.off("journalinatorNoteForceUnlocked", this._hookForcedId);
    }
    this._hookStateId = null;
    this._hookForcedId = null;
    if (this._onPageHide && typeof globalThis.removeEventListener === "function") {
      globalThis.removeEventListener("pagehide", this._onPageHide);
    }
    this._onPageHide = null;
  }

  /**
   * Opens a note for in-place editing. Recovery is resolved first; the lease is only
   * acquired after the author has chosen what to do with a differing local draft.
   *
   * @param {string} noteId
   * @param {{host?: HTMLElement, note?: Object}} [options]
   */
  async open(noteId, { host, note } = {}) {
    if (typeof noteId !== "string" || !noteId) {
      return { ok: false, type: "error", reason: "missing" };
    }
    if (host) this._host = host;

    if (this._session) {
      const previous = await this.close({ reason: "switch" });
      if (this._session && !TERMINAL_STATES.has(this._session.state)) {
        return { ok: false, type: "error", reason: previous?.reason ?? "closeFailed" };
      }
    }

    const openSeq = ++this._openSeq;
    this.noteId = noteId;
    let resolved = note;
    if (resolved === undefined) {
      try {
        resolved = notesStore.getNote(noteId);
      } catch {
        resolved = null;
      }
    }
    let confirmed = normalizeNote(noteId, resolved);
    let exists = Boolean(confirmed && !confirmed.deleted);
    if (!confirmed) {
      confirmed = {
        noteId,
        revision: 0,
        body: "",
        layout: "plain",
        skin: null,
        deleted: true
      };
    }

    const drafts = this._ensureDrafts();
    const sessionId = getTabSessionId();
    this._sessionId = sessionId;

    let transport;
    try {
      transport = await this._ensureTransport();
    } catch (error) {
      if (this._openSeq !== openSeq) {
        return { ok: false, type: "error", reason: "closed" };
      }
      this._reportError(error);
      this.noteId = null;
      return { ok: false, type: "error", reason: "transport" };
    }
    if (this._openSeq !== openSeq) {
      // Closed/replaced while setup was still pending; never mount a stale surface.
      return { ok: false, type: "error", reason: "closed" };
    }

    let recoveryBody = null;
    const draftsAvailable = drafts && this._draftAvailable();
    let draft = null;
    if (draftsAvailable) {
      try {
        draft = drafts.load(noteId, sessionId);
      } catch (error) {
        this._reportError(error);
        draft = null;
      }
    }
    // Shared save claims are recovery evidence even when this tab has no local draft (for
    // example the losing save came from another tab). Show them before the lease so a restore
    // is an explicit choice.
    {
      const outcome = await recoverDraft({
        draft,
        note: confirmed,
        exists,
        drafts: drafts ?? { remove() { return false; } },
        sessionId,
        noteId,
        transport,
        t: this._t,
        now: this._now,
        host: globalThis.document?.body ?? this.root,
        onDialog: dialog => { this._recoveryDialog = dialog; },
        includeClaims: true,
        dismissedClaims: this._dismissedClaims,
        resolutions: this._ensureClaimResolutions(),
        resolveAuthor: authorId => globalThis.game?.users?.get?.(authorId)?.name ?? authorId
      });
      if (this._openSeq !== openSeq) {
        return { ok: false, type: "error", reason: "closed" };
      }
      if (!outcome.proceed) {
        this.noteId = null;
        return { ok: false, type: "recovery", reason: outcome.reason ?? "deferred" };
      }
      if (outcome.note) confirmed = outcome.note;
      if (outcome.exists !== undefined) exists = outcome.exists;
      if (typeof outcome.body === "string") recoveryBody = outcome.body;
    }

    if (!exists) {
      this.noteId = null;
      return { ok: false, type: "error", reason: "missing" };
    }

    this._selectedLayout = confirmed.layout;
    this._template = confirmed.template ?? null;
    this._skin = resolveSkin(confirmed.skin);
    this._storageUnavailable = !this._draftAvailable();

    let session;
    session = new NoteEditorSession({
      noteId,
      note: {
        body: confirmed.body,
        revision: confirmed.revision,
        layout: confirmed.layout,
        skin: confirmed.skin,
        template: confirmed.template
      },
      transport,
      drafts,
      clientSessionId: sessionId,
      directShared: this._directSharedEditor,
      now: this._now,
      onState: status => {
        if (this._session === session) this._handleSessionState(status);
      },
      onLeaseLost: () => {
        // A close in flight, a force-unlock and a lost lease are all terminal for this
        // editor. Re-requesting editing here is what turned the server's own `ended`
        // revocation into a second beginNoteEdit before noteEditEnded.
        if (this._session !== session || this._closing) return;
        if (ENDED_EDIT_STATES.has(session.state)) return;
        this._onRequestEdit?.(this.noteId);
      },
      onSaved: reply => {
        if (this._session === session) this._handleSaved(reply);
      }
    });
    this._session = session;

    if (recoveryBody !== null) session.setBody(recoveryBody, { composing: false });

    this._buildDOM();
    if (this._host) this.attach(this._host);
    this._installOutsideDismiss();
    this._source.setValue(session.body, { preserveSelection: false });
    this._updateDocumentState();
    this._renderStatus(session.status());

    const result = await session.open();
    if (this._session !== session) {
      // The user closed (or switched notes) while the lease request was in flight. If a
      // grant arrived late, release it instead of leaking a lease to a discarded editor.
      if (session.lease) {
        try {
          await session.close({ release: true });
        } catch {
          // A best-effort late release is enough; the lease also expires on its own.
        }
      }
      return result;
    }
    if (result?.ok && !session.userEditedDuringAcquisition) {
      // The source was populated before the lease resolved. A successful grant may carry a
      // newer authoritative body/presentation; adopt it on the surface only when the author
      // has not typed, composed or recovered a draft meanwhile. Selection/caret stays put
      // (clamped) because the card may already have focus.
      this._selectedLayout = session.layout ?? this._selectedLayout;
      this._template = session.template ?? this._template;
      this._skin = resolveSkin(session.skin ?? this._skin);
      if (this._source && this._source.getValue() !== session.body) {
        this._source.setValue(session.body, { preserveSelection: true });
      }
      this._updateDocumentState();
      this._onNoteChanged?.({
        noteId,
        body: session.confirmedBody,
        revision: session.confirmedRevision,
        layout: session.layout,
        skin: session.skin
      });
    }
    this._renderStatus(session.status());
    return result;
  }

  /** Re-parses local source and applies any clean remote body/appearance updates. */
  refresh() {
    if (!this._session) return this;
    const previousBody = this._source?.getValue() ?? this._session.body;
    const noteId = this.noteId ?? this._session.noteId;
    let raw = null;
    try {
      raw = notesStore.getNote(noteId);
    } catch {
      raw = null;
    }
    if (raw) {
      const note = normalizeNote(noteId, raw);
      if (note) {
        this._session.applyRemote({
          body: note.body,
          revision: note.revision,
          layout: note.layout,
          skin: note.skin,
          template: note.template
        }, { adoptCleanBody: true });
      }
    }
    if (this._session.layout) this._selectedLayout = this._session.layout;
    this._template = this._session.template;
    this._skin = resolveSkin(this._session.skin ?? this._skin);
    if (this._source && !this._source.isComposing()
        && this._source.getValue() !== this._session.body) {
      this._source.setValue(this._session.body, { preserveSelection: true });
    }
    if ((this._source?.getValue() ?? this._session.body) !== previousBody) {
      this._resetImagePasteHistory();
    }
    this._updateDocumentState();
    this._renderStatus(this._session.status());
    return this;
  }

  /** Re-renders chrome only; the textarea is never rebuilt while the session is alive. */
  render() {
    if (!this._session) return this;
    this._ensureDOM();
    this._updateDocumentState();
    this._renderStatus(this._session.status());
    return this;
  }

  /**
   * Flushes and releases. The editor only leaves editing mode after `noteEditEnded`
   * (or an already-closed session). Forced/lost leases close locally without pretending
   * to have released a lease the editor no longer owns.
   */
  async close({ reason = "done" } = {}) {
    // Done/Escape and the host's deactivate can overlap. One close owns the session; a
    // second caller waits for that same end instead of sending another endNoteEdit.
    if (this._closing) return this._closePromise;
    const session = this._session;
    if (!session) {
      // There may be an open still resolving recovery/transport: abort it too.
      this._openSeq += 1;
      this.noteId = null;
      return { ok: true, type: "closed", released: false };
    }

    this._closing = true;
    const promise = this._closeSession(session, reason);
    this._closePromise = promise;
    try {
      return await promise;
    } finally {
      if (this._closePromise === promise) this._closePromise = null;
    }
  }

  /**
   * Local-only teardown for a lost/removed page. Disposes the session without sending
   * `end` or saving to the gone document; the session writes its recovery draft first.
   */
  discard({ reason = "discard" } = {}) {
    this._openSeq += 1;
    const session = this._session;
    if (!session) {
      this.noteId = null;
      return { ok: true, type: "closed", released: false };
    }
    const result = { ok: true, type: "closed", released: false };
    try {
      session.dispose();
    } catch (error) {
      this._reportError(error);
    }
    if (this._session === session) this._finishClose({ reason, result });
    return result;
  }

  async _closeSession(session, reason) {
    const localOnly = reason === "forced" || reason === "leaseLost";
    let result;
    try {
      result = await session.close({ release: !localOnly });
    } catch (error) {
      // A failed close is retryable; do not leave the guard stuck on.
      if (this._session === session) this._closing = false;
      throw error;
    }
    // A discard or replacement may have finished this session while close was in flight.
    if (this._session !== session) return result;
    const ended = result?.type === "noteEditEnded"
      || result?.type === "closed"
      || (result?.ok === true && result?.released === false && TERMINAL_STATES.has(session.state));
    if (ended) {
      this._finishClose({ reason, result });
    } else {
      this._closing = false;
      this._renderStatus(session.status());
    }
    return result;
  }

  isEditing() {
    return Boolean(this._session && !TERMINAL_STATES.has(this._session.state));
  }

  /**
   * Places the caret at the source offset nearest a viewport point. T8's read-mode double click
   * uses this after mounting the editor; it is a thin delegation to the source surface so no
   * other editor behaviour changes.
   */
  focusAtPoint(clientX, clientY) {
    if (this.root.dataset.editorMode === "visual"
        && this._imageEditor?.focusAtPoint?.(clientX, clientY)) {
      return true;
    }
    if (!this._source || typeof this._source.caretOffsetFromPoint !== "function") return false;
    const offset = this._source.caretOffsetFromPoint(clientX, clientY);
    this._source.focusRange(offset, offset);
    this.selectPlaceholderAtCaret(offset);
    return true;
  }

  /** Absolute source offset nearest a viewport point, or null when no surface is mounted. */
  caretOffsetFromPoint(clientX, clientY) {
    if (!this._source || typeof this._source.caretOffsetFromPoint !== "function") return null;
    return this._source.caretOffsetFromPoint(clientX, clientY);
  }

  attach(host) {
    if (!host) return this;
    this._host = host;
    host.appendChild(this.root);
    return this;
  }

  detach() {
    this._host = null;
    this.root.remove();
    return this;
  }

  /**
   * R4: a left click outside this note and its own controls flushes/closes through the
   * normal session path. Clicks on the note-control column, its popovers, the image
   * picker, recovery/history dialogs or a GM unlock badge belong to the note. A click while
   * IME composition is active is ignored so the composition is never committed early.
   */
  _installOutsideDismiss() {
    this._removeOutsideDismiss();
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    this._onPointerDownOutside = event => {
      if (!this._session || this._closing) return;
      if (event.button !== 0) return;
      if (this._source?.isComposing() || this._imageEditor?.isComposing()) return;
      if (this._isOwnUi(event.target)) return;
      void this.close({ reason: "outside" });
    };
    document.addEventListener("pointerdown", this._onPointerDownOutside, true);
  }

  _removeOutsideDismiss() {
    if (this._onPointerDownOutside && typeof document !== "undefined") {
      document.removeEventListener("pointerdown", this._onPointerDownOutside, true);
    }
    this._onPointerDownOutside = null;
  }

  _isOwnUi(target) {
    if (!target) return false;
    if (this.root.contains(target)) return true;
    if (target.closest?.(".jn-right-inspector")) return true;
    const history = target.closest?.(".jn-canvas-history-actions");
    const journal = this.root.closest?.(".journalinator-root");
    if (history && journal?.contains(history)) return true;
    const controls = target.closest?.(".jn-note-controls");
    if (controls) {
      return !controls.dataset.noteId || controls.dataset.noteId === this.noteId;
    }
    const imageAdd = target.closest?.(".jn-card-image-add");
    if (imageAdd) {
      const card = imageAdd.closest?.(".jn-card");
      return !card?.dataset?.id || card.dataset.id === this.noteId;
    }
    const popover = target.closest?.(".jn-note-popover");
    if (popover) {
      return !popover.dataset.noteId || popover.dataset.noteId === this.noteId;
    }
    return Boolean(target.closest?.(
      ".jn-token-pick-overlay, .jn-image-dialog, #file-picker, .file-picker, .filepicker, "
      + ".jn-recovery, .jn-history-overlay, .jn-history-dialog, "
      + ".jn-lock-unlock, .journalinator-transfer, .jn-transfer-panel"
    ));
  }

  // --- DOM construction ------------------------------------------------------------------

  _ensureDOM() {
    if (this._ui && this._session) return;
    this._buildDOM();
  }

  _buildDOM() {
    const t = this._t;
    this._pasteFlushPending = false;
    this._hint = null;

    const secondary = createSecondaryRow({ t });

    const hint = document.createElement("div");
    hint.className = "jn-editor-hint";
    hint.setAttribute("role", "note");
    hint.hidden = true;

    const imageChrome = document.createElement("div");
    imageChrome.className = "jn-image-chrome";
    imageChrome.hidden = true;
    const sourceToggle = document.createElement("button");
    sourceToggle.type = "button";
    sourceToggle.className = "jn-image-source-toggle";
    sourceToggle.dataset.jnImageAction = "source";
    sourceToggle.addEventListener("click", () => this.toggleImageSource());
    imageChrome.appendChild(sourceToggle);

    const surfaceHost = document.createElement("div");
    surfaceHost.className = "jn-editor-surface-host";
    surfaceHost.style.position = "relative";

    const source = new SourceSurface({
      deferInputRender: true,
      onInput: event => this._handleInput(event),
      onCompositionStart: () => {
        this._session?.setBody(this._source.getValue(), { composing: true });
      },
      onCompositionEnd: value => {
        this._session?.setBody(value, { composing: false });
        this._updateDocumentState();
      },
      onPaste: event => {
        if (!event?.id) return;
        this._session?.addEventIds([event.id]);
        this._pasteFlushPending = true;
      },
      allowImagePaste: () => this.root.dataset.editorMode !== "visual" && !this._imageSourceMode,
      pasteImageMarkdown: text => pastedImageMarkdown(text),
      imagePastePlan: text => this._imagePastePlan(text),
      onImagePasteWarning: warning => this._notifyImagePasteWarning(warning),
      beforeImagePaste: context => this._beforeImagePaste(context),
      afterImagePaste: context => this._afterImagePaste(context)
    });
    source.mount(surfaceHost);
    source.textarea.addEventListener("keydown", event => this._handleKeydown(event));
    // The browser positions the caret during the click; defer one microtask so the
    // placeholder range can replace that collapsed caret with the text selection.
    source.textarea.addEventListener("click", () => {
      if (typeof queueMicrotask === "function") queueMicrotask(() => this.selectPlaceholderAtCaret());
      else Promise.resolve().then(() => this.selectPlaceholderAtCaret());
    });

    const imageEditor = new ImageEditor({
      t: this._t,
      onBodyChange: ({ body, focus }) => this._applyVisualBody(body, focus),
      pasteImageMarkdown: text => pastedImageMarkdown(text),
      imagePastePlan: text => this._imagePastePlan(text),
      onImagePasteWarning: warning => this._notifyImagePasteWarning(warning),
      beforeImagePaste: context => this._beforeImagePaste(context),
      afterImagePaste: context => this._afterImagePaste(context),
      onEditHistory: entry => this._recordVisualEditHistory(entry)
    });
    imageEditor.root.addEventListener("keydown", event => this._handleKeydown(event));
    surfaceHost.appendChild(imageEditor.root);

    this.root.replaceChildren(
      secondary.element,
      hint,
      imageChrome,
      surfaceHost
    );
    this.root.dataset.noteId = this.noteId ?? "";
    this.root.classList.add("jn-note-editor-root");

    this._source = source;
    this._imageEditor = imageEditor;
    this._ui = { secondary, hint, imageChrome, sourceToggle, surfaceHost, imageEditor: imageEditor.root };
  }

  // --- Image paste planning -------------------------------------------------------------

  _imagePastePlan(text) {
    const direct = pastedImageMarkdown(text);
    if (direct) return { kind: "markdown", markdown: direct };
    if (isDataImageUrl(text)) {
      let warning = "JN.Editor.DataImagePasteWarning";
      try {
        const translated = this._t(warning);
        if (typeof translated === "string" && translated) warning = translated;
      } catch {
        warning = "Paste image data is not inserted. Copy a web link instead.";
      }
      return { kind: "blocked", warning };
    }
    const url = pastedHttpUrl(text);
    if (!url) return null;
    const validation = validateImageSource(url);
    if (!validation.ok || !validation.src) return null;
    const markdownOnLoad = buildImageMarkdown({ src: validation.src });
    let promise;
    try {
      promise = Promise.resolve(this._probeImageUrl(validation.src)).then(Boolean, () => false);
    } catch {
      promise = Promise.resolve(false);
    }
    return {
      kind: "probe",
      url: validation.src,
      linkText: String(text).trim(),
      markdownOnLoad,
      promise
    };
  }

  _notifyImagePasteWarning(warning) {
    const message = typeof warning === "string" ? warning : "";
    if (!message) return;
    const notifications = globalThis.ui?.notifications;
    if (typeof notifications?.warn === "function") {
      notifications.warn(message);
      return;
    }
    this._setHint(message);
  }

  // --- Input and document state ----------------------------------------------------------

  _handleInput(event) {
    if (!this._session) return;
    const hadEditableImages = this._imageEditor?.hasEditableImages === true;
    const paste = this._pendingImagePaste;
    const automaticPaste = Boolean(paste && !this._applyingImagePasteHistory);
    const previousBody = this._session.body;
    this._session.setBody(event.value, { composing: event.composing });
    if (event.value !== previousBody) {
      this._onContentChange?.({ noteId: this.noteId, body: event.value, previousBody });
    }
    this._template = this._session.template;
    this._updateDocumentState();
    if (!hadEditableImages
        && this._imageEditor?.hasEditableImages
        && !this._pendingImageEdit
        && !this._pendingImageInsert
        && !this._pendingImagePaste
        && !this._imageSourceMode) {
      // A photo typed directly into the raw Markdown escape hatch keeps the source view
      // open; the Markdown/Done toggle switches to the visual photo surface explicitly.
      this._imageSourceMode = true;
      this._syncImageMode();
    }
    if (!this._applyingImagePasteHistory && !automaticPaste) {
      this._resetImagePasteHistory();
    }
    if (automaticPaste && paste.origin === "source") {
      this._finishImagePaste(paste, this._source.getValue());
    }
    this._clearHint();
    if (!event.composing) this._flushPasteEvents();
  }

  _flushPasteEvents() {
    if (!this._session || !this._pasteFlushPending) return;
    this._pasteFlushPending = false;
    const result = this._session.flush({ reason: "paste" });
    // The session owns event-id accounting; its ack removes only the ids that were
    // actually included in that save. Never clear ids from this UI-side promise.
    Promise.resolve(result).then(() => this._renderStatus()).catch(() => {});
  }

  _updateDocumentState() {
    if (!this._source || !this._ui) return;
    const selectedLayout = this._selectedLayout ?? this._session?.layout ?? "plain";
    const template = this._session?.template ?? this._template ?? null;
    this._template = template;
    const body = this._source.getValue();
    this._parsed = parseDocument(body, { selectedLayout, template });
    this._source.updateParsed(this._parsed);
    if (this._imageEditor && !this._pendingImageEdit) {
      this._imageEditor.update(body, { readOnly: this._readOnly, parsed: this._parsed });
    }
    this._syncImageMode();
    // Publishes the same parse the editor uses for placeholder/title state. The sizing reader
    // validates body/layout/template and the mounted element before reusing it.
    if (this.noteId) {
      registerEditorDocument(this.noteId, {
        element: this.root,
        body,
        selectedLayout,
        parsed: this._parsed
      });
    }
  }

  // --- Visual photo/caption mode ---------------------------------------------------------

  _applyVisualBody(nextBody, focus = null) {
    if (!this._source || !this._imageEditor || !this._session) return false;
    if (this._readOnly) return false;
    const body = this._source.getValue();
    if (nextBody === body) {
      if (focus) this._imageEditor._focusDescriptor?.(focus);
      return true;
    }
    let prefix = 0;
    const limit = Math.min(body.length, nextBody.length);
    while (prefix < limit && body[prefix] === nextBody[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < limit - prefix
      && body[body.length - 1 - suffix] === nextBody[nextBody.length - 1 - suffix]) {
      suffix += 1;
    }
    const start = prefix;
    const end = body.length - suffix;
    const text = nextBody.slice(prefix, nextBody.length - suffix);
    this._pendingImageEdit = { focus };
    try {
      this._source.replaceRange(start, end, text);
    } finally {
      this._pendingImageEdit = null;
    }
    if (!this._source || !this._imageEditor) return false;
    const current = this._source.getValue();
    this._imageEditor.update(current, { readOnly: this._readOnly, focus });
    this._syncImageMode();
    const paste = this._pendingImagePaste;
    if (paste?.origin === "visual" && !this._applyingImagePasteHistory) {
      this._finishImagePaste(paste, current);
    }
    this._clearHint();
    return true;
  }

  _syncImageMode() {
    if (!this._ui || !this._imageEditor) return;
    const hasImages = this._imageEditor.hasEditableImages;
    const visual = hasImages && !this._imageSourceMode;
    this.root.dataset.editorMode = visual ? "visual" : "source";
    this.root.classList.toggle("jn-image-visual", visual);
    this._imageEditor.setVisible(visual);
    this._ui.imageChrome.hidden = !hasImages;
    const toggle = this._ui.sourceToggle;
    toggle.textContent = visual
      ? this._imageLabel("JN.Image.Source", "Markdown")
      : this._imageLabel("JN.Image.Edit", "Edit caption");
    toggle.setAttribute("aria-pressed", String(!visual));
    toggle.title = toggle.textContent;
    if (hasImages) {
      if (visual) this._source.root.setAttribute("aria-hidden", "true");
      else this._source.root.removeAttribute("aria-hidden");
    } else {
      this._source.root.removeAttribute("aria-hidden");
    }
  }

  toggleImageSource() {
    if (!this._source || !this._imageEditor) return this;
    const hasImages = this._imageEditor.hasEditableImages;
    if (!hasImages) return this;
    this._imageSourceMode = !this._imageSourceMode;
    this._syncImageMode();
    if (this._imageSourceMode) {
      this._source.focus();
    } else {
      try { this._source.textarea.blur(); } catch { /* constrained */ }
    }
    return this;
  }

  // --- Automatic image-paste state and scoped undo/redo --------------------------------

  _beforeImagePaste(context) {
    this._pendingImagePaste = context;
  }

  _afterImagePaste(context) {
    if (this._pendingImagePaste === context) this._pendingImagePaste = null;
  }

  _resetImagePasteHistory() {
    this._imagePasteUndo = [];
    this._imagePasteRedo = [];
  }

  _recordVisualEditHistory(entry) {
    if (!this.isEditing() || !entry
        || typeof entry.before !== "string" || typeof entry.after !== "string"
        || entry.before === entry.after) return;
    this._imagePasteUndo.push({
      before: entry.before,
      after: entry.after,
      beforeFocus: entry.beforeFocus ?? null,
      afterFocus: entry.afterFocus ?? null
    });
    this._imagePasteRedo = [];
  }

  _imagePasteAfterFocus(context, afterBody) {
    if (context.afterFocus) return context.afterFocus;
    const markdownStart = Number.isFinite(context.markdownStart) ? context.markdownStart : -1;
    const sections = imageSections(afterBody);
    let index = sections.findIndex(section => section.start === markdownStart);
    if (index < 0) index = Math.max(0, sections.length - 1);
    return { kind: "gap", index: index + 1, offset: 0 };
  }

  _focusImagePasteTarget(focus) {
    if (!focus) return;
    if (focus.kind === "source") {
      const start = Number.isFinite(focus.start) ? focus.start : 0;
      const end = Number.isFinite(focus.end) ? focus.end : start;
      this._source?.focusRange(start, end);
      return;
    }
    if (focus.kind === "gap") {
      this._imageEditor?._focusDescriptor?.(focus);
    }
  }

  _finishImagePaste(context, afterBody) {
    if (this._pendingImagePaste === context) this._pendingImagePaste = null;
    if (!context || typeof afterBody !== "string" || afterBody === context.before) return;
    if (context.origin === "source") {
      // Automatic conversion behaves like camera insertion: enter the visible photo editor
      // immediately instead of treating the new picture as raw-typed Markdown.
      this._imageSourceMode = false;
      this._syncImageMode();
    }
    const afterFocus = this._imagePasteAfterFocus(context, afterBody);
    this._focusImagePasteTarget(afterFocus);
    this._imagePasteUndo.push({
      before: context.before,
      after: afterBody,
      beforeFocus: context.beforeFocus ?? null,
      afterFocus
    });
    this._imagePasteRedo = [];
  }

  _applyImagePasteHistoryEntry(entry, direction) {
    if (!this._source || !this._session || !this._imageEditor || !this.isEditing()) return false;
    const current = this._source.getValue();
    const expected = direction === "undo" ? entry.after : entry.before;
    if (current !== expected) return false;
    const target = direction === "undo" ? entry.before : entry.after;
    const focus = direction === "undo" ? entry.beforeFocus : entry.afterFocus;
    this._applyingImagePasteHistory = true;
    try {
      this._imageSourceMode = false;
      if (current !== target && !this._applyVisualBody(target, null)) return false;
      this._syncImageMode();
      this._focusImagePasteTarget(focus);
      return true;
    } finally {
      this._applyingImagePasteHistory = false;
    }
  }

  _handleImagePasteHistoryKey(event) {
    const key = String(event.key ?? "").toLowerCase();
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
    const redo = (key === "z" && event.shiftKey) || (key === "y" && !event.shiftKey);
    const undo = key === "z" && !event.shiftKey;
    if (!undo && !redo) return false;
    if (this._source?.isComposing() || this._imageEditor?.isComposing()) return false;
    if (!this._source || !this._session || !this.isEditing()) return false;
    const stack = undo ? this._imagePasteUndo : this._imagePasteRedo;
    const entry = stack.at(-1);
    if (!entry) return false;
    const current = this._source.getValue();
    const expected = undo ? entry.after : entry.before;
    if (current !== expected) {
      this._resetImagePasteHistory();
      return false;
    }
    if (!this._applyImagePasteHistoryEntry(entry, undo ? "undo" : "redo")) return false;
    stack.pop();
    (undo ? this._imagePasteRedo : this._imagePasteUndo).push(entry);
    event.preventDefault();
    return true;
  }

  _setHint(text) {
    if (!this._ui) return;
    this._ui.hint.textContent = text ?? "";
    this._ui.hint.hidden = !text;
    this._hint = text ?? null;
  }

  _clearHint() {
    this._setHint("");
  }

  // --- Note actions ----------------------------------------------------------------------

  _currentParse() {
    return parseDocument(this._source?.getValue() ?? "", {
      selectedLayout: this._selectedLayout ?? this._session?.layout ?? "plain",
      template: this._session?.template ?? this._template ?? null
    });
  }

  /**
   * R2: clicking a template placeholder in reader mode opens the editor and selects the
   * placeholder text so the first keystroke replaces it. `textStart`/`textEnd` come from
   * the structure-aware parser and exclude the surrounding Markdown marker.
   */
  selectPlaceholder(slot) {
    if (!this._source) return false;
    const parsed = this._currentParse();
    const range = parsed.placeholderSlots?.[slot]
      ? parsed.placeholderRanges?.[slot]
      : null;
    if (!range) return false;
    this._source.focusRange(range.textStart, range.textEnd);
    return true;
  }

  /**
   * Selects the untouched placeholder containing a collapsed source caret. This makes the
   * raw Markdown shown while editing behave like the reader placeholders: clicking
   * `image-link-here` or `Your cool annotation` selects the replacement text in one click,
   * without selecting the `#`, `##` or `![](...)` markers.
   */
  selectPlaceholderAtCaret(offset = null) {
    if (!this._source) return false;
    const selection = this._source.getSelection();
    if (selection.start !== selection.end) return false;
    const caret = Number.isFinite(offset) ? offset : selection.start;
    const parsed = this._currentParse();
    for (const slot of ["title", "image", "annotation"]) {
      if (parsed.placeholderSlots?.[slot] !== true) continue;
      const range = parsed.placeholderRanges?.[slot];
      if (!range || caret < range.start || caret > range.end) continue;
      this._source.focusRange(range.textStart, range.textEnd);
      return true;
    }
    return false;
  }

  /**
   * R5: insert a Markdown image at the captured caret/selection. Focus moving to the
   * dialog never changes the stored offsets; cancel restores them. An untouched profile
   * image slot is replaced as a whole instead of inserting beside its placeholder.
   */
  async insertImage() {
    if (!this._source || !this._session || this._readOnly) return false;
    const selection = this._source.getSelection();
    const parsed = this._currentParse();
    const slot = parsed.placeholderSlots?.image ? parsed.placeholderRanges?.image : null;
    const result = await this._openImageDialog({
      title: this._t("JN.Note.AddImage"),
      mode: slot ? "replace" : "insert"
    });
    // The editor may have been closed (force-unlock, another note, page change) while the
    // native picker was open. Do not dereference a discarded surface or insert post-close.
    if (!this._source || !this._session || !this.isEditing()) return false;
    if (!result) {
      this._source.focusRange(selection.start, selection.end);
      return false;
    }
    if (!result.src) return false;
    return this.#insertImageMarkdown(result.markdown, selection, slot);
  }

  /**
   * Insert an already-picked Foundry image asset at the caret (or replace an untouched
   * profile image slot) without opening the old URL/alt form. The host opens FilePicker and
   * passes the resulting path here. Cancel/invalid values return false and write nothing.
   */
  insertImageAsset(src) {
    if (!this._source || !this._session || this._readOnly) return false;
    const validation = validateImageSource(src);
    if (!validation.ok || !validation.src) return false;
    const selection = this._source.getSelection();
    const parsed = this._currentParse();
    const slot = parsed.placeholderSlots?.image ? parsed.placeholderRanges?.image : null;
    return this.#insertImageMarkdown(buildImageMarkdown({ src: validation.src }), selection, slot,
      { standalone: true });
  }

  #recordImageHistory(before, after, beforeFocus, afterFocus) {
    if (typeof before !== "string" || typeof after !== "string" || before === after) return;
    this._imagePasteUndo.push({
      before,
      after,
      beforeFocus: beforeFocus ?? null,
      afterFocus: afterFocus ?? null
    });
    this._imagePasteRedo = [];
  }

  #insertImageMarkdown(markdown, selection, slot, { standalone = false } = {}) {
    if (!this._source || !this._session || !this.isEditing()) return false;
    const value = String(markdown ?? "");
    if (!value) return false;
    const before = this._source.getValue();
    const visual = this.root.dataset.editorMode === "visual"
      && this._imageEditor && !this._imageSourceMode;
    const visualFocus = visual ? (this._imageEditor.activeFocus?.() ?? null) : null;
    const sourceFocus = { kind: "source", start: selection.start, end: selection.end };
    const beforeFocus = visual ? visualFocus : sourceFocus;

    if (!slot && visual) {
      // Visual mode owns unsaved gap/caption text in the same Markdown source. Insert into
      // the active gap caret when known; otherwise append a standalone paragraph. Never
      // reuse a stale hidden-source selection, and retain caption/layout content.
      const gapInsertion = this._imageEditor.insertStandaloneImageAtActiveGap?.(value) ?? null;
      let nextBody = null;
      if (gapInsertion?.body) {
        nextBody = gapInsertion.body;
      } else {
        const insertion = imageInsertionForBody(before, value, {
          selectedLayout: this._selectedLayout ?? this._session?.layout ?? "plain",
          template: this._template ?? this._session?.template ?? null
        });
        if (!insertion || insertion.body === before) return false;
        nextBody = insertion.body;
      }
      this._pendingImageInsert = true;
      try {
        if (!this._applyVisualBody(nextBody, null)) return false;
      } finally {
        this._pendingImageInsert = false;
      }
      const after = this._source.getValue();
      if (after === before) return false;
      let afterFocus = visualFocus;
      if (gapInsertion) {
        const target = gapInsertion.focus;
        if (target?.kind === "body") this._imageEditor._focusDescriptor?.(target);
        else if (target) this._focusImagePasteTarget(target);
        afterFocus = this._imageEditor.activeFocus?.() ?? target ?? visualFocus;
      } else if (!afterFocus) {
        const sections = imageSections(after);
        const markdownStart = nextBody.lastIndexOf(value);
        let index = sections.findIndex(section => section.start === markdownStart);
        if (index < 0) index = Math.max(0, sections.length - 1);
        afterFocus = { kind: "gap", index: index + 1, offset: 0 };
        this._focusImagePasteTarget(afterFocus);
      }
      this._imageSourceMode = false;
      this._clearHint();
      this._updateDocumentState();
      this.#recordImageHistory(before, after, beforeFocus, afterFocus);
      return true;
    }

    let afterFocus = sourceFocus;
    let standaloneSource = false;
    this._pendingImageInsert = true;
    try {
      if (slot) {
        this._source.replaceRange(slot.start, slot.end, value);
        this._focusFollowing(slot.start + value.length);
        const current = this._source.getSelection();
        afterFocus = { kind: "source", start: current.start, end: current.end };
      } else if (standalone) {
        const selectionStart = Math.max(0, Math.min(before.length, selection.start));
        const selectionEnd = Math.max(selectionStart, Math.min(before.length, selection.end));
        const nextBody = standaloneImageInsertionInText(before, selectionStart, selectionEnd, value);
        if (!nextBody || nextBody === before) return false;
        let prefix = 0;
        const limit = Math.min(before.length, nextBody.length);
        while (prefix < limit && before[prefix] === nextBody[prefix]) prefix += 1;
        let suffix = 0;
        while (suffix < limit - prefix
          && before[before.length - 1 - suffix] === nextBody[nextBody.length - 1 - suffix]) {
          suffix += 1;
        }
        this._source.replaceRange(prefix, before.length - suffix,
          nextBody.slice(prefix, nextBody.length - suffix));
        afterFocus = { kind: "source", start: selectionStart, end: selectionEnd };
        standaloneSource = true;
      } else {
        this._source.replaceRange(selection.start, selection.end, value);
        const caret = selection.start + value.length;
        this._source.focusRange(caret, caret);
        const current = this._source.getSelection();
        afterFocus = { kind: "source", start: current.start, end: current.end };
      }
    } finally {
      this._pendingImageInsert = false;
    }
    if (this._imageEditor?.hasEditableImages) this._imageSourceMode = false;
    this._clearHint();
    this._updateDocumentState();
    const after = this._source.getValue();
    let finalFocus = afterFocus;
    if (standaloneSource && this.root.dataset.editorMode === "visual") {
      this._imageEditor._focusDescriptor?.({ kind: "body", offset: afterFocus.start });
      finalFocus = this._imageEditor.activeFocus?.() ?? sourceFocus;
    } else if (standaloneSource) {
      this._source.focusRange(afterFocus.start, afterFocus.end);
      finalFocus = sourceFocus;
    } else if (this.root.dataset.editorMode === "visual") {
      const sections = imageSections(after);
      if (sections.length) {
        const markdownStart = slot ? slot.start : selection.start;
        let index = sections.findIndex(section =>
          section.start === markdownStart
          || (section.start <= markdownStart && markdownStart <= section.end));
        if (index < 0) index = sections.length - 1;
        finalFocus = { kind: "gap", index: index + 1, offset: 0 };
        this._focusImagePasteTarget(finalFocus);
      }
    }
    this.#recordImageHistory(before, after, beforeFocus, finalFocus);
    return true;
  }

  _focusFollowing(offset) {
    if (!this._source) return;
    const value = this._source.getValue();
    let caret = Math.max(0, Math.min(value.length, offset));
    if (value[caret] === "\n") caret += 1;
    this._source.focusRange(caret, caret);
  }

  async _applySkinPatch(patch) {
    if (!this._session) return;
    const current = resolveSkin(this._session.skin ?? this._skin);
    const next = resolveSkin({ ...current, ...patch });
    const result = await this._session.setSkin(next);
    if (result?.ok) {
      const applied = resolveSkin(result.skin ?? next);
      this._skin = applied;
      this._renderStatus();
      this._onNoteChanged?.({
        noteId: this.noteId,
        layout: this._session.layout,
        skin: applied
      });
    } else {
      this._skin = resolveSkin(this._session.skin ?? current);
    }
  }

  async _chooseBackground() {
    if (!this._session || !this._source) return;
    const current = resolveSkin(this._session.skin);
    const selection = this._source.getSelection();
    const result = await this._openImageDialog({
      title: this._t("JN.Skin.BackgroundImage"),
      mode: "insert",
      initialSrc: current.backgroundImage ?? ""
    });
    if (!result) {
      this._source.focusRange(selection.start, selection.end);
      return;
    }
    if (result.src) await this._applySkinPatch({ backgroundImage: result.src });
  }

  async _openImageDialog(options) {
    if (this._imageDialogFactory) {
      return this._imageDialogFactory({
        ...options,
        t: this._t
      });
    }
    const dialog = buildImageDialog({ ...options, t: this._t });
    const host = globalThis.document?.body ?? this.root;
    host.appendChild(dialog.element);
    dialog.urlInput.focus();
    dialog.urlInput.select?.();
    this._imageDialog = dialog;
    try {
      return await dialog.promise;
    } finally {
      if (this._imageDialog === dialog) this._imageDialog = null;
    }
  }

  // --- Keyboard and composition ----------------------------------------------------------

  _handleKeydown(event) {
    // Board shortcuts never see textarea keystrokes, regardless of which key it is.
    event.stopPropagation();
    if (event.isComposing || this._source?.isComposing() || this._imageEditor?.isComposing()) return;
    if (this._handleImagePasteHistoryKey(event)) return;

    if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === "s") {
      event.preventDefault();
      const result = this._session?.flush({ reason: "shortcut" });
      Promise.resolve(result).then(() => this._renderStatus()).catch(() => {});
      return;
    }

    if (event.key !== "Escape") return;
    if (this._imageDialog) {
      event.preventDefault();
      this._imageDialog.close();
      return;
    }
    event.preventDefault();
    void this.close({ reason: "escape" });
  }

  // --- Session status --------------------------------------------------------------------

  _handleSessionState(status) {
    this._renderStatus(status);
    this._onState?.(status);
  }

  _handleSaved(reply) {
    this._onNoteChanged?.({
      noteId: this.noteId,
      body: this._session?.confirmedBody,
      revision: this._session?.confirmedRevision,
      reply
    });
  }

  _draftAvailable() {
    if (!this._drafts) return false;
    try {
      return typeof this._drafts.isAvailable === "function" ? this._drafts.isAvailable() : true;
    } catch {
      return false;
    }
  }

  _statusActions(state) {
    const t = this._t;
    const copy = {
      id: "copy",
      label: t("JN.Editor.CopyText"),
      onClick: () => {
        void copyToClipboard(this._source?.getValue() ?? this._session?.body ?? "");
      }
    };
    const close = {
      id: "close",
      label: t("JN.Common.Close"),
      onClick: () => {
        const reason = state === "forced" || state === "leaseLost" ? state : "close";
        void this.close({ reason });
      }
    };
    const retry = {
      id: "retry",
      label: t("JN.Common.Retry"),
      onClick: () => {
        if (state === "conflict") {
          void this._retryConflict();
          return;
        }
        const result = this._session?.flush({ reason: "retry" });
        Promise.resolve(result).then(() => this._renderStatus()).catch(() => {});
      }
    };
    return { copy, close, retry };
  }

  /**
   * Explicit conflict recovery. An equal-body state is adopted as clean; differing or
   * unavailable text keeps the local draft and only shows a hint — it is never
   * overwritten silently.
   */
  async _retryConflict() {
    const result = await this._session?.retryConflict();
    if (result?.ok) {
      this._clearHint();
      this._renderStatus();
      return;
    }
    if (result?.reason === "conflictChanged") {
      this._setHint(this._t(STATUS_KEYS.conflictChanged));
    } else if (result?.reason === "offline") {
      this._setHint(this._t(STATUS_KEYS.offline));
    }
    this._renderStatus();
  }

  _renderStatus(status = this._session?.status()) {
    if (!this._ui) return;
    const t = this._t;
    const state = status?.state ?? "idle";
    const storageUnavailable = !this._draftAvailable();
    this._storageUnavailable = storageUnavailable;
    const actions = this._statusActions(state);
    const view = statusPresentation({ state, status, storageUnavailable });
    const label = view.labelKey ? t(view.labelKey) : "";
    const actionsToShow = view.actionIds.map(id => actions[id]);
    const visualState = view.visualState;

    this._ui.secondary.setStatus({
      text: label,
      state: visualState,
      actions: actionsToShow
    });
    // Storage failure keeps the exact required copy while exposing the real server state
    // separately for the card chrome/CSS.
    this._ui.secondary.statusElement.dataset.serverState = state;

    this._readOnly = view.readOnly;
    if (this._source) this._source.textarea.readOnly = view.readOnly;
    this._imageEditor?.setReadOnly(view.readOnly);
    this.root.dataset.state = visualState;
  }

  // --- Lease changes ---------------------------------------------------------------------

  _handleEditStateChanged(noteId, state) {
    if (!this._session || this._closing) return;
    if (ENDED_EDIT_STATES.has(this._session.state)) return;
    if (noteId !== (this.noteId ?? this._session.noteId)) return;
    const lease = state?.lease ?? null;
    const reason = typeof state?.reason === "string" ? state.reason : null;
    const mine = this._session.lease;
    if (!mine || (lease && lease.leaseToken === mine.leaseToken)) return;
    // The socket broadcasts a revocation before the force-unlock hook. Deferring one
    // microtask lets a same-tick force notification set the precise `forced` state;
    // `applyLeaseLost` is terminal, so a later leaseLost call cannot overwrite it.
    const session = this._session;
    const apply = () => {
      if (this._session !== session) return;
      if (ENDED_EDIT_STATES.has(session.state)) return;
      // A GM force-unlock carries `reason: "forced"`; an ordinary expiry/failover/loss
      // does not. Normal Done/Escape releases arrive as `reason: "ended"` while the close
      // guard above owns them, so only genuine losses reach this branch.
      session.applyLeaseLost(reason === "forced" ? "forced" : "leaseLost");
      this._renderStatus(session.status());
    };
    if (typeof queueMicrotask === "function") queueMicrotask(apply);
    else Promise.resolve().then(apply);
  }

  _handleForceUnlocked(payload) {
    if (!this._session || this._closing) return;
    if (ENDED_EDIT_STATES.has(this._session.state)) return;
    if (payload?.noteId !== (this.noteId ?? this._session.noteId)) return;
    this._session.applyLeaseLost("forced");
    this._renderStatus(this._session.status());
  }

  // --- Drafts and transport ---------------------------------------------------------------

  _ensureDrafts() {
    if (this._draftsCreated) return this._drafts;
    this._draftsCreated = true;
    if (this._draftOption === null) {
      this._drafts = null;
      return null;
    }
    if (this._draftOption) {
      this._drafts = this._draftOption;
      return this._drafts;
    }
    try {
      this._drafts = new DraftStore({
        origin: globalThis.location?.origin ?? "",
        worldId: globalThis.game?.world?.id ?? "",
        userId: globalThis.game?.user?.id ?? "",
        canvasId: "shared",
        now: this._now
      });
    } catch (error) {
      this._reportError(error);
      this._drafts = null;
    }
    return this._drafts;
  }

  /**
   * Durable claim resolutions scoped like the default drafts store. Returns null when storage is
   * unavailable; claim recovery still works for this open but cannot remember resolutions.
   */
  _ensureClaimResolutions() {
    if (this._claimResolutionsCreated) return this._claimResolutions;
    this._claimResolutionsCreated = true;
    if (this._resolutionOption) {
      this._claimResolutions = this._resolutionOption;
      return this._claimResolutions;
    }
    try {
      this._claimResolutions = new ClaimResolutionStore({
        origin: globalThis.location?.origin ?? "",
        worldId: globalThis.game?.world?.id ?? "",
        userId: globalThis.game?.user?.id ?? "",
        canvasId: "shared",
        storage: globalThis.localStorage ?? null,
        now: this._now
      });
    } catch (error) {
      this._reportError(error);
      this._claimResolutions = null;
    }
    return this._claimResolutions;
  }

  async _ensureTransport() {
    if (this._transport) return this._transport;
    if (!this._transportPromise) {
      this._transportPromise = (async () => {
        try {
          const [socket, editSession] = await Promise.all([
            import("../socket.mjs"),
            import("../edit-session.mjs")
          ]);
          // The lease must use a fresh per-page client session id; the persistent tab id
          // above is only draft identity, so a reload can still find its own draft.
          this._transport = createSocketTransport({
            notesStore,
            clientSessionId: editSession.clientSessionId ?? randomId("page-"),
            requestEditReply: socket.requestEditReply,
            requestWrite: socket.requestWrite,
            now: this._now
          });
        } catch (error) {
          this._transportPromise = null;
          throw error;
        }
        return this._transport;
      })();
    }
    return this._transportPromise;
  }

  _finishClose({ reason, result }) {
    const noteId = this.noteId;
    if (noteId) unregisterEditorDocument(noteId, this.root);
    this._removeOutsideDismiss();
    this._source?.destroy();
    this._imageEditor?.destroy();
    this._source = null;
    this._imageEditor = null;
    this._imageSourceMode = false;
    this._pendingImageEdit = null;
    this._pendingImageInsert = false;
    this._pendingImagePaste = null;
    this._imagePasteUndo = [];
    this._imagePasteRedo = [];
    this._applyingImagePasteHistory = false;
    this._ui = null;
    this._parsed = null;
    this._template = null;
    this._skin = null;
    this._session = null;
    this._closing = false;
    this._readOnly = true;
    this.noteId = null;
    this.root.replaceChildren();
    this.root.dataset.noteId = "";
    this.root.dataset.state = "closed";
    this._onClose?.({ noteId, reason, result });
  }

  _reportError(error) {
    // UI callbacks are untrusted; never throw from them or recurse.
    try {
      console.error?.("Journalinator editor:", error);
    } catch {
      // Ignore console failures in constrained environments.
    }
  }
}

export { MAX_BODY_LENGTH };
