/**
 * Selection-bar model helpers.
 *
 * Pure value comparison, definition lookup/caching, resolved appearance
 * derivation and the selection signature cache. No DOM, no popover state and
 * no writes live here.
 */

import { normalizeHex } from "../../appearance/schema.mjs";

export const MIXED = Symbol("mixed");
export const NO_SHADOW = "journalinator:shadow-none";
export const TORN_EDGE = "journalinator:edge-torn";
export const RECTANGLE_EDGE = "journalinator:edge-rectangle";
export const PAPER_SHADOW = "journalinator:shadow-paper";

export const literal = value => ({ type: "literal", value });

function sameValue(a, b) {
  if (Array.isArray(a) || Array.isArray(b) || (a && typeof a === "object") || (b && typeof b === "object")) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return a === b;
}

function commonValue(values, getter) {
  if (!values.length) return MIXED;
  const first = getter(values[0]);
  return values.every(value => sameValue(getter(value), first)) ? first : MIXED;
}

export function commonNoteValue(values, getter) {
  if (!values.length || values.some(value => !value)) return MIXED;
  return commonValue(values, getter);
}

export function colorHex(value) {
  if (typeof value === "string") return normalizeHex(value) ?? value;
  if (value?.type === "literal") return normalizeHex(value.value) ?? value.value ?? null;
  return typeof value?.fallback === "string" ? normalizeHex(value.fallback) ?? value.fallback : null;
}

export function definitionColor(definition) {
  return colorHex(definition?.defaults?.color);
}

export function definitionRevision(facade) {
  try {
    return facade?.registry?.revision ?? facade?.definitions?.revision ?? facade?.revision ?? 0;
  } catch {
    return 0;
  }
}

export function noteContextFor(notes) {
  return {
    notes: notes.map(note => ({
      noteId: note._id,
      legacySelectedLayout: note.system?.layout === "profile" ? "profile" : "plain"
    }))
  };
}

export function resolveNoteAppearances(ids, resolveNoteAppearance) {
  return ids.map(noteId => {
    try {
      const value = resolveNoteAppearance(noteId);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  });
}

/**
 * Definition source adapter with a per-kind cache. `getSource` is read on every
 * miss so a facade attached after construction is picked up after `reset()`.
 */
export function createDefinitionCache(getSource) {
  let cache = new Map();
  return {
    for(kind) {
      if (cache && cache.has(kind)) return cache.get(kind);
      const source = getSource();
      let value = [];
      let ok = true;
      try {
        if (typeof source?.list === "function") value = source.list({ kind }) ?? [];
        else if (typeof source === "function") value = source(kind) ?? [];
        else if (Array.isArray(source)) value = source.filter(definition => !kind || definition.kind === kind);
      } catch {
        ok = false;
        value = [];
      }
      if (cache && ok) cache.set(kind, value);
      return value;
    },
    reset() {
      cache = new Map();
    }
  };
}

export function createDefinitionLists(definitionsFor) {
  return {
    materialDefinitions: () => definitionsFor("note-material")
      .filter(definition => definition && typeof definition.id === "string"
        && !/^journalinator:font-/.test(definition.id)),
    textureDefinitions: () => definitionsFor("texture")
      .filter(definition => definition && typeof definition.id === "string"),
    shadowDefinitions: () => definitionsFor("note-effect")
      .filter(definition => definition?.defaults?.type === "shadow")
      .filter(definition => definition.id !== NO_SHADOW),
    swatchDefinitions: () => definitionsFor("swatch")
      .filter(definition => definition && typeof definition.id === "string")
  };
}

/**
 * Selection signature derivation. Appearance values are cached per note until
 * the definition revision, the note's own revision/skin/template or the
 * resolved appearance key changes, so pan/zoom updates do no resolve work.
 */
export function createSelectionSignature({ resolveNoteAppearance, getStoredAppearanceCheck }) {
  let appearanceCache = new Map();
  let appearanceCacheRevision = null;

  return {
    compute({ notes, lockedIds, readOnly, editingNoteId, definitionRev }) {
      const ids = notes.map(note => note._id);
      if (appearanceCacheRevision !== definitionRev) {
        appearanceCache.clear();
        appearanceCacheRevision = definitionRev;
      }
      const appearanceSignature = notes.map(note => {
        const appearance = note.system?.appearance;
        const noteKey = [
          note._id, note.system?.revision ?? 0, note.system?.layout ?? "",
          JSON.stringify(note.system?.skin ?? null),
          JSON.stringify(note.system?.template ?? null),
          String(note.system?.body ?? "").length,
          appearance?.revision ?? 0,
          appearance?.lastWrite?.requestId ?? "",
          appearance?.lastWrite?.actorId ?? ""
        ].join("|");
        const cached = appearanceCache.get(note._id);
        if (cached && cached.noteKey === noteKey && cached.revision === definitionRev) {
          return cached.key;
        }
        if (typeof resolveNoteAppearance !== "function") return "";
        try {
          const value = resolveNoteAppearance(note._id);
          const key = value?.key ?? JSON.stringify(value ?? null);
          appearanceCache.set(note._id, { noteKey, revision: definitionRev, key });
          return key;
        } catch {
          return "unavailable";
        }
      }).join(";");
      const storedAppearanceCheck = getStoredAppearanceCheck?.();
      const signature = [
        ids.join(","),
        lockedIds.join(","),
        readOnly ? "1" : "0",
        editingNoteId ?? "",
        notes.map(note => `${note.system?.layout ?? "plain"}|${JSON.stringify(note.system?.skin ?? null)}`).join(";"),
        appearanceSignature,
        definitionRev,
        notes.length === 1 && typeof storedAppearanceCheck === "function"
          ? (() => { try { return storedAppearanceCheck(notes[0]._id) ? "1" : "0"; } catch { return "e"; } })()
          : ""
      ].join("::");
      return { ids, signature };
    },
    invalidate() {
      appearanceCache = new Map();
      appearanceCacheRevision = null;
    }
  };
}
