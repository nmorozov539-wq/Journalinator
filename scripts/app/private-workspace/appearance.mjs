/**
 * Private appearance writes and the local lease-coordinator reuse seam.
 *
 * `withLease` borrows the open private editor's coordinator for the same note (or creates a
 * short-lived one) and runs one private transport action. No GM socket or shared lock is used.
 */
import { privateStore } from "../../store/private-store.mjs";
import { resolveSkin } from "../../skins/registry.mjs";
import { t } from "../../i18n.mjs";
import {
  PrivateEditCoordinator, createPrivateTransport, findPrivateCoordinator,
  registerPrivateCoordinator
} from "../../private/private-session.mjs";
import { pageOf } from "./persistence.mjs";

/** The open editor's coordinator, only when it is editing exactly this private note. */
export function editorCoordinator(ws, pageId, noteId) {
  const editor = ws.editor;
  if (!editor?.isEditing) return null;
  const coordinator = editor.coordinator;
  if (!coordinator) return null;
  if (coordinator.workspacePageId !== pageId || coordinator.noteId !== noteId) return null;
  return coordinator;
}

/** Short local lease around one private write (no GM, no shared preview). */
export async function withLease(ws, noteId, action, { checkpoint = true } = {}) {
  const page = pageOf(ws);
  if (!page || !ws.workspace?.notes?.[noteId]) return null;
  // Only borrow the coordinator that the currently open editor owns for this same note.
  const editorCoord = editorCoordinator(ws, page.id, noteId);
  const stale = findPrivateCoordinator(page.id, noteId);
  if (stale && stale !== editorCoord) {
    try { stale.release?.(); } catch { /* already released */ }
    try { stale.dispose?.(); } catch { /* listener cleanup is best effort */ }
  }
  const ownsCoordinator = !editorCoord;
  const coordinator = editorCoord ?? new PrivateEditCoordinator({
    worldId: game.world?.id ?? "",
    userId: game.user?.id ?? "",
    workspacePageId: page.id,
    noteId
  });
  const transport = createPrivateTransport({
    privateStore,
    pageProvider: () => pageOf(ws),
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
    try { ws.editor?.transport?.refreshWorkspaceRevision?.(); } catch { /* best effort */ }
  }
}

/** Layout/skin only; body, revision and links stay untouched. */
export async function applyAppearance(ws, ids, patch = {}) {
  const targets = (Array.isArray(ids) ? ids : []).filter(id => ws.workspace?.notes?.[id]);
  if (!targets.length || !patch || typeof patch !== "object") return false;
  let applied = false;
  for (const noteId of targets) {
    const note = ws.workspace.notes[noteId];
    const layout = patch.layout === "profile" || patch.layout === "plain"
      ? patch.layout
      : (note.layout === "profile" ? "profile" : "plain");
    const clean = {};
    for (const key of ["paper", "font", "torn", "backgroundImage"]) {
      if (Object.hasOwn(patch, key)) clean[key] = patch[key];
    }
    const skin = resolveSkin({ ...resolveSkin(note.skin), ...clean });
    const reply = await withLease(ws, noteId, transport => transport.appearance({
      noteId, layout, skin
    }), { checkpoint: false });
    if (reply?.type === "noteAppearanceAck") applied = true;
  }
  if (applied) {
    try { ws.reloadWorkspace(); } catch { /* app handles incompatible reload */ }
    ws.onSelectionChange(ws.getSelectedNoteIds());
  }
  return applied;
}

/**
 * Runs a canonical note-stamp write inside the private note's local lease so
 * the appearance adapter sees the same coordinator/workspace revision as the
 * existing private appearance path.
 */
export async function applyStampAppearance(ws, noteId, fields, context = {}) {
  if (!ws.onStampAppearance || !noteId || !ws.workspace?.notes?.[noteId]) return false;
  const result = await withLease(ws, noteId, (transport, grant) => ws.onStampAppearance(
    noteId,
    fields,
    { ...context, lease: grant.lease, workspaceRevision: grant.workspaceRev }
  ), { checkpoint: false });
  if (result === true || result?.ok === true) {
    try { ws.reloadWorkspace(); } catch { /* app handles incompatible reload */ }
    ws.onChange?.();
    return true;
  }
  return false;
}

export async function applyNoteAppearanceMany(ws, ids, patch, context = {}) {
  let ok = true;
  for (const noteId of Array.isArray(ids) ? ids : []) {
    const result = await ws.applyNoteAppearance(noteId, patch, context);
    ok = (result === true || result?.ok === true) && ok;
  }
  return ok;
}

/** Canonical note appearance through the private local lease/workspace revision. */
export async function applyNoteAppearance(ws, noteId, patch, context = {}) {
  if (!ws.onNoteAppearance || !noteId || !ws.workspace?.notes?.[noteId]) return false;
  const result = await withLease(ws, noteId, (transport, grant) => ws.onNoteAppearance(
    noteId,
    patch,
    { ...context, lease: grant.lease, workspaceRevision: grant.workspaceRev }
  ), { checkpoint: false });
  if (result === true || result?.ok === true) {
    try { ws.reloadWorkspace(); } catch { /* app handles incompatible reload */ }
    ws.onChange?.();
    return true;
  }
  return false;
}

export async function chooseBackground(ws, ids) {
  const target = (Array.isArray(ids) ? ids : [])[0];
  const note = ws.workspace?.notes?.[target];
  if (!note) return false;
  const current = resolveSkin(note.skin).backgroundImage ?? "";
  const { promptImageSource } = await import("../image-dialog.mjs");
  const src = await promptImageSource(
    t("JN.Skin.BackgroundImage"),
    current,
    t("JN.Skin.BackgroundHint")
  );
  if (src === null || src === undefined) return false;
  return ws.applyAppearance([target], { backgroundImage: src.trim() || null });
}
