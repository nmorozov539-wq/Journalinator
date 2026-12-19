/** One owner-local canvas history per world/workspace. Text saves never create canvas steps. */
import {
  canvasLayout, canvasNote, cloneHistory, createCanvasHistory, historyRequestGroup,
  sameHistory, historyValue, patchHistory, restoreVisual, historyTouchesNotes, canvasAffectedNotes
} from "../../canvas-history.mjs";
import { preflightHistoryPlacement } from "../../board/history-placement.mjs";
import { inspectWorkspace } from "./workspace.mjs";
import { PrivateEditCoordinator, findPrivateCoordinator } from "../../private/private-session/coordinator.mjs";
import { t } from "../../i18n.mjs";

const histories = new Map();
function keyFor(page) { return `${game.world?.id ?? ""}:${game.user?.id}:${page.id}`; }
export function privateCanvasHistory(page) {
  const key = keyFor(page);
  if (!histories.has(key)) histories.set(key, createCanvasHistory({ changed: state => {
    globalThis.Hooks?.callAll?.("journalinatorCanvasHistoryChanged", { board: "private", workspaceId: page.id, ...state });
  } }));
  return histories.get(key);
}
export function privateCanvasSnapshot(workspace) {
  const notes = {};
  for (const entry of workspace.trash ?? []) {
    notes[entry.note.id] = { ...canvasNote(entry.note), deleted: {
      deletedAt: entry.deletedAt, undoId: entry.undoId ?? null, card: cloneHistory(entry.card ?? null)
    } };
  }
  for (const [id, note] of Object.entries(workspace.notes ?? {})) notes[id] = { ...canvasNote(note), deleted: null };
  return { notes, layout: canvasLayout(workspace.layout) };
}
function textChanged(before, after) {
  const pool = data => new Map([
    ...(data.trash ?? []).map(entry => [entry.note.id, entry.note]), ...Object.entries(data.notes ?? {})
  ]);
  const old = pool(before);
  return [...pool(after)].some(([id, note]) => old.has(id) && old.get(id).body !== note.body);
}
export function recordPrivateCanvas(page, before, after, { history = true, historyGroup = null } = {}) {
  if (!history || textChanged(before, after)) return;
  const previous = privateCanvasSnapshot(before), next = privateCanvasSnapshot(after);
  // Permanent deletion is irreversible. It must not be reintroduced by Undo/Redo.
  const removed = new Set(Object.keys(previous.notes).filter(id => !next.notes[id]));
  if (removed.size) {
    privateCanvasHistory(page).discardWhere(changes => historyTouchesNotes(changes, removed)); return;
  }
  for (const [id, note] of Object.entries(next.notes)) {
    if (!previous.notes[id]) previous.notes[id] = { ...cloneHistory(note), deleted: {
      deletedAt: Date.now(), undoId: globalThis.foundry?.utils?.randomID?.() ?? globalThis.crypto.randomUUID(),
      card: cloneHistory(after.layout.cards?.[id] ?? null)
    } };
  }
  privateCanvasHistory(page).record(previous, next, historyGroup ?? historyRequestGroup(after, before));
}
async function freshWorkspaceStatus(page, store) {
  const DocumentClass = globalThis.JournalEntryPage;
  const database = DocumentClass?.database;
  if (typeof database?.get !== "function") return store.inspectWorkspace(page);
  let pages;
  try {
    pages = await database.get(DocumentClass, {
      parent: page.parent ?? store.container?.() ?? null,
      query: { _id: page.id }
    }, globalThis.game?.user);
  } catch {
    return { ok: false, reason: "fresh-read-failed", workspace: null, rev: null };
  }
  const snapshot = Array.from(pages ?? [])
    .find(candidate => (candidate?.id ?? candidate?._id) === page.id);
  if (!snapshot) return { ok: false, reason: "missing", workspace: null, rev: null };
  return inspectWorkspace(snapshot);
}

