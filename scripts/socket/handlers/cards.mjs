import { cardPinOrigin, validAutoOrigin } from "../../sizing/geometry.mjs";
import { validCardPorts } from "../../card-ports.mjs";
import {validLayerEntries} from '../../card-layers.mjs';
import { isSafeTargetId } from "../../board/keys.mjs";
import { resolvePlacement } from "../../visual-boards.mjs";
import {
  MAX_NOTE_BATCH, MODULE_ID, applyGeometryPatch, clampCoordinate, cleanGeometry,
  geometryPatchChanges, layoutPage, unlockedOrReject
} from "../core.mjs";
import { sameGuardValue } from "../direct-board-guard.mjs";
import { commitGuardedMembership } from "../direct-membership.mjs";

/** Translates a card's stored auto-size origin by the same delta as a drag. */
export async function handleSetCardLayers(shared,message,senderUserId) {
  const reply=ok=>({type:ok?'cardLayersApplied':'cardLayersRejected',requestId:message.requestId,forUserId:senderUserId});
  const layout=layoutPage(shared);
  if(!layout||!validLayerEntries(message.entries))return reply(false);
  for(const entry of message.entries){
    const note=shared.pages.get(entry.noteId);
    if(!note||note.type!==`${MODULE_ID}.note`||note.system.deleted||!layout.system.cards?.[entry.noteId])return reply(false);
  }
  if(!unlockedOrReject(message.entries.map(e=>e.noteId),senderUserId))return reply(false);
  await layout.update(Object.fromEntries(message.entries.map(e=>[`system.cards.${e.noteId}.layer`,e.layer])));
  return reply(true);
}

function movedAutoSizeOrigin(card, nextX, nextY) {
  const origin = card?.autoSizeOrigin;
  if (!origin || !Number.isFinite(origin.x) || !Number.isFinite(origin.y)) return null;
  const currentX = Number.isFinite(card?.x) ? card.x : 0;
  const currentY = Number.isFinite(card?.y) ? card.y : 0;
  return { x: origin.x + (nextX - currentX), y: origin.y + (nextY - currentY) };
}

export async function handleMoveCard(shared, message, senderUserId) {
      const note = shared.pages.get(message.noteId);
      if (!note || note.type !== `${MODULE_ID}.note` || note.system.deleted) return false;
      if (!Number.isFinite(message.x) || !Number.isFinite(message.y)) return false;
      const x = clampCoordinate(message.x), y = clampCoordinate(message.y);
      const layout = layoutPage(shared);
      if (!layout) return false;
      if (!unlockedOrReject(message.noteId, senderUserId)) return false;
      const card = layout.system.cards?.[message.noteId] ?? {};
      const changes = {
        [`system.cards.${message.noteId}.x`]: x,
        [`system.cards.${message.noteId}.y`]: y
      };
      const origin = movedAutoSizeOrigin(card, x, y);
      if (origin && (!Number.isFinite(origin.x) || !Number.isFinite(origin.y))) return false;
      if (origin) {
        changes[`system.cards.${message.noteId}.autoSizeOrigin`] = {
          x: clampCoordinate(origin.x), y: clampCoordinate(origin.y)
        };
      }
      await layout.update(changes);
      return true;
}

export async function handleMoveCards(shared, message, senderUserId) {
      if (!Array.isArray(message.moves) || !message.moves.length
          || message.moves.length > MAX_NOTE_BATCH) return false;
      const layout = layoutPage(shared);
      if (!layout) return false;
      const seen = new Set();
      const moves = [];
      for (const move of message.moves) {
        if (!move || typeof move !== "object" || Array.isArray(move)) return false;
        if (typeof move.noteId !== "string" || seen.has(move.noteId)) return false;
        const note = shared.pages.get(move.noteId);
        if (!note || note.type !== `${MODULE_ID}.note` || note.system.deleted) return false;
        if (!Number.isFinite(move.x) || !Number.isFinite(move.y)) return false;
        const x = clampCoordinate(move.x), y = clampCoordinate(move.y);
        const card = layout.system.cards?.[move.noteId] ?? {};
        const origin = movedAutoSizeOrigin(card, x, y);
        if (origin && (!Number.isFinite(origin.x) || !Number.isFinite(origin.y))) return false;
        moves.push({
          noteId: move.noteId, x, y,
          origin: origin ? { x: clampCoordinate(origin.x), y: clampCoordinate(origin.y) } : null
        });
        seen.add(move.noteId);
      }
      if (!unlockedOrReject([...seen], senderUserId)) return false;
      const changes = {};
      for (const move of moves) {
        changes[`system.cards.${move.noteId}.x`] = move.x;
        changes[`system.cards.${move.noteId}.y`] = move.y;
        if (move.origin) changes[`system.cards.${move.noteId}.autoSizeOrigin`] = move.origin;
      }
      // One layout write for the whole group; no partial move is possible.
      await layout.update(changes);
      return true;
}

