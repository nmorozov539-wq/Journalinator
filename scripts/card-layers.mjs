import { isSafeTargetId } from './board/keys.mjs';
export const MIN_CARD_LAYER=-5, MAX_CARD_LAYER=5;
export const validCardLayer=value=>Number.isInteger(value)&&value>=MIN_CARD_LAYER&&value<=MAX_CARD_LAYER;
export const cardLayer=card=>validCardLayer(card?.layer)?card.layer:0;
export const layerLabel=value=>value>0?`+${value}`:String(value);
export function validLayerEntries(entries) {
  return Array.isArray(entries)&&entries.length>0&&entries.length<=50
    &&new Set(entries.map(entry=>entry?.noteId)).size===entries.length
    &&entries.every(entry=>entry&&isSafeTargetId(entry.noteId)&&validCardLayer(entry.layer));
}