export async function replayPrivateCanvas(store, page, direction) {
  if (!page || store.ownerId(page) !== game.user.id || store.state(page) !== "active") return false;
  return privateCanvasHistory(page).replay(direction, async (changes, forward) => {
    // A cached embedded page is not proof that an uncertain/interrupted write is durable. Read
    // the fresh stored snapshot for replay decisions and before consuming an already-desired step.
    const status = await freshWorkspaceStatus(page, store);
    if (!status.ok) {
      if (status.reason === "fresh-read-failed" || status.reason === "missing") {
        ui.notifications?.warn(t("JN.History.Failed"));
      }
      return false;
    }
    const current = privateCanvasSnapshot(status.workspace);
    let pending = false;
    for (const change of changes) {
      const expected = forward ? change.before : change.after;
      const desired = forward ? change.after : change.before;
      const value = historyValue(current, change.path);
      if (sameHistory(value, desired)) continue; // A prior interrupted replay already landed this key.
      if (!sameHistory(value, expected)) {
        ui.notifications?.warn(t("JN.History.Stale")); return false;
      }
      pending = true;
    }
    const next = patchHistory(current, changes, forward);
    const layoutChanges = changes.filter(change => change.path[0] === "layout")
      .map(change => ({ path: change.path.slice(1), before: change.before, after: change.after }));
    const placement = preflightHistoryPlacement({
      current: current.layout, next: next.layout, changes: layoutChanges
    });
    if (!placement.ok) { ui.notifications?.warn(t("JN.History.Stale")); return false; }
    // Already at the desired state from an interrupted replay: consume the step without another
    // write once fresh inspection confirms it, so retries cannot duplicate the mutation.
    if (!pending) return true;
    const ids = canvasAffectedNotes(changes, current);
    const acquired = [];
    try {
      for (const id of ids) {
        const existing = findPrivateCoordinator(page.id, id);
        if (existing?.state().byUs) {
          if (!current.notes[id]?.deleted && next.notes[id]?.deleted) {
            ui.notifications?.warn(t("JN.Lock.LockedAction")); return false;
          }
          continue;
        }
        const coordinator = new PrivateEditCoordinator({ worldId: game.world?.id ?? "", userId: game.user.id,
          workspacePageId: page.id, noteId: id });
        acquired.push(coordinator);
        if (!coordinator.acquire().ok) { ui.notifications?.warn(t("JN.Lock.LockedAction")); return false; }
      }
      const workspace = cloneHistory(status.workspace);
      const pool = new Map([...(workspace.trash ?? []).map(entry => [entry.note.id, entry.note]), ...Object.entries(workspace.notes)]);
      const notes = {}, trash = [];
      for (const [id, visual] of Object.entries(next.notes)) {
        const note = pool.get(id);
        if (!note) return false;
        const { deleted, ...settings } = visual;
        const restored = restoreVisual(note, settings);
        const target = { ...note };
        for (const key of ["layout", "skin", "attachment", "links", "appearance"]) {
          if (Object.hasOwn(restored, key)) target[key] = restored[key];
          else delete target[key];
        }
        if (deleted) trash.push({ note: target, card: deleted.card, deletedAt: deleted.deletedAt, undoId: deleted.undoId });
        else notes[id] = target;
      }
      workspace.notes = notes; workspace.trash = trash;
      workspace.layout = { ...restoreVisual(workspace.layout, next.layout),
        ...(Object.hasOwn(workspace.layout, "viewport") ? { viewport: workspace.layout.viewport } : {}) };
      const saved = await store.save(page, workspace, status.rev, {
        history: false, inspected: status, origin: "client"
      });
      if (!saved) { ui.notifications?.warn(t("JN.History.Failed")); return false; }
      return true;
    } catch (error) {
      console.error("Journalinator: private canvas history failed", error);
      ui.notifications?.warn(t("JN.History.Failed")); return false;
    } finally { for (const coordinator of acquired) { coordinator.release(); coordinator.dispose(); } }
  });
}
