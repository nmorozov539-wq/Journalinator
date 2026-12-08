/**
 * Per-viewer saved pin colours.
 *
 * Saved colours are shortcuts, never references: placed pins store the hex value
 * itself, so editing or deleting a saved entry can never repaint a pin. The list is
 * a user document flag (the same client-side home as the viewer's pen and creation
 * choices), capped at fourteen entries and deliberately allowed to contain duplicate
 * colours. Every entry carries a stable id so duplicates remain independently
 * editable and deletable.
 */
import { normalizeHex } from "../appearance/schema.mjs";

const MODULE_ID = "fvtt-journalinator";
const FLAG_KEY = "savedPinColors";
export const MAX_SAVED_PIN_COLORS = 14;

const caches = new Map();

function userIdFor(user) {
  return String(user?.id ?? user?._id ?? globalThis.game?.user?.id ?? "local");
}

function readFlag(user) {
  try {
    const value = user?.getFlag?.(MODULE_ID, FLAG_KEY);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function normalizeEntry(entry, seen) {
  if (!entry || typeof entry !== "object") return null;
  const hex = normalizeHex(entry.hex);
  const id = typeof entry.id === "string" && entry.id ? entry.id.slice(0, 64) : "";
  if (!hex || !id || seen.has(id)) return null;
  return { id, hex };
}

/** Normalized copy of one viewer's saved colours. Never throws on corrupt flags. */
export function getSavedPinColors(user = globalThis.game?.user) {
  const userId = userIdFor(user);
  if (caches.has(userId)) return caches.get(userId).map(entry => ({ ...entry }));
  const seen = new Set();
  const entries = [];
  for (const raw of readFlag(user)) {
    const entry = normalizeEntry(raw, seen);
    if (!entry) continue;
    seen.add(entry.id);
    entries.push(entry);
    if (entries.length >= MAX_SAVED_PIN_COLORS) break;
  }
  caches.set(userId, entries);
  return entries.map(entry => ({ ...entry }));
}

function write(user, entries) {
  const userId = userIdFor(user);
  caches.set(userId, entries.map(entry => ({ ...entry })));
  try {
    void user?.setFlag?.(MODULE_ID, FLAG_KEY, entries)?.catch?.(() => {});
  } catch {
    // The session cache remains usable when the flag cannot be written.
  }
}

let sequence = 0;

function nextId(userId) {
  sequence += 1;
  const random = Math.random().toString(36).slice(2, 8);
  return `pc-${userId.replace(/[^a-z0-9]/gi, "").slice(0, 12)}-${Date.now().toString(36)}-${sequence}-${random}`;
}

/** Adds one shortcut unless the cap is reached. Duplicate colours are allowed. */
export function addSavedPinColor(hex, user = globalThis.game?.user) {
  const color = normalizeHex(hex);
  if (!color) return null;
  const entries = getSavedPinColors(user);
  if (entries.length >= MAX_SAVED_PIN_COLORS) return null;
  const entry = { id: nextId(userIdFor(user)), hex: color };
  entries.push(entry);
  write(user, entries);
  return { ...entry };
}

/** Updates a shortcut's colour. Placed pins are independent and never touched. */
export function updateSavedPinColor(id, hex, user = globalThis.game?.user) {
  const color = normalizeHex(hex);
  if (!id || !color) return false;
  const entries = getSavedPinColors(user);
  const entry = entries.find(candidate => candidate.id === id);
  if (!entry) return false;
  entry.hex = color;
  write(user, entries);
  return true;
}

/** Deletes one shortcut by id. Other entries with the same colour stay put. */
export function removeSavedPinColor(id, user = globalThis.game?.user) {
  const entries = getSavedPinColors(user);
  const next = entries.filter(entry => entry.id !== id);
  if (next.length === entries.length) return false;
  write(user, next);
  return true;
}

/** Test/helper seam: clear the module cache for one user or everyone. */
export function resetSavedPinColors(user = null) {
  if (user) caches.delete(userIdFor(user));
  else caches.clear();
}
