/** Authoritative shared-canvas history, per requester and active-GM epoch. */
import {
  canvasLayout, canvasNote, cloneHistory, createCanvasHistory, historyDelta,
  matchesHistory, patchHistory, restoreVisual, historyTouchesNotes, canvasAffectedNotes
} from "../canvas-history.mjs";
import { getContainerIds } from "../store/containers.mjs";
import { authorityEpoch, leaseFor, isLeaseValid } from "../edit-session.mjs";
import { sharedWorldWritable } from "./core.mjs";
import { t } from "../i18n.mjs";

const TYPES = new Set([
  "createNote", "pasteNote", "publishPrivateNote", "publishPrivateNotes", "deleteNote", "deleteNotes", "restoreNote", "setNoteAttachment",
  "visualBoard", "moveCard", "moveCards", "setCardPorts", "setCardSizing",
  "addLabel", "updateLabel", "removeLabel", "boardPinAction", "deletePins",
  "addCardAnchor", "moveCardAnchor", "removeCardAnchor", "setMainPinEnabled",
  "routeNoteOnLink", "detachRouteNote", "clearThreadPins", "createLink", "updateLink", "deleteLink",
  "saveNoteAppearance", "applyAppearance",
  "clipboardPasteShared", "clipboardMoveShared", "clipboardRemoveShared"
]);
const histories = new Map();
let epoch = null;
function historyFor(userId, acknowledge) {
  const key = `${game.world?.id ?? ""}:${game.users.activeGM?.id}:${authorityEpoch()}`;
  if (epoch !== key) { histories.clear(); epoch = key; }
  if (!histories.has(userId)) histories.set(userId, createCanvasHistory({
    changed: state => acknowledge(userId, { kind: "canvasHistory", ...state })
  }));
  return histories.get(userId);
}
function sharedEntry() {
  const ids = getContainerIds();
  return ids?.shared ? game.journal.get(ids.shared) : null;
}
export function sharedCanvasSnapshot(shared = sharedEntry(), projection = null) {
  const result = { notes: {}, layout: {} };
  const wantsNote = id => !projection?.notes || projection.notes.has(id);
  const wantsLayout = projection?.layout !== false;
  for (const page of shared?.pages?.values?.() ?? []) {
    const noteWanted = page.type === "fvtt-journalinator.note" && wantsNote(page.id);
    const layoutWanted = wantsLayout && page.id === getContainerIds()?.layoutPage;
    if (!noteWanted && !layoutWanted) continue;
    const system = page.system?.toObject?.() ?? page.system;
    if (noteWanted) result.notes[page.id] = canvasNote(system);
    if (layoutWanted) result.layout = canvasLayout(system);
  }
  return result;
}

/**
 * Explicit capture scope for a command. Single-object layout-only writes (the common card
 * move/resize/port and label/anchor commands) never read every note model. Commands that can
 * touch note links, many owners or created/deleted documents explicitly fall back to the safe
 * full snapshot.
 */
