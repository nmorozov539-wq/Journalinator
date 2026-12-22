/**
 * Canvas/chat clipboard controller for Journalinator 0.11.9.
 *
 * Native copy/cut/paste events are the keyboard transport. The graph snapshot stays in the
 * in-memory service; the OS clipboard receives only an opaque marker and public reference tokens.
 * Shared writes use the confirmed request/reply path, private writes use one revisioned workspace
 * save, and a Cut never removes its source before destination persistence is confirmed.
 */
import { t } from "../../i18n.mjs";
import { placeNewMember } from "../../visual-boards.mjs";
import { requestEditReply } from "../../socket.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { privateStore } from "../../store/private-store.mjs";
import { buildClipboardTransfer } from "../../private-transfer.mjs";
import {
  chatReferenceText, clipboardMarker, expectationIds, isOpaqueClipboardText,
  opaqueClipboardText, parseChatReferenceTokens, parseClipboardMarker, privateSourceExpectation,
  sameExpectation, sharedSourceExpectation, stableHash
} from "../../clipboard-model.mjs";
import { clipboardService } from "../../clipboard-service.mjs";
import { insertChatReferenceText } from "../../chat-input.mjs";
import { sharedChatNote } from "../../chat.mjs";
import { noteLockedByOther } from "../private-workspace/pins.mjs";
import { isDirectWriteMode } from "../../store/write-mode.mjs";
import { directEditBlocked } from "../../socket/direct-editor.mjs";

const CUT_MARK_CLASS = "jn-cut-pending";