export async function handleSetCardPorts(shared, message, senderUserId) {
      const layout = layoutPage(shared);
      const note = shared.pages.get(message.noteId);
      if (!note || note.type !== `${MODULE_ID}.note` || note.system.deleted
          || !layout?.system.cards?.[message.noteId] || !validCardPorts(message.ports)) return;
      if (!unlockedOrReject(message.noteId, senderUserId)) return;
      await layout.update({ [`system.cards.${message.noteId}.ports`]: message.ports });
      return;
}

export async function handleSetCardSizing(shared, message, senderUserId) {
      const allowed = new Set(["type", "noteId", "sizing", "autoSizeOrigin", "x", "y"]);
      if (Object.keys(message).some(key => !allowed.has(key))) return;
      const note = shared.pages.get(message.noteId);
      if (!note || note.type !== `${MODULE_ID}.note` || note.system.deleted) return;
      const layout = layoutPage(shared);
      if (!layout?.system.cards?.[message.noteId]) return;
      const geometry = cleanGeometry({
        sizing: message.sizing,
        ...(message.autoSizeOrigin !== undefined
          ? { autoSizeOrigin: message.autoSizeOrigin } : {}),
        ...(message.x !== undefined ? { x: message.x } : {}),
        ...(message.y !== undefined ? { y: message.y } : {})
      });
      if (!geometry || !geometry.sizing) return;
      if (!unlockedOrReject(message.noteId, senderUserId)) return;
      // Sizing alone must never replay a stale pin over a peer's move.
      const card = layout.system.cards[message.noteId];
      if (!geometry.autoSizeOrigin && !validAutoOrigin(card.autoSizeOrigin)) {
        geometry.autoSizeOrigin = cardPinOrigin(card);
      }
      await applyGeometryPatch(layout, message.noteId, geometry);
      return;
}

