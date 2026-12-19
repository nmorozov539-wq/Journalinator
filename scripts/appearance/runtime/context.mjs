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
import { normalizeHex } from "../schema.mjs";
import { currentUserId } from "./environment.mjs";

export function sharedLayoutPage() {
  const ids = getContainerIds();
  return ids ? resolveLayoutPage(null, { ids }) : null;
}

export function sharedNotePage(noteId) {
  const ids = getContainerIds();
  return ids ? globalThis.game?.journal?.get(ids.shared)?.pages?.get(noteId) ?? null : null;
}

export function privateWorkspaceSnapshot(workspaceId) {
  if (!workspaceId) return null;
  const page = privateStore.findById(workspaceId);
  if (!page) return null;
  const flags = privateStore.flags?.(page) ?? {};
  if (flags.ownerUserId !== currentUserId()) return null;
  if ((flags.state ?? "orphaned") !== "active") return null;
  const status = inspectWorkspace(page);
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

export function playerColorFor(userId) {
  if (!userId) return null;
  return normalizeHex(String(globalThis.game?.users?.get?.(userId)?.color ?? "")) ?? null;
}