function randomId() {
  return globalThis.foundry?.utils?.randomID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

function operationId() {
  return `${randomId()}${randomId()}`.slice(0, 32);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isTextTarget(target) {
  return !!target?.closest?.(
    "input, textarea, select, [contenteditable]:not([contenteditable='false']), prose-mirror"
  );
}

function canvasFor(host) {
  return host._currentView() === "private"
    ? host._privateWorkspace()?.canvas ?? null
    : host._sharedCanvas();
}

function sourceFor(host) {
  if (host._currentView() === "private") {
    const workspace = host._privateWorkspace();
    if (!workspace?.page || !workspace.workspace) return null;
    return {
      kind: "private",
      pageId: workspace.page.id,
      userId: game.user?.id ?? "",
      worldId: game.world?.id ?? "",
      workspace: workspace.workspace
    };
  }
  return {
    kind: "shared",
    userId: game.user?.id ?? "",
    worldId: game.world?.id ?? "",
    pages: notesStore.getSharedNotes(),
    layout: notesStore.getLayout()
  };
}

function transferFor(source, noteIds, freePinIds, fromUserId) {
  return buildClipboardTransfer({
    kind: source.kind,
    pages: source.pages,
    layout: source.layout,
    workspace: source.workspace
  }, { noteIds, freePinIds, fromUserId });
}

function expectationFor(source, noteIds, freePinIds) {
  return source.kind === "private"
    ? privateSourceExpectation(source.workspace, noteIds, freePinIds)
    : sharedSourceExpectation(source.pages, source.layout, noteIds, freePinIds);
}

function sourceDescriptor(source, noteIds, freePinIds) {
  return {
    kind: source.kind,
    pageId: source.pageId ?? null,
    userId: source.userId,
    worldId: source.worldId,
    noteIds: [...noteIds],
    freePinIds: [...freePinIds]
  };
}

function privateCaptureProxy(source, workspace = source?.workspace) {
  if (!source?.pageId) return null;
  return { page: { id: source.pageId }, workspace };
}

/**
 * Validate current private-world/user/owner-page/schema state and, for a Cut, the captured
 * fingerprint and local note locks. Read-only copies still require a live owned workspace.
 */
function validatePrivateCapture(source, noteIds, freePinIds, expectation, {
  requireFingerprint = false, requireLocks = false
} = {}) {
  if (source?.kind !== "private" || !source.pageId) return { ok: false, reason: "missing" };
  if (source.worldId !== (game.world?.id ?? "") || source.userId !== (game.user?.id ?? "")) {
    return { ok: false, reason: "ownership" };
  }
  const page = privateStore.findById(source.pageId);
  if (!page) return { ok: false, reason: "missing" };
  if (privateStore.ownerId?.(page) !== game.user?.id
      || privateStore.state?.(page) !== "active"
      || privateStore.findActive?.(game.user.id)?.id !== page.id) {
    return { ok: false, reason: "ownership" };
  }
  let status;
  try { status = privateStore.inspectWorkspace(page); }
  catch { return { ok: false, reason: "schema" }; }
  if (!status?.ok) return { ok: false, reason: "schema" };
  if (requireFingerprint) {
    const current = privateSourceExpectation(status.workspace, noteIds, freePinIds);
    if (!sameExpectation(current, expectation)) return { ok: false, reason: "stale" };
  }
  const proxy = { page, workspace: status.workspace };
  if (requireLocks && noteIds.some(id => noteLockedByOther(proxy, id))) {
    return { ok: false, reason: "locked" };
  }
  return { ok: true, page, status, workspace: status.workspace, proxy };
}

function sourceIds(state) {
  return {
    noteIds: Array.isArray(state?.source?.noteIds) ? state.source.noteIds : [],
    freePinIds: Array.isArray(state?.source?.freePinIds) ? state.source.freePinIds : []
  };
}

function handlePrivateValidationFailure(service, state, validation, clearMarks) {
  if (validation.reason === "ownership" || validation.reason === "missing"
      || validation.reason === "schema") {
    if (service.isCurrent(state)) service.clear();
    clearMarks();
    notify("warn", "JN.Clipboard.Stale");
    return;
  }
  if (state.mode === "cut") service.downgradeCutToCopy(state.cutIntentId);
  clearMarks();
  notify("warn", validation.reason === "locked"
    ? "JN.Lock.LockedAction" : "JN.Clipboard.StaleCut");
}

function selectionFor(host, source, canvas) {
  const noteIds = canvas?.getSelectedNoteIds?.() ?? [];
  const pinRefs = canvas?.getSelectedPinRefs?.() ?? [];
  const labelIds = canvas?.getSelectedLabelIds?.() ?? [];
  const boardId = canvas?.visualBoards?.selectedId ?? null;
  const layout = source.kind === "private" ? source.workspace.layout : notesStore.getLayout();
  const notes = new Set(noteIds);
  const freePinIds = [];
  const attachedWithoutOwner = [];
  for (const ref of pinRefs) {
    if (typeof ref !== "string") continue;
    if (ref.startsWith("p:")) {
      const id = ref.slice(2);
      const pin = layout?.pins?.[id];
      if (!pin) continue;
      if (!pin.noteId) freePinIds.push(id);
      else if (!notes.has(pin.noteId)) attachedWithoutOwner.push(ref);
    } else if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      const owner = split < 0 ? "" : ref.slice(2, split);
      if (owner && !notes.has(owner)) attachedWithoutOwner.push(ref);
    }
  }
  const looseLabels = labelIds.filter(id => {
    const label = layout?.labels?.[id];
    return label && (!label.noteId || !notes.has(label.noteId));
  });
  return {
    noteIds,
    freePinIds: [...new Set(freePinIds)],
    unsupported: !!boardId || attachedWithoutOwner.length > 0 || looseLabels.length > 0,
    boardId
  };
}

function notify(level, key, data = {}) {
  ui.notifications?.[level]?.(t(key, data));
}

export function createClipboardController(host, {
  service = clipboardService, document: doc = globalThis.document,
  platform = globalThis.navigator
} = {}) {
  let bound = false;
  let pasteHandler = null;
  let lastPointer = null;
  let pasteInFlight = null;
  let unsubscribe = null;

  function canvasTarget(target) {
    const canvas = canvasFor(host);
    return canvas?.root?.contains?.(target) ? canvas : null;
  }

  function chatTarget(target) {
    return target?.closest?.("#chat-message") ?? null;
  }

  function selectedNoteLocked(canvas, noteIds, source) {
    if (source.kind === "private") {
      const proxy = privateCaptureProxy(source);
      return !!proxy && noteIds.some(id => noteLockedByOther(proxy, id));
    }
    return noteIds.some(id => canvas?.isNoteLocked?.(id) === true || host._noteLocked?.(id) === true)
      || (isDirectWriteMode() && directEditBlocked(noteIds));
  }

  function selectedNoteEditing(noteIds, source) {
    if (source.kind === "private") {
      const editor = host._privateEditor?.();
      return editor?.isEditing === true && noteIds.includes(editor.noteId);
    }
    const editor = host._sharedEditor?.();
    return editor?.isEditing?.() === true && noteIds.includes(editor.noteId);
  }

  function clearMarks() {
    const root = host.element;
    root?.querySelectorAll?.(`.${CUT_MARK_CLASS}`).forEach(element =>
      element.classList.remove(CUT_MARK_CLASS));
  }

  function markPending(details) {
    clearMarks();
    const root = host.element;
    if (!root || !details) return;
    const canvas = canvasFor(host);
    for (const id of details.noteIds ?? []) canvas?.cardEls?.get(id)?.classList.add(CUT_MARK_CLASS);
    for (const ref of details.freePinRefs ?? []) {
      root.querySelector(`[data-pin-ref="${CSS.escape(ref)}"]`)?.classList.add(CUT_MARK_CLASS);
    }
  }

  function clipboardText(transfer, origin) {
    const ids = (transfer?.notes ?? []).map(entry => entry?.note?.id).filter(Boolean);
    if (origin === "shared" && ids.length) return chatReferenceText(ids);
    return opaqueClipboardText(service.current?.nonce ?? "");
  }

  function prepareSelection({ cut = false } = {}) {
    const source = sourceFor(host);
    const canvas = canvasFor(host);
    if (!source || !canvas) return { ok: false, reason: "unavailable" };
    const selection = selectionFor(host, source, canvas);
    if (selection.unsupported) {
      notify("warn", "JN.Clipboard.UnsupportedSelection");
      return { ok: false, reason: "unsupported", preserve: true };
    }
    if (!selection.noteIds.length && !selection.freePinIds.length) {
      return { ok: false, reason: "nothing" };
    }
    if (selectedNoteLocked(canvas, selection.noteIds, source)) {
      notify("warn", "JN.Lock.LockedAction");
      return { ok: false, reason: "locked", preserve: true };
    }
    if (selectedNoteEditing(selection.noteIds, source)) {
      notify("warn", "JN.Clipboard.FinishEditing");
      return { ok: false, reason: "editing", preserve: true };
    }
    let transfer;
    let expectation;
    try {
      transfer = transferFor(source, selection.noteIds, selection.freePinIds, source.userId);
      expectation = expectationFor(source, selection.noteIds, selection.freePinIds);
    } catch (error) {
      notify("warn", error.message || t("JN.Clipboard.UnsupportedSelection"));
      return { ok: false, reason: "invalid", preserve: true };
    }
    if (!expectation) {
      notify("warn", "JN.Clipboard.Stale");
      return { ok: false, reason: "stale", preserve: true };
    }
    if (source.kind === "private") {
      const validation = validatePrivateCapture(
        { kind: "private", pageId: source.pageId, userId: source.userId, worldId: source.worldId },
        selection.noteIds, selection.freePinIds, expectation,
        { requireFingerprint: true, requireLocks: true }
      );
      if (!validation.ok) {
        if (validation.reason === "ownership" || validation.reason === "missing"
            || validation.reason === "schema") {
          const current = service.current;
          if (current?.source?.kind === "private" && current.source.pageId === source.pageId) {
            service.clear();
            clearMarks();
          }
          notify("warn", "JN.Clipboard.Stale");
        } else if (validation.reason === "locked") {
          notify("warn", "JN.Lock.LockedAction");
        } else {
          notify("warn", "JN.Clipboard.Stale");
        }
        return { ok: false, reason: validation.reason, preserve: true };
      }
    }
    const descriptor = sourceDescriptor(source, selection.noteIds, selection.freePinIds);
    const value = cut
      ? service.setCut({ transfer, expectation, source: descriptor, origin: source.kind })
      : service.setCopy({ transfer, expectation, source: descriptor, origin: source.kind });
    if (!value) return { ok: false, reason: "unavailable" };
    if (cut) markPending({ noteIds: selection.noteIds, freePinRefs: selection.freePinIds.map(id => `p:${id}`) });
    else clearMarks();
    return {
      ok: true,
      cut,
      origin: source.kind,
      nonce: value.nonce,
      text: clipboardText(transfer, source.kind),
      noteIds: selection.noteIds,
      freePinIds: selection.freePinIds
    };
  }

  function writeClipboardData(data, details) {
    if (!data?.setData || !details?.ok) return false;
    const current = service.current;
    if (!current) return false;
    data.setData("application/x-journalinator-clipboard", clipboardMarker(current.nonce, current.origin));
    data.setData("text/plain", details.text || "");
    return true;
  }

  function onCopy(event) {
    const canvas = canvasTarget(event.target);
    if (!canvas || isTextTarget(event.target)) return;
    if (globalThis.getSelection && !globalThis.getSelection()?.isCollapsed) return;
    const details = prepareSelection({ cut: event.type === "cut" });
    if (!details.ok) {
      if (details.preserve || details.reason === "unsupported") event.preventDefault();
      return;
    }
    if (!writeClipboardData(event.clipboardData, details)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    notify("info", "JN.Clipboard.Copied", { count: details.noteIds.length + details.freePinIds.length });
  }

  function placementFor(canvas) {
    if (lastPointer) {
      const rect = canvas.root.getBoundingClientRect?.();
      if (rect && lastPointer.clientX >= rect.left && lastPointer.clientX <= rect.right
          && lastPointer.clientY >= rect.top && lastPointer.clientY <= rect.bottom) {
        return canvas.viewport.toWorld(lastPointer.clientX, lastPointer.clientY);
      }
    }
    return canvas.newCardPosition();
  }

  function destinationFor(host) {
    if (host._currentView() === "private") {
      const workspace = host._privateWorkspace();
      if (!workspace?.page) return null;
      return {
        kind: "private",
        workspace,
        canvas: workspace.canvas,
        key: { kind: "private", pageId: workspace.page.id, userId: game.user?.id ?? "" }
      };
    }
    return {
      kind: "shared",
      canvas: host._sharedCanvas(),
      key: { kind: "shared", worldId: game.world?.id ?? "" }
    };
  }

  function sameCanvas(source, destination) {
    if (!source || !destination) return false;
    return source.kind === destination.kind
      && (source.kind === "shared"
        ? source.worldId === destination.key.worldId
        : source.pageId === destination.key.pageId && source.userId === destination.key.userId);
  }

  function bundleOrigin(transfer) {
    const xs = [];
    const ys = [];
    for (const entry of transfer?.notes ?? []) {
      if (Number.isFinite(entry?.card?.x)) xs.push(entry.card.x);
      if (Number.isFinite(entry?.card?.y)) ys.push(entry.card.y);
    }
    for (const pin of Object.values(transfer?.freePins ?? {})) {
      if (Number.isFinite(pin?.x)) xs.push(pin.x);
      if (Number.isFinite(pin?.y)) ys.push(pin.y);
    }
    return {
      x: xs.length ? Math.min(...xs) : 0,
      y: ys.length ? Math.min(...ys) : 0
    };
  }

  async function confirmed(message) {
    let reply = await requestEditReply(message, { timeoutMs: 10000 });
    if (reply?.type !== "timeout") return reply;
    const status = await requestEditReply({
      type: "clipboardStatus", operationId: message.operationId
    }, { timeoutMs: 5000 });
    if (status?.type === "clipboardStatusResult" && status.found) return status.result;
    return reply;
  }

  async function validateSharedSource(state) {
    const ids = expectationIds(state.expectation);
    const reply = await requestEditReply({
      type: "clipboardValidateSource",
      expectation: state.expectation,
      noteIds: ids.noteIds,
      freePinIds: ids.freePinIds
    }, { timeoutMs: 5000 });
    return reply?.type === "clipboardSourceValid" && reply.valid === true;
  }

  async function removeSharedSource(state, destinationOperationId = null, destinationPrivatePageId = null,
    cleanupOperationId = operationId()) {
    const ids = expectationIds(state.expectation);
    const request = {
      type: "clipboardRemoveShared",
      operationId: cleanupOperationId,
      ...(destinationOperationId ? { destinationOperationId } : {}),
      ...(destinationPrivatePageId ? { destinationPrivatePageId } : {}),
      expectation: state.expectation,
      noteIds: ids.noteIds,
      freePinIds: ids.freePinIds
    };
    let reply = await confirmed(request);
    // The direct handler records the intent before touching any source page. A partial write is
    // repaired with the same operation id; a fresh id would fail the original fingerprint and
    // could not identify which notes already belong to this Cut.
    if (reply?.reason === "partial-source" || reply?.reason === "receipt-write-failed") {
      reply = await confirmed(request);
    }
    return reply?.type === "clipboardSourceRemoved";
  }

  async function removePrivateSource(host, state, cleanupOperationId = null,
    destinationId = null) {
    const source = state.source;
    if (!source?.pageId) return false;
    const ids = sourceIds(state);
    const sourcePage = privateStore.findById(source.pageId);
    const currentReceipt = sourcePage && privateStore.inspectWorkspace(sourcePage)
      ?.workspace?.clipboardReceipts?.[cleanupOperationId];
    if (currentReceipt) return currentReceipt.kind === "cleanup"
      && currentReceipt.userId === game.user.id
      && currentReceipt.intentHash === stableHash(state.expectation)
      && currentReceipt.destinationId === destinationId
      && stableHash(currentReceipt.noteIds) === stableHash(ids.noteIds)
      && stableHash(currentReceipt.freePinIds) === stableHash(ids.freePinIds);
    const validation = validatePrivateCapture(
      source, ids.noteIds, ids.freePinIds, state.expectation,
      { requireFingerprint: true, requireLocks: true }
    );
    if (!validation.ok) return false;
    const currentWorkspace = host._privateWorkspace?.();
    if (currentWorkspace?.page?.id === source.pageId) {
      const result = await currentWorkspace.removeClipboardSelection({
        noteIds: source.noteIds,
        freePinIds: source.freePinIds,
        expectation: state.expectation, operationId: cleanupOperationId, destinationId
      });
      return result?.ok === true;
    }
    const data = clone(validation.workspace);
    const undoId = randomId();
    const deletedAt = Date.now();
    for (const id of source.noteIds) {
      const note = data.notes?.[id];
      if (!note) return false;
      data.trash.unshift({ note, card: data.layout?.cards?.[id] ?? null, deletedAt, undoId });
      delete data.notes[id];
      delete data.layout?.cards?.[id];
    }
    const removedRefs = new Set(source.freePinIds.map(id => `p:${id}`));
    for (const id of source.freePinIds) {
      if (!data.layout?.pins?.[id] || data.layout.pins[id].noteId) return false;
      delete data.layout.pins[id];
    }
    for (const [id, link] of Object.entries(data.layout?.pinLinks ?? {})) {
      if (removedRefs.has(link?.source) || removedRefs.has(link?.target)) delete data.layout.pinLinks[id];
    }
    if (removedRefs.size) {
      for (const note of Object.values(data.notes ?? {})) {
        if (!Array.isArray(note.links)) continue;
        note.links = note.links.filter(link =>
          !removedRefs.has(link?.sourcePinRef) && !removedRefs.has(link?.targetPinRef))
          .map(link => Array.isArray(link.routeAnchors)
            ? { ...link, routeAnchors: link.routeAnchors.filter(route => !removedRefs.has(route?.pinRef)) }
            : link);
      }
    }
    if (cleanupOperationId) {
      data.clipboardReceipts ??= {};
      data.clipboardReceipts[cleanupOperationId] = { kind: "cleanup",
        intentHash: stableHash(state.expectation), destinationId, userId: game.user.id,
        noteIds: [...ids.noteIds], freePinIds: [...ids.freePinIds], at: Date.now() };
    }
    try {
      await privateStore.save(validation.page, data, validation.status.rev, { origin: "client" });
      return true;
    } catch {
      const after = privateStore.inspectWorkspace(validation.page);
      const receipt = after?.ok && after.workspace.clipboardReceipts?.[cleanupOperationId];
      return receipt?.kind === "cleanup" && receipt.intentHash === stableHash(state.expectation)
        && receipt.destinationId === destinationId && receipt.userId === game.user.id;
    }
  }

  async function moveSameCanvas(host, state, destination, placement) {
    const intentId = state.cutIntentId;
    const origin = bundleOrigin(state.transfer);
    const dx = placement.x - origin.x;
    const dy = placement.y - origin.y;
    if (destination.kind === "private") {
      const result = await destination.workspace.moveClipboardSelection({
        noteIds: state.source.noteIds,
        freePinIds: state.source.freePinIds,
        dx, dy,
        expectation: state.expectation
      });
      if (!result?.ok) return { ok: false, reason: result?.reason ?? "rejected" };
      if (service.isCutIntentCurrent(intentId)) service.completeMove(intentId);
      clearMarks();
      return {
        ok: true,
        noteIds: result.noteIds,
        freePinRefs: result.freePinRefs,
        count: state.source.noteIds.length + state.source.freePinIds.length
      };
    }
    const reply = await confirmed({
      type: "clipboardMoveShared",
      operationId: operationId(),
      noteIds: state.source.noteIds,
      freePinIds: state.source.freePinIds,
      expectation: state.expectation,
      dx, dy
    });
    if (reply?.type !== "clipboardMoveApplied") {
      if (reply?.type === "timeout" || reply?.reason === "uncertain-move") {
        notify("warn", "JN.Clipboard.PasteUncertain");
        service.downgradeCutToCopy(intentId);
        clearMarks();
      }
      return { ok: false, reason: reply?.reason ?? reply?.type ?? "rejected" };
    }
    if (service.isCutIntentCurrent(intentId)) service.completeMove(intentId);
    clearMarks();
    return {
      ok: true,
      noteIds: reply.noteIds ?? state.source.noteIds,
      freePinRefs: reply.freePinRefs ?? state.source.freePinIds.map(id => `p:${id}`),
      count: (reply.noteIds?.length ?? 0) + (reply.freePinIds?.length ?? 0)
    };
  }

  async function importToPrivate(host, state, placement, offset, canonical, pending = null) {
    const workspace = host._privateWorkspace();
    if (!workspace?.page) {
      if (pending && !pending.uncertain) service.abandonPaste(pending.operationId);
      notify("warn", "JN.Clipboard.NoPrivateWorkspace");
      return { ok: false, reason: "no-workspace" };
    }
    if (pending) service.markPasteInFlight(pending.operationId);
    const result = await workspace.importClipboardTransfer(state.transfer, placement, offset,
      pending?.operationId ?? null,
      state.mode === "cut" || pending?.wasCut ? stableHash(state.expectation) : "");
    if (!result?.ok) {
      if (result?.noWrite && !pending?.uncertain) service.abandonPaste(pending?.operationId);
      else service.markPasteUncertain(pending?.operationId);
      notify("warn", "JN.Board.ChooseDestination");
      return { ok: false, reason: result?.reason ?? "rejected" };
    }
    let privateDestinationOperationId = null;
    if (isDirectWriteMode() && state.mode === "cut" && state.origin === "shared") {
      const page = privateStore.findById(workspace.page.id);
      const inspected = page ? privateStore.inspectWorkspace(page) : null;
      const workspaceReceipt = inspected?.workspace?.clipboardReceipts?.[pending?.operationId];
      const saved = inspected?.ok && result.noteIds.every(id => {
        const card = inspected.workspace.layout?.cards?.[id];
        return !!inspected.workspace.notes?.[id] && !!card?.boardId
          && placeNewMember(inspected.workspace.layout.subBoards, card, "cards", card.boardId) === card.boardId;
      }) && result.freePinRefs.every(ref => {
        const pin = inspected.workspace.layout?.pins?.[ref.slice(2)];
        return !!pin?.boardId
          && placeNewMember(inspected.workspace.layout.subBoards, pin, "pins", pin.boardId) === pin.boardId;
      }) && workspaceReceipt?.userId === game.user.id
        && workspaceReceipt.sourceHash === stableHash(state.expectation)
        && workspaceReceipt.intentHash === stableHash({ transfer: state.transfer,
          placement, offset, pageId: workspace.page.id, userId: game.user.id,
          sourceHash: stableHash(state.expectation) })
        && ["notes", "cards", "labels", "pins", "pinLinks"].every(kind =>
          Object.entries(workspaceReceipt.hashes?.[kind] ?? {}).every(([id, hash]) =>
            stableHash(kind === "notes" ? inspected.workspace.notes?.[id]
              : inspected.workspace.layout?.[kind]?.[id]) === hash));
      if (!saved) {
        notify("warn", "JN.Clipboard.CutCleanupFailed");
        return { ok: false, reason: "unconfirmed-destination" };
      }
      privateDestinationOperationId = pending?.operationId ?? null;
      if (!privateDestinationOperationId) {
        notify("warn", "JN.Clipboard.CutCleanupFailed");
        return { ok: false, reason: "unconfirmed-destination" };
      }
    }
    let cleanupFailed = false;
    if (state.mode === "cut") {
      const intentId = state.cutIntentId;
      if (!service.isCutIntentCurrent(intentId)) {
        notify("warn", "JN.Clipboard.MoveCancelled");
        return {
          ok: true, cancelled: true, cleanupFailed: false,
          noteIds: result.noteIds, freePinRefs: result.freePinRefs,
          count: (result.noteIds?.length ?? 0) + (result.freePinRefs?.length ?? 0),
          canonical
        };
      }
      const revalidated = state.origin === "shared"
        ? (pending?.cleanupStarted ? true : await validateSharedSource(state))
        : (pending?.cleanupStarted || validatePrivateCapture(
          state.source, sourceIds(state).noteIds, sourceIds(state).freePinIds,
          state.expectation, { requireFingerprint: true, requireLocks: true }
        ).ok);
      // The validation above may be an awaited round trip. A close/replacement during it must
      // still retain the original and leave any newer clipboard intent untouched.
      if (!service.isCutIntentCurrent(intentId)) {
        notify("warn", "JN.Clipboard.MoveCancelled");
        return {
          ok: true, cancelled: true, cleanupFailed: false,
          noteIds: result.noteIds, freePinRefs: result.freePinRefs,
          count: (result.noteIds?.length ?? 0) + (result.freePinRefs?.length ?? 0),
          canonical
        };
      }
      if (revalidated) service.markCleanup(pending?.operationId);
      const removed = revalidated && (state.origin === "shared"
        ? await removeSharedSource(state, privateDestinationOperationId, workspace.page.id,
          pending?.cleanupOperationId)
        : await removePrivateSource(host, state, pending?.cleanupOperationId,
          pending?.operationId));
      if (!removed) {
        cleanupFailed = true;
        notify("warn", revalidated
          ? "JN.Clipboard.CutCleanupFailed" : "JN.Clipboard.StaleCut");
        if (!revalidated) {
          service.downgradeCutToCopy(intentId);
          service.finishPaste(pending?.operationId);
        }
      }
      if (removed) service.completeMove(intentId);
      clearMarks();
    }
    if (!cleanupFailed) service.finishPaste(pending?.operationId);
    return {
      ok: true,
      cleanupFailed,
      noteIds: result.noteIds,
      freePinRefs: result.freePinRefs,
      count: (result.noteIds?.length ?? 0) + (result.freePinRefs?.length ?? 0),
      canonical
    };
  }

  async function selectSharedPasted(host, reply) {
    try { await host.render?.(); } catch { /* selection is still attempted below */ }
    const canvas = host._sharedCanvas();
    const noteIds = Array.isArray(reply?.noteIds) ? reply.noteIds : [];
    const freePinRefs = Array.isArray(reply?.freePinRefs) ? reply.freePinRefs : [];
    if (noteIds.length || freePinRefs.length) {
      canvas.selection.setSelection(noteIds, noteIds.length === 1 ? noteIds[0] : null, [], freePinRefs, []);
    }
  }

  async function importToShared(host, state, placement, offset, pending = null) {
    if (!host._sharedWritable?.()) {
      if (pending && !pending.uncertain) service.abandonPaste(pending.operationId);
      if (!game.users?.activeGM) notify("warn", "JN.Notices.NoGM");
      else host._warnIncompatible?.();
      return { ok: false, reason: "read-only" };
    }
    const intentId = state.mode === "cut" ? state.cutIntentId : null;
    const ids = (state.mode === "cut" || pending?.wasCut) && state.origin === "shared"
      ? expectationIds(state.expectation) : { noteIds: [], freePinIds: [] };
    const pasteOperationId = pending?.operationId ?? operationId();
    if (pending) service.markPasteInFlight(pasteOperationId);
    const reply = await confirmed({
      type: "clipboardPasteShared",
      operationId: pasteOperationId,
      transfer: state.transfer,
      placement,
      offset,
      ...((state.mode === "cut" || pending?.wasCut) && state.origin === "shared" ? {
        sourceExpectation: state.expectation,
        sourceNoteIds: ids.noteIds,
        sourceFreePinIds: ids.freePinIds
      } : {})
    });
    if (reply?.type !== "clipboardPasteApplied") {
      const definitelyNoWrite = reply?.type === "clipboardRejected"
        && ["incompatible", "invalid", "invalid-transfer", "too-large", "stale-source",
          "locked-source", "invalid-operation"].includes(reply.reason);
      if (definitelyNoWrite && !pending?.uncertain) {
        service.abandonPaste(pasteOperationId);
      } else service.markPasteUncertain(pasteOperationId);
      if (reply?.type === "timeout") {
        notify("warn", "JN.Clipboard.PasteUncertain");
        if (state.mode === "cut") service.downgradeCutToCopy(intentId);
        clearMarks();
      } else if (reply?.reason === "stale-source" || reply?.reason === "locked-source") {
        notify("warn", "JN.Clipboard.StaleCut");
        if (!pending?.uncertain) service.downgradeCutToCopy(intentId);
        clearMarks();
      } else {
        notify("warn", "JN.Clipboard.PasteFailed");
      }
      return { ok: false, reason: reply?.reason ?? reply?.type ?? "rejected" };
    }
    await selectSharedPasted(host, reply);
    let cleanupFailed = false;
    if (state.mode === "cut") {
      if (!service.isCutIntentCurrent(intentId)) {
        notify("warn", "JN.Clipboard.MoveCancelled");
        return {
          ok: true, cancelled: true, cleanupFailed: false,
          noteIds: reply.noteIds ?? [], freePinRefs: reply.freePinRefs ?? [],
          count: reply.count ?? 0, canonical: host._sharedCanvas()
        };
      }
      const revalidated = state.origin === "private"
        ? (pending?.cleanupStarted || validatePrivateCapture(
          state.source, sourceIds(state).noteIds, sourceIds(state).freePinIds,
          state.expectation, { requireFingerprint: true, requireLocks: true }
        ).ok)
        : (pending?.cleanupStarted ? true : await validateSharedSource(state));
      if (!service.isCutIntentCurrent(intentId)) {
        notify("warn", "JN.Clipboard.MoveCancelled");
        return {
          ok: true, cancelled: true, cleanupFailed: false,
          noteIds: reply.noteIds ?? [], freePinRefs: reply.freePinRefs ?? [],
          count: reply.count ?? 0, canonical: host._sharedCanvas()
        };
      }
      if (revalidated) service.markCleanup(pasteOperationId);
      const removed = revalidated && (state.origin === "private"
        ? await removePrivateSource(host, state, pending?.cleanupOperationId,
          pasteOperationId)
        : await removeSharedSource(state, pasteOperationId, null,
          pending?.cleanupOperationId));
      if (!removed) {
        cleanupFailed = true;
        notify("warn", revalidated
          ? "JN.Clipboard.CutCleanupFailed" : "JN.Clipboard.StaleCut");
        if (!revalidated) {
          service.downgradeCutToCopy(intentId);
          service.finishPaste(pasteOperationId);
        }
      }
      if (removed) service.completeMove(intentId);
      clearMarks();
    }
    if (!cleanupFailed) service.finishPaste(pasteOperationId);
    return {
      ok: true,
      cleanupFailed,
      noteIds: reply.noteIds ?? [],
      freePinRefs: reply.freePinRefs ?? [],
      count: reply.count ?? 0,
      canonical: host._sharedCanvas()
    };
  }

  async function pasteState(state, host, canvas) {
    if (!state?.transient && !service.isCurrent(state)) {
      return { ok: false, reason: "superseded" };
    }
    const destination = destinationFor(host);
    if (!destination) {
      notify("warn", "JN.Clipboard.NoPrivateWorkspace");
      return { ok: false, reason: "no-workspace" };
    }
    const ids = sourceIds(state);
    const pendingBeforeValidation = service.isCurrent(state)
      ? service.pendingPaste(destination.key) : null;
    if (state.mode === "cut") {
      if (state.origin === "private") {
        const validation = validatePrivateCapture(
          state.source, ids.noteIds, ids.freePinIds, state.expectation,
          { requireFingerprint: true, requireLocks: true }
        );
        if (!validation.ok && !pendingBeforeValidation?.cleanupStarted) {
          handlePrivateValidationFailure(service, state, validation, clearMarks);
          return { ok: false, reason: validation.reason };
        }
      } else if (!pendingBeforeValidation?.cleanupStarted && !await validateSharedSource(state)) {
        notify("warn", "JN.Clipboard.StaleCut");
        service.downgradeCutToCopy(state.cutIntentId);
        clearMarks();
        return { ok: false, reason: "stale-source" };
      }
    } else if (state.origin === "private" && !pendingBeforeValidation?.cleanupStarted) {
      const validation = validatePrivateCapture(
        state.source, ids.noteIds, ids.freePinIds, state.expectation,
        { requireFingerprint: false, requireLocks: false }
      );
      if (!validation.ok) {
        handlePrivateValidationFailure(service, state, validation, clearMarks);
        return { ok: false, reason: validation.reason };
      }
    }
    const current = service.isCurrent(state);
    const prior = current ? service.pendingPaste(destination.key) : null;
    const offset = prior?.offset ?? (current ? service.nextPasteOffset(destination.key) : { x: 0, y: 0 });
    const placement = prior?.placement ?? placementFor(destination.canvas);
    if (state.mode === "cut" && sameCanvas(state.source, destination)) {
      return moveSameCanvas(host, state, destination, placement);
    }
    const pending = current ? service.beginPaste(destination.key, {
      operationId: operationId(), cleanupOperationId: operationId(), placement, offset,
      wasCut: state.mode === "cut"
    }) : null;
    if (current && !pending) return { ok: false, reason: "pending-destination" };
    if (destination.kind === "shared") return importToShared(host, state, placement, offset, pending);
    return importToPrivate(host, state, placement, offset, destination.canvas, pending);
  }

  function fallbackStateFromTokens(host, text) {
    const ids = parseChatReferenceTokens(text);
    const liveIds = ids.filter(id => sharedChatNote(id));
    if (!liveIds.length) return null;
    const source = {
      kind: "shared",
      userId: game.user?.id ?? "",
      worldId: game.world?.id ?? "",
      pages: notesStore.getSharedNotes(),
      layout: notesStore.getLayout()
    };
    try {
      const transfer = transferFor(source, liveIds, [], game.user?.id ?? "");
      const expectation = expectationFor(source, liveIds, []);
      return {
        version: 1, nonce: "", intentId: "", cutIntentId: null, transient: true,
        origin: "shared", mode: "copy", transfer, expectation,
        source: sourceDescriptor(source, liveIds, []), destinationKey: null, pasteCount: 0
      };
    } catch {
      return null;
    }
  }

  function insertChatReferences(target, text) {
    return insertChatReferenceText(target, text, { document: doc });
  }

  async function onPaste(event) {
    const data = event.clipboardData;
    if (!data) return;
    const custom = data.getData("application/x-journalinator-clipboard");
    const plain = data.getData("text/plain");
    const parsed = parseClipboardMarker(custom);
    const state = parsed ? service.resolveMarker(parsed) : null;
    const chat = chatTarget(event.target);

    if (chat) {
      if (isTextTarget(event.target) || chat) {
        if (parsed) {
          if (!state || state.origin !== "shared"
              || !(state.transfer?.notes ?? []).length) {
            event.preventDefault();
            event.stopImmediatePropagation();
            notify("warn", "JN.Clipboard.ChatPrivateRejected");
            return;
          }
          const text = chatReferenceText(state.transfer.notes.map(entry => entry?.note?.id));
          if (insertChatReferences(chat, text)) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
          return;
        }
        if (isOpaqueClipboardText(plain)) {
          event.preventDefault();
          event.stopImmediatePropagation();
          notify("warn", "JN.Clipboard.ChatPrivateRejected");
          return;
        }
        if (parseChatReferenceTokens(plain).some(id => sharedChatNote(id))) {
          if (insertChatReferences(chat, plain)) {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
        }
        return;
      }
    }

    const canvas = canvasTarget(event.target);
    if (!canvas || isTextTarget(event.target)) return;
    if (parsed) {
      if (!state) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (pasteInFlight) return;
      pasteInFlight = pasteState(state, host, canvas);
      let result;
      try { result = await pasteInFlight; }
      finally { pasteInFlight = null; }
      if (result?.ok && !result.cleanupFailed) {
        notify("info", "JN.Clipboard.Pasted", { count: result.count ?? 0 });
      }
      return;
    }
    if (isOpaqueClipboardText(plain)) return;
    if (parseChatReferenceTokens(plain).some(id => sharedChatNote(id))) {
      const fallback = fallbackStateFromTokens(host, plain);
      if (!fallback) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (pasteInFlight) return;
      pasteInFlight = pasteState(fallback, host, canvas);
      let result;
      try { result = await pasteInFlight; }
      finally { pasteInFlight = null; }
      if (result?.ok) notify("info", "JN.Clipboard.Pasted", { count: result.count ?? 0 });
    }
  }

  function trackPointer(event) {
    lastPointer = { clientX: event.clientX, clientY: event.clientY };
  }

  function bind() {
    if (bound || !doc?.addEventListener) return;
    bound = true;
    pasteHandler = event => { void onPaste(event); };
    doc.addEventListener("copy", onCopy, true);
    doc.addEventListener("cut", onCopy, true);
    doc.addEventListener("paste", pasteHandler, true);
    doc.addEventListener("pointermove", trackPointer, true);
    doc.addEventListener("pointerdown", trackPointer, true);
    unsubscribe = service.subscribe((reason) => {
      if (reason === "clear" || reason === "downgrade") clearMarks();
    });
  }

  function dispose() {
    service.downgradeCutToCopy();
    if (bound) {
      doc?.removeEventListener?.("copy", onCopy, true);
      doc?.removeEventListener?.("cut", onCopy, true);
      if (pasteHandler) doc?.removeEventListener?.("paste", pasteHandler, true);
      doc?.removeEventListener?.("pointermove", trackPointer, true);
      doc?.removeEventListener?.("pointerdown", trackPointer, true);
    }
    pasteHandler = null;
    pasteInFlight = null;
    bound = false;
    unsubscribe?.();
    unsubscribe = null;
    clearMarks();
  }

  function onAppClose() {
    service.downgradeCutToCopy();
    clearMarks();
  }

  const api = {
    bind,
    dispose,
    onAppClose,
    prepareSelection,
    writeClipboardData,
    pasteState,
    fallbackStateFromTokens,
    onCopy,
    onPaste,
    clearMarks,
    markPending,
    get service() { return service; }
  };
  return api;
}
