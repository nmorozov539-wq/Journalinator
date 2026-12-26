/**
 * Foundry document readers that supply appearance-resolution context.
 *
 * These helpers only look up already-stored shared/private documents and identities for the
 * pure resolver: shared and private layout pages, private workspace snapshots, pin
 * creator/author ids and player colors. They never mutate documents.
 */

import { getContainerIds } from "../../store/containers.mjs";
import { resolveLayoutPage } from "../../store/desk-binding.mjs";
import { privateStore, inspectWorkspace } from "../../store/private-store.mjs";
import { readLinks } from "../../board/link-store.mjs";
import { deepFreeze, normalizeHex } from "../schema.mjs";
import { currentUserId } from "./environment.mjs";

export function sharedLayoutPage() {
  const ids = getContainerIds();
  return ids ? resolveLayoutPage(null, { ids }) : null;
}

export function sharedNotePage(noteId) {
  const ids = getContainerIds();
  return ids ? globalThis.game?.journal?.get(ids.shared)?.pages?.get(noteId) ?? null : null;
}

const workspaceSnapshots = new WeakMap();

function workspaceCacheFor(store) {
  let cache = workspaceSnapshots.get(store);
  if (!cache) {
    cache = new WeakMap();
    workspaceSnapshots.set(store, cache);
  }
  return cache;
}

function privateFlagsFor(page, store) {
  if (typeof store?.flags === "function") return store.flags(page) ?? {};
  return page?.flags?.["fvtt-journalinator"]?.private ?? {};
}

/**
 * Normalizes one private workspace page at most once for an unchanged immutable
 * stored JSON string. Ownership/authorization belongs to the caller and must be
 * rechecked before every use. Object-backed workspace values are never cached or
 * aliased, and cached normalized workspaces are deeply frozen so callers cannot
 * mutate shared state or a pending write.
 */
export function inspectPrivateWorkspace(page, store = privateStore) {
  if (!page) {
    return { ok: false, reason: "invalid-workspace", format: null, rev: 0, workspace: null };
  }
  const flags = privateFlagsFor(page, store);
  const raw = flags.workspace ?? page?.system?.workspace;
  const rev = Number.isFinite(flags.rev) ? flags.rev : 0;
  const cacheOwner = store ?? privateStore;
  if (typeof raw === "string") {
    const cache = workspaceSnapshots.get(cacheOwner);
    const cached = cache?.get(page);
    if (cached && cached.raw === raw && cached.rev === rev) return cached.status;
  }
  const status = typeof store?.inspectWorkspace === "function"
    ? store.inspectWorkspace(page)
    : inspectWorkspace(page);
  if (typeof raw === "string" && status?.ok && status.workspace
      && typeof status.workspace === "object") {
    const immutableStatus = Object.freeze({
      ...status,
      workspace: deepFreeze(status.workspace)
    });
    workspaceCacheFor(cacheOwner).set(page, { raw, rev, status: immutableStatus });
    return immutableStatus;
  }
  return status;
}

export function privateWorkspaceSnapshot(workspaceId) {
  if (!workspaceId) return null;
  const page = privateStore.findById(workspaceId);
  if (!page) return null;
  const flags = privateStore.flags?.(page) ?? {};
  if (flags.ownerUserId !== currentUserId()) return null;
  if ((flags.state ?? "orphaned") !== "active") return null;
  const status = inspectPrivateWorkspace(page, privateStore);
  return status?.ok ? status.workspace : null;
}

/**
 * Explicit creator/author ids for a pin target. The pure resolver chooses the
 * first id in precedence; the runtime only supplies the stored identities.
 */
export function targetPinPlayers(target) {
  if (!target || (target.kind !== "anchor-pin" && target.kind !== "board-pin")) return {};
  if (target.board === "private") {
    const workspace = privateWorkspaceSnapshot(target.workspaceId);
    if (!workspace) return {};
    if (target.kind === "anchor-pin") {
      const anchor = workspace.layout?.cards?.[target.noteId]?.anchors?.[target.anchorId];
      return {
        creatorPlayerId: anchor?.createdBy || null,
        noteAuthorId: workspace.notes?.[target.noteId]?.authorId ?? null
      };
    }
    const pin = workspace.layout?.pins?.[target.pinId];
    return {
      creatorPlayerId: pin?.createdBy || null,
      noteAuthorId: pin?.noteId ? workspace.notes?.[pin.noteId]?.authorId ?? null : null
    };
  }
  const layout = sharedLayoutPage();
  if (target.kind === "anchor-pin") {
    const anchor = layout?.system?.cards?.[target.noteId]?.anchors?.[target.anchorId];
    return {
      creatorPlayerId: anchor?.createdBy || null,
      noteAuthorId: sharedNotePage(target.noteId)?.system?.authorId ?? null
    };
  }
  const pin = layout?.system?.pins?.[target.pinId];
  return {
    creatorPlayerId: pin?.createdBy || null,
    noteAuthorId: pin?.noteId ? sharedNotePage(pin.noteId)?.system?.authorId ?? null : null
  };
}

/** Note id owning one pin reference, or "" for a loose unowned board pin. */
function pinRefOwnerNote(layout, ref) {
  if (typeof ref !== "string") return "";
  if (ref.startsWith("n:")) {
    const split = ref.indexOf(":", 2);
    return split > 2 ? ref.slice(2, split) : "";
  }
  if (ref.startsWith("p:")) return layout?.pins?.[ref.slice(2)]?.noteId ?? "";
  return "";
}

function sharedLayoutSystem() {
  return sharedLayoutPage()?.system ?? null;
}

function sharedNoteSystem(noteId) {
  return sharedNotePage(noteId)?.system ?? null;
}

/**
 * Creator and source-note author ids for one thread target. The pure resolver uses these to
 * look up the author's current Foundry colour; legacy stored colours are never consulted.
 */
export function targetLinkAuthors(target) {
  if (!target || (target.kind !== "note-link" && target.kind !== "pin-link")) return {};
  const isPrivate = target.board === "private";
  const workspace = isPrivate ? privateWorkspaceSnapshot(target.workspaceId) : null;
  if (isPrivate && !workspace) return {};
  if (target.kind === "note-link") {
    const noteSystem = isPrivate
      ? workspace.notes?.[target.noteId] ?? null
      : sharedNoteSystem(target.noteId);
    const link = readLinks(noteSystem ?? {}).find(entry => entry?.id === target.linkId) ?? null;
    return {
      creatorPlayerId: typeof link?.createdBy === "string" && link.createdBy
        ? link.createdBy : null,
      noteAuthorId: typeof noteSystem?.authorId === "string" && noteSystem.authorId
        ? noteSystem.authorId : null
    };
  }
  const layoutSystem = isPrivate
    ? workspace.layout ?? {}
    : sharedLayoutSystem() ?? {};
  const link = layoutSystem.pinLinks?.[target.linkId] ?? null;
  const sourceNoteId = pinRefOwnerNote(layoutSystem, link?.source);
  const noteSystem = sourceNoteId
    ? (isPrivate ? workspace.notes?.[sourceNoteId] ?? null : sharedNoteSystem(sourceNoteId))
    : null;
  return {
    creatorPlayerId: typeof link?.createdBy === "string" && link.createdBy
      ? link.createdBy : null,
    noteAuthorId: typeof noteSystem?.authorId === "string" && noteSystem.authorId
      ? noteSystem.authorId : null
  };
}

export function playerColorFor(userId) {
  if (!userId) return null;
  return normalizeHex(String(globalThis.game?.users?.get?.(userId)?.color ?? "")) ?? null;
}
