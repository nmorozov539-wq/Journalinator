import { cardPinOrigin, validAutoOrigin } from "../../sizing/geometry.mjs";
import { validCardPorts } from "../../card-ports.mjs";
import {validLayerEntries} from '../../card-layers.mjs';
import {
  MAX_NOTE_BATCH, MODULE_ID, applyGeometryPatch, clampCoordinate, cleanGeometry,
  layoutPage, unlockedOrReject
} from "../core.mjs";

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

export async function handleResizeCard(shared, message, senderUserId) {
      // Replaced by setCardSizing. The legacy width/height fields are never written again.
      return;
}
