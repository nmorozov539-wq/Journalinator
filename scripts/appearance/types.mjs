/**
 * Public constants and JSDoc contracts for the Journalinator Appearance API v1.
 *
 * This module is deliberately free of Foundry, DOM and `game` globals. It is the
 * shared vocabulary for the registry, resolver, storage adapters and detached
 * renderers. It contains data only, never executable defaults.
 */

export const API_VERSION = 1;
export const SCHEMA_VERSION = 1;
export const ENVELOPE_VERSION = 1;
export const PRESET_VERSION = 1;
export const PALETTE_VERSION = 1;
/** Retained for stored palette schema compatibility; automatic extraction is retired. */
export const EXTRACTION_VERSION = 1;

/** The six appearance domains. `viewer` is an aggregate target, not a domain. */
export const DOMAINS = Object.freeze([
  "backgrounds", "interface", "notes", "links", "pins", "stamps"
]);

/** Singular category keys persisted inside an envelope. */
export const CATEGORY_KEYS = Object.freeze([
  "background", "interface", "note", "link", "pin", "stamp"
]);

export const KINDS = Object.freeze([
  "texture", "background", "frame", "interface", "note-renderer",
  "note-material", "note-effect", "link-material", "pin", "stamp", "swatch"
]);

/** Which definition domains a kind can be listed under. */
export const KIND_DOMAINS = Object.freeze({
  texture: Object.freeze(["backgrounds", "notes"]),
  background: Object.freeze(["backgrounds"]),
  frame: Object.freeze(["backgrounds"]),
  interface: Object.freeze(["interface"]),
  "note-renderer": Object.freeze(["notes"]),
  "note-material": Object.freeze(["notes"]),
  "note-effect": Object.freeze(["notes"]),
  "link-material": Object.freeze(["links"]),
  pin: Object.freeze(["pins"]),
  stamp: Object.freeze(["stamps"]),
  swatch: Object.freeze(["backgrounds", "interface", "notes", "links", "stamps"])
});

/** Target descriptor kinds accepted by the public facade. */
export const TARGET_KINDS = Object.freeze([
  "viewer", "shared-background", "shared-interface", "private-background", "note",
  "note-link", "pin-link", "anchor-pin", "board-pin"
]);

/** Categories accepted by each target descriptor, in canonical order. */
export const TARGET_CATEGORIES = Object.freeze({
  viewer: Object.freeze(["background", "interface", "placement"]),
  "shared-background": Object.freeze(["background"]),
  "shared-interface": Object.freeze(["interface"]),
  "private-background": Object.freeze(["background"]),
  note: Object.freeze(["note", "stamp"]),
  "note-link": Object.freeze(["link"]),
  "pin-link": Object.freeze(["link"]),
  "anchor-pin": Object.freeze(["pin"]),
  "board-pin": Object.freeze(["pin"])
});

/** Fixed client/world setting keys owned by the appearance service. */
export const SETTINGS = Object.freeze({
  preferences: "appearancePreferences",
  library: "appearanceLibrary",
  // Retained for stored-data compatibility; extraction is retired and this key is never written.
  sceneSnapshot: "appearanceSceneSnapshot",
  sharedInterface: "appearanceSharedInterface",
  interfaceSnapshot: "appearanceInterfaceSnapshot"
});

export const BUILTIN_PROVIDER = "journalinator";

/** Definition/enum limits. */
export const LIMITS = Object.freeze({
  definitionId: 128,
  label: 120,
  labelKey: 160,
  previewAlt: 240,
  assetSrc: 2048,
  envelopeBytes: 32 * 1024,
  presetBytes: 128 * 1024,
  batchTargets: 50,
  autoRenderers: 32,
  paletteSwatches: 12,
  presetLibrary: 100,
  paletteLibrary: 100,
  libraryBytes: 1024 * 1024,
  cacheEntries: 128,
  depth: 16,
  points: 256
});

export const MUTATION_ERROR_CODES = Object.freeze([
  "invalid", "missing-target", "forbidden", "locked", "leaseLost", "staleRevision",
  "incompatible", "unsupported-version", "no-active-gm", "storage-failed",
  "atomic-scope", "unavailable"
]);

export const DIAGNOSTIC_CODES = Object.freeze([
  "missing-definition", "missing-asset", "renderer-error", "invalid-input",
  "contrast-adjusted", "live-fallback", "unsupported-version"
]);

/**
 * Structured mutation error. Never include inaccessible private values.
 * @param {string} code
 * @param {string} [path]
 * @param {string} [message]
 */
export function mutationError(code, path, message) {
  return {
    code: MUTATION_ERROR_CODES.includes(code) ? code : "invalid",
    ...(path ? { path } : {}),
    message: message ?? code
  };
}

/** Structured non-fatal resolution diagnostic. */
export function diagnostic(code, path, message, extra = {}) {
  return {
    code: DIAGNOSTIC_CODES.includes(code) ? code : "invalid-input",
    ...(path ? { path } : {}),
    message: message ?? code,
    ...extra
  };
}

/** The canonical ID pattern for definitions, presets and palettes. */
export const ID_PATTERN = /^[a-z][a-z0-9-]{0,47}:[a-z0-9][a-z0-9._-]{0,79}$/;

export const DEFAULT_FONT_KEYS = Object.freeze(["default", "serif", "handwritten", "display"]);
export const LINK_PATTERN_KEYS = Object.freeze(["continuous", "interrupted", "alternating"]);
export const LINK_END_KEYS = Object.freeze(["standard", "loose"]);
export const EDGE_TYPES = Object.freeze(["empty", "solid", "image"]);
export const EDGE_FITS = Object.freeze(["stretch", "repeat", "fit"]);
export const CORNER_OWNERS = Object.freeze(["horizontal", "vertical"]);
export const PICTURE_MODES = Object.freeze(["tile", "cover"]);
export const BACKGROUND_SOURCES = Object.freeze(["viewer", "world"]);
export const INTERFACE_MODES = Object.freeze(["light", "dark"]);
export const INTERFACE_ROLES = Object.freeze([
  "base", "panel", "raised", "control", "text", "mutedText", "border", "accent"
]);
export const INTERFACE_SEMANTIC = Object.freeze([
  "success", "warning", "danger", "privateWorkspace"
]);