function isPlainCard(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function ownEntry(map, key) {
  return isPlainCard(map) && typeof key === "string" && Object.hasOwn(map, key)
    ? map[key] : undefined;
}

function liveSharedNote(shared, noteId) {
  if (!isSafeTargetId(noteId)) return null;
  const note = shared?.pages?.get?.(noteId);
  return note && note.type === `${MODULE_ID}.note` && !note.system?.deleted ? note : null;
}

/**
 * Shared board-aware placement check for direct card moves/sizing. Unassigned cards stay
 * unassigned; assigned cards require canonical cork placement and record any crossing update.
 */
function directCardPlacement(system, noteId, card, effectiveCard, changes, requestedBoardId = null) {
  const boardIds = [];
  if (!card.boardId) return boardIds;
  const point = cardPinOrigin(effectiveCard);
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const destination = resolvePlacement(
    system?.subBoards, point, card.boardId,
    requestedBoardId === undefined ? null : requestedBoardId
  );
  if (!destination) return null;
  if (typeof card.boardId === "string") boardIds.push(card.boardId);
  boardIds.push(destination);
  if (destination !== card.boardId) {
    changes[`system.cards.${noteId}.boardId`] = destination;
  }
  return boardIds;
}

/**
 * Pure board-aware card move plan. Boardless/unassigned cards keep their previous x/y/origin-only
 * behavior and are never silently adopted. Assigned cards use canonical cork placement, including
 * crossing into another board and updating boardId, while translating any stored auto origin.
 */
function planDirectCardMove(system, noteId, xInput, yInput, requestedBoardId = null) {
  if (!isSafeTargetId(noteId) || !Number.isFinite(xInput) || !Number.isFinite(yInput)) {
    return null;
  }
  const card = ownEntry(system?.cards, noteId);
  if (!isPlainCard(card)) return null;
  const x = clampCoordinate(xInput), y = clampCoordinate(yInput);
  const rawOrigin = movedAutoSizeOrigin(card, x, y);
  if (rawOrigin && (!Number.isFinite(rawOrigin.x) || !Number.isFinite(rawOrigin.y))) {
    return null;
  }
  const origin = rawOrigin
    ? { x: clampCoordinate(rawOrigin.x), y: clampCoordinate(rawOrigin.y) } : null;
  const nextCard = { ...card, x, y, ...(origin ? { autoSizeOrigin: origin } : {}) };
  const changes = {
    [`system.cards.${noteId}.x`]: x,
    [`system.cards.${noteId}.y`]: y,
    ...(origin ? { [`system.cards.${noteId}.autoSizeOrigin`]: origin } : {})
  };
  const boardIds = directCardPlacement(
    system, noteId, card, nextCard, changes, requestedBoardId
  );
  if (!boardIds) return null;
  return {
    changes,
    members: [{ kind: "cards", id: noteId }],
    boardIds,
    noteIds: [noteId]
  };
}

/** Pure board-aware sizing plan; preserves the stored auto origin and validates final placement. */
function planDirectCardSizing(system, message) {
  const noteId = message?.noteId;
  if (!isSafeTargetId(noteId)) return null;
  const card = ownEntry(system?.cards, noteId);
  if (!isPlainCard(card)) return null;
  const geometry = cleanGeometry({
    sizing: message.sizing,
    ...(message.autoSizeOrigin !== undefined
      ? { autoSizeOrigin: message.autoSizeOrigin } : {}),
    ...(message.x !== undefined ? { x: message.x } : {}),
    ...(message.y !== undefined ? { y: message.y } : {})
  });
  if (!geometry || !geometry.sizing) return null;
  if (!geometry.autoSizeOrigin && !validAutoOrigin(card.autoSizeOrigin)) {
    geometry.autoSizeOrigin = cardPinOrigin(card);
  }
  const effective = { ...card, sizing: geometry.sizing };
  if (geometry.autoSizeOrigin) effective.autoSizeOrigin = geometry.autoSizeOrigin;
  if (geometry.x !== undefined) effective.x = geometry.x;
  if (geometry.y !== undefined) effective.y = geometry.y;
  const changes = geometryPatchChanges(noteId, geometry);
  const boardIds = directCardPlacement(system, noteId, card, effective, changes);
  if (!boardIds) return null;
  return {
    changes,
    members: [{ kind: "cards", id: noteId }],
    boardIds,
    noteIds: [noteId]
  };
}

/** Direct guarded single-card move: membership reservation, fresh base/plan revalidation, narrow commit. */
export async function handleDirectMoveCard(shared, message, senderUserId) {
  const layout = layoutPage(shared);
  const noteId = message?.noteId;
  if (!layout || !liveSharedNote(shared, noteId)) return false;
  const plan = planDirectCardMove(
    layout.system, noteId, message?.x, message?.y, message?.boardId ?? null
  );
  if (!plan) return false;
  if (!unlockedOrReject(plan.noteIds, senderUserId)) return false;
  const result = await commitGuardedMembership({
    shared, layout, actorId: senderUserId,
    members: plan.members, boardIds: plan.boardIds, lockNoteIds: plan.noteIds,
    validate: async ({ freshSystem }) => {
      const freshPlan = planDirectCardMove(
        freshSystem, noteId, message.x, message.y, message.boardId ?? null
      );
      if (!freshPlan || !sameGuardValue(freshPlan.changes, plan.changes)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.changes, plan: freshPlan };
    }
  });
  return result.ok;
}

/** Direct guarded batch move: all cards validate under one member set before one keyed write. */
export async function handleDirectMoveCards(shared, message, senderUserId) {
  if (!Array.isArray(message?.moves) || !message.moves.length
      || message.moves.length > MAX_NOTE_BATCH) return false;
  const layout = layoutPage(shared);
  if (!layout) return false;
  const seen = new Set();
  const changes = {};
  const members = [];
  const boardIds = [];
  const noteIds = [];
  for (const move of message.moves) {
    if (!isPlainCard(move) || !isSafeTargetId(move.noteId) || seen.has(move.noteId)) {
      return false;
    }
    if (!liveSharedNote(shared, move.noteId)) return false;
    const plan = planDirectCardMove(
      layout.system, move.noteId, move.x, move.y, move.boardId ?? null
    );
    if (!plan) return false;
    seen.add(move.noteId);
    Object.assign(changes, plan.changes);
    members.push(...plan.members);
    boardIds.push(...plan.boardIds);
    noteIds.push(...plan.noteIds);
  }
  if (!unlockedOrReject(noteIds, senderUserId)) return false;
  const result = await commitGuardedMembership({
    shared, layout, actorId: senderUserId,
    members, boardIds, lockNoteIds: noteIds,
    validate: async ({ freshSystem }) => {
      const freshChanges = {};
      for (const move of message.moves) {
        const freshPlan = planDirectCardMove(
          freshSystem, move.noteId, move.x, move.y, move.boardId ?? null
        );
        if (!freshPlan) return { ok: false, reason: "stale" };
        Object.assign(freshChanges, freshPlan.changes);
      }
      if (!sameGuardValue(freshChanges, changes)) return { ok: false, reason: "stale" };
      return { ok: true, changes: freshChanges, plan: { changes: freshChanges } };
    }
  });
  return result.ok;
}

/** Direct guarded sizing: affects placement/pin geometry, so it shares the member reservation. */
export async function handleDirectSetCardSizing(shared, message, senderUserId) {
  const allowed = new Set(["type", "noteId", "sizing", "autoSizeOrigin", "x", "y"]);
  if (!isPlainCard(message) || Object.keys(message).some(key => !allowed.has(key))) return false;
  const noteId = message.noteId;
  if (!liveSharedNote(shared, noteId)) return false;
  const layout = layoutPage(shared);
  if (!layout) return false;
  const plan = planDirectCardSizing(layout.system, message);
  if (!plan) return false;
  if (!unlockedOrReject(plan.noteIds, senderUserId)) return false;
  const result = await commitGuardedMembership({
    shared, layout, actorId: senderUserId,
    members: plan.members, boardIds: plan.boardIds, lockNoteIds: plan.noteIds,
    validate: async ({ freshSystem }) => {
      const freshPlan = planDirectCardSizing(freshSystem, message);
      if (!freshPlan || !sameGuardValue(freshPlan.changes, plan.changes)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.changes, plan: freshPlan };
    }
  });
  return result.ok;
}

export async function handleResizeCard(shared, message, senderUserId) {
      // Replaced by setCardSizing. The legacy width/height fields are never written again.
      return;
}