function historyCapturePlan(message) {
  const noteIds = new Set();
  const add = value => { if (typeof value === "string" && value) noteIds.add(value); };
  const note = () => ({ notes: noteIds, layout: false });
  switch (message?.type) {
    case "moveCard":
    case "moveCards":
    case "setCardPorts":
    case "setCardSizing":
    case "addLabel":
    case "updateLabel":
    case "removeLabel":
    case "addCardAnchor":
    case "moveCardAnchor":
    case "removeCardAnchor":
    case "visualBoard":
      return { notes: noteIds, layout: true };
    case "saveNoteAppearance":
      add(message.noteId);
      return note();
    case "applyAppearance":
      if (message.target?.kind === "note" && typeof message.target.noteId === "string") {
        add(message.target.noteId);
        return note();
      }
      return null;
    case "updateLink":
    case "deleteLink":
      add(message.noteId);
      return { notes: noteIds, layout: true };
    case "createLink":
      add(message.sourceId);
      add(message.targetId);
      return { notes: noteIds, layout: true };
    case "routeNoteOnLink":
    case "detachRouteNote":
    case "clearThreadPins":
      add(message.noteId);
      add(message.sourceId);
      return { notes: noteIds, layout: true };
    case "setMainPinEnabled":
      add(message.noteId);
      return { notes: noteIds, layout: true };
    default:
      return null;
  }
}
/** Produce exact Foundry updates, including explicit key removals instead of deep-merge ghosts. */
export function documentHistoryPatch(before, after) {
  return Object.fromEntries(historyDelta(before, after).map(change => {
    const path = [...change.path];
    if (change.after === undefined) path[path.length - 1] = `-=${path.at(-1)}`;
    return [`system.${path.join(".")}`, change.after === undefined ? null : change.after];
  }));
}
async function replayShared(history, message, userId, notify) {
  const shared = sharedEntry();
  if (!shared || !sharedWorldWritable(shared) || !game.users.get(userId)) return false;
  return history.replay(message.direction, async (changes, forward) => {
    const current = sharedCanvasSnapshot(shared);
    if (!matchesHistory(current, changes, forward)) {
      notify(userId, t("JN.History.Stale")); return false;
    }
    const next = patchHistory(current, changes, forward);
    for (const id of canvasAffectedNotes(changes, current)) {
      const page = shared.pages.get(id);
      if (!page || page.type !== "fvtt-journalinator.note") { notify(userId, t("JN.History.Stale")); return false; }
      const lease = leaseFor(id);
      const removing = !next.notes[id] || (!current.notes[id]?.deleted && next.notes[id]?.deleted);
      if (lease && isLeaseValid(lease) && (lease.userId !== userId || lease.clientSessionId !== message.clientSessionId || removing)) {
        notify(userId, t("JN.Socket.LockedByOther")); return false;
      }
    }
    const writes = [];
    for (const [id, visual] of Object.entries(next.notes)) {
      const page = shared.pages.get(id);
      if (!page) return false;
      const raw = cloneHistory(page.system.toObject?.() ?? page.system);
      const restored = restoreVisual(raw, visual);
      const target = { ...raw };
      for (const key of ["layout", "skin", "attachment", "links", "appearance", "deleted"]) {
        if (Object.hasOwn(restored, key)) target[key] = restored[key];
        else delete target[key];
      }
      const patch = documentHistoryPatch(raw, target);
      if (Object.keys(patch).length) writes.push({ page, raw, target, patch });
    }
    const layout = shared.pages.get(getContainerIds().layoutPage);
    if (!layout) return false;
    const raw = cloneHistory(layout.system.toObject?.() ?? layout.system);
    const target = { ...restoreVisual(raw, next.layout), schemaVersion: raw.schemaVersion,
      ...(Object.hasOwn(raw, "viewport") ? { viewport: raw.viewport } : {}) };
    const patch = documentHistoryPatch(raw, target);
    if (Object.keys(patch).length) writes.push({ page: layout, raw, target, patch });
    const applied = [];
    try {
      for (const write of writes) { applied.push(write); await write.page.update(write.patch); }
      return true;
    } catch (error) {
      for (const write of applied.reverse()) {
        try {
          const now = cloneHistory(write.page.system.toObject?.() ?? write.page.system);
          const inverse = historyDelta(write.raw, write.target).filter(change => matchesHistory(now, [change], false));
          const rollback = documentHistoryPatch(now, patchHistory(now, inverse, false));
          if (Object.keys(rollback).length) await write.page.update(rollback);
        } catch (rollbackError) { console.error("Journalinator: canvas history rollback failed", rollbackError); }
      }
      console.error("Journalinator: canvas history write failed", error);
      notify(userId, t("JN.History.Failed")); return false;
    }
  });
}

/** Runs inside the existing GM write queue, so capture, mutation and record are one turn. */
export async function withSharedCanvasHistory(message, userId, action, { acknowledge, notify }) {
  const history = historyFor(userId, acknowledge);
  if (message.type === "canvasHistory") {
    if (!["undo", "redo", "status"].includes(message.direction)) return false;
    const result = message.direction === "status" ? true : await replayShared(history, message, userId, notify);
    acknowledge(userId, { kind: "canvasHistory", ...history.state() });
    return result;
  }
  const track = TYPES.has(message.type) && !(message.type === "applyAppearance" && message.target?.board === "private");
  if (!track) {
    if (message.type !== "emptyTrash") return action(message);
    const before = sharedCanvasSnapshot();
    const result = await action(message);
    const after = sharedCanvasSnapshot();
    const removed = new Set(Object.keys(before.notes).filter(id => !after.notes[id]));
    if (removed.size) for (const stack of histories.values()) stack.discardWhere(changes => historyTouchesNotes(changes, removed));
    return result;
  }
  const { canvasHistoryGroup: group, ...command } = message;
  const plan = historyCapturePlan(command);
  const before = plan ? null : sharedCanvasSnapshot();
  const beforeScoped = plan ? sharedCanvasSnapshot(undefined, plan) : before;
  const result = await action(command);
  const after = plan ? null : sharedCanvasSnapshot();
  if (result === false || /Rejected$|Denied$/.test(result?.type ?? "")) return result;
  const afterScoped = plan ? sharedCanvasSnapshot(undefined, plan) : after;
  // Creation is reversed by trashing the note, retaining its current text and stable id for Redo.
  if (!plan) for (const [id, note] of Object.entries(after.notes)) {
    if (!Object.hasOwn(before.notes, id)) before.notes[id] = {
      ...cloneHistory(note), deleted: { at: Date.now(), by: userId, lastCard: cloneHistory(sharedEntry()?.pages.get(getContainerIds()?.layoutPage)?.system.cards?.[id] ?? {}), undoId: null }
    };
  }
  history.record(plan ? beforeScoped : before, plan ? afterScoped : after,
    typeof group === "string" && group.length <= 100 ? group : null);
  return result;
}
