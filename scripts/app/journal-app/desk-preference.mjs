/**
 * Local viewer desk preference.
 *
 * One browser-local record per world + user owns the chosen desk surface and the
 * per-surface vignette. It is never written to Foundry settings, appearance
 * envelopes, journals or sockets, so every viewer is independent of peers and
 * Main/Private share the same desk. Reads are non-destructive: malformed or
 * out-of-range records fall back to defaults without rewriting storage.
 */
import { DESK_SURFACES } from "../../appearance/desk-surfaces.mjs";

const STORAGE_PREFIX = "journalinator:desk:v1:";
const STORAGE_VERSION = 1;
export const DESK_SURFACE_ORDER = Object.freeze(DESK_SURFACES.map(surface => surface.id));
export const DESK_VIGNETTE_DEFAULTS = Object.freeze(Object.fromEntries(
  DESK_SURFACES.map(surface => [surface.id, surface.defaultVignette])
));
export const DESK_DEFAULT_SURFACE = DESK_SURFACE_ORDER.includes("night")
  ? "night" : DESK_SURFACE_ORDER[0];
const FALLBACK = new Map();
const listeners = new Set();

function clampVignette(value, fallback) {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(100, Math.max(0, number));
}

function identity(options = {}) {
  const worldId = options.worldId ?? globalThis.game?.world?.id ?? "world";
  const userId = options.userId ?? globalThis.game?.user?.id ?? "user";
  return { worldId: String(worldId), userId: String(userId) };
}

function storageFor(options = {}) {
  if (Object.hasOwn(options, "storage")) {
    const chosen = options.storage;
    return chosen && typeof chosen.getItem === "function" && typeof chosen.setItem === "function"
      ? chosen : null;
  }
  try {
    const storage = globalThis.localStorage;
    return storage && typeof storage.getItem === "function"
      && typeof storage.setItem === "function" ? storage : null;
  } catch {
    return null;
  }
}

export function deskPreferenceKey(worldId, userId) {
  return `${STORAGE_PREFIX}${encodeURIComponent(String(worldId ?? "world"))}:${encodeURIComponent(String(userId ?? "user"))}`;
}

export function defaultDeskPreference() {
  return {
    surface: DESK_DEFAULT_SURFACE,
    vignettes: { ...DESK_VIGNETTE_DEFAULTS }
  };
}

/** Normalize an arbitrary stored value without mutating or rewriting it. */
export function normalizeDeskPreference(raw) {
  const result = defaultDeskPreference();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result;
  if (raw.version !== undefined && raw.version !== STORAGE_VERSION) return result;
  if (typeof raw.surface === "string" && DESK_SURFACE_ORDER.includes(raw.surface)) {
    result.surface = raw.surface;
  }
  const stored = raw.vignettes && typeof raw.vignettes === "object" && !Array.isArray(raw.vignettes)
    ? raw.vignettes : null;
  if (stored) {
    for (const id of DESK_SURFACE_ORDER) {
      if (!Object.hasOwn(stored, id)) continue;
      result.vignettes[id] = clampVignette(stored[id], DESK_VIGNETTE_DEFAULTS[id]);
    }
  }
  return result;
}

export function readDeskPreference(options = {}) {
  const ids = identity(options);
  const key = deskPreferenceKey(ids.worldId, ids.userId);
  // A failed local write keeps its in-memory record authoritative even if the
  // underlying storage still returns an older value that was written earlier.
  if (FALLBACK.has(key)) return normalizeDeskPreference(FALLBACK.get(key));
  const storage = storageFor(options);
  if (!storage) return defaultDeskPreference();
  let text = null;
  try {
    text = storage.getItem(key);
  } catch {
    return defaultDeskPreference();
  }
  if (text === null || text === undefined) return defaultDeskPreference();
  try {
    return normalizeDeskPreference(JSON.parse(text));
  } catch {
    return defaultDeskPreference();
  }
}

function notify(preference, key) {
  for (const listener of [...listeners]) {
    try { listener(preference, { key }); } catch { /* listener isolation */ }
  }
}

/** Merge a partial preference, persist it locally and notify live bindings. */
export function writeDeskPreference(patch = {}, options = {}) {
  const ids = identity(options);
  const key = deskPreferenceKey(ids.worldId, ids.userId);
  const current = readDeskPreference(options);
  const merged = {
    version: STORAGE_VERSION,
    surface: Object.hasOwn(patch, "surface") ? patch.surface : current.surface,
    vignettes: {
      ...current.vignettes,
      ...(patch && typeof patch.vignettes === "object" && !Array.isArray(patch.vignettes)
        ? patch.vignettes : {})
    }
  };
  // normalize also rejects an unknown surface, retaining the previous valid one
  const normalized = normalizeDeskPreference({ ...merged, surface: merged.surface });
  const fallback = defaultDeskPreference();
  const next = {
    surface: DESK_SURFACE_ORDER.includes(merged.surface) ? merged.surface : fallback.surface,
    vignettes: normalized.vignettes
  };
  const record = { version: STORAGE_VERSION, surface: next.surface, vignettes: { ...next.vignettes } };
  const storage = storageFor(options);
  if (storage) {
    try {
      storage.setItem(key, JSON.stringify(record));
      FALLBACK.delete(key);
    } catch {
      FALLBACK.set(key, record);
    }
  } else {
    FALLBACK.set(key, record);
  }
  notify(next, key);
  return next;
}

export function selectDeskSurface(surfaceId, options = {}) {
  if (!DESK_SURFACE_ORDER.includes(surfaceId)) return readDeskPreference(options);
  return writeDeskPreference({ surface: surfaceId }, options);
}

export function setDeskVignette(surfaceId, value, options = {}) {
  if (!DESK_SURFACE_ORDER.includes(surfaceId)) return readDeskPreference(options);
  const current = readDeskPreference(options);
  const fallback = DESK_VIGNETTE_DEFAULTS[surfaceId];
  const vignette = clampVignette(value, current.vignettes[surfaceId] ?? fallback);
  return writeDeskPreference({ vignettes: { [surfaceId]: vignette } }, options);
}

/** Subscribe to local desk changes; returns an unsubscribe function. */
export function subscribeDeskPreference(listener, options = {}) {
  if (typeof listener !== "function") return () => {};
  listeners.add(listener);
  let onStorage = null;
  if (typeof globalThis.addEventListener === "function") {
    onStorage = event => {
      if (!event || (event.key != null && !String(event.key).startsWith(STORAGE_PREFIX))) return;
      const storage = storageFor(options);
      if (!storage) return;
      try { listener(readDeskPreference(options), { key: event.key ?? null }); } catch { /* isolated */ }
    };
    globalThis.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (onStorage) globalThis.removeEventListener?.("storage", onStorage);
  };
}
