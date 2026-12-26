/**
 * Author-derived pin and thread colours.
 *
 * Pins and threads store who created them, never the colour that was current when they were
 * created. Rendering resolves the Foundry user's live colour at paint time, falling back to the
 * source note's author and finally the neutral grey. Threads receive a slightly muted version of
 * the resolved colour; pins use it as-is.
 */
import {
  fromLch, gamutMap, hexToLab, labToHex, toLch
} from "./appearance/color.mjs";
import { normalizeHex } from "./appearance/schema.mjs";

export const NEUTRAL_AUTHOR_COLOR = "#8d8d97";
/** Chroma retained by a muted thread (78% of the author's colour chroma). */
export const THREAD_MUTE_CHROMA = 0.78;

/** Slightly muted thread version of one colour: same OKLCH lightness/hue, reduced chroma. */
export function mutedThreadColor(value) {
  const hex = normalizeHex(value) ?? NEUTRAL_AUTHOR_COLOR;
  const lch = toLch(hexToLab(hex));
  const target = gamutMap(fromLch(lch.L, lch.C * THREAD_MUTE_CHROMA, lch.h));
  return labToHex(target);
}

/** Recorded creator first, then the source note's author. Empty string means neither exists. */
export function resolveAuthorId({ creatorId = "", noteAuthorId = "" } = {}) {
  if (typeof creatorId === "string" && creatorId) return creatorId;
  if (typeof noteAuthorId === "string" && noteAuthorId) return noteAuthorId;
  return "";
}

/**
 * Resolve one author-derived colour. `colorFor(id)` must return the user's current Foundry
 * colour string (or null). Missing users/colours fall back to the neutral grey.
 */
export function resolveAuthorColor({
  creatorId = "", noteAuthorId = "", colorFor = null, muted = false
} = {}) {
  const authorId = resolveAuthorId({ creatorId, noteAuthorId });
  let raw = null;
  if (authorId && typeof colorFor === "function") {
    try { raw = normalizeHex(colorFor(authorId)); } catch { raw = null; }
  }
  const authorColor = raw ?? NEUTRAL_AUTHOR_COLOR;
  return {
    authorId: authorId || null,
    authorColor,
    color: muted ? mutedThreadColor(authorColor) : authorColor
  };
}

/** Convenience wrapper using Foundry's current user table. */
export function gameUserColor(userId) {
  try {
    return globalThis.game?.users?.get?.(userId)?.color ?? null;
  } catch {
    return null;
  }
}
