/**
 * Desk surfaces and their per-material interface palette contract.
 *
 * DESK_SURFACES is the single source for the ten fixed desk materials in
 * dark-then-light order. Each entry keeps its material `base` separate from
 * the interface surface roles below: UI tokens are resolved from eight literal
 * roles through the real appearance interface resolver, never from a live
 * palette. `resolveDeskInterface` returns that resolved interface value (with
 * tokens ready for `bindRoot`), and `deskBackground` returns the JSON-safe
 * marker consumed by the canvas background controller.
 */
import { resolveInterface } from "./resolve/interface.mjs";

const literal = value => ({ type: "literal", value });
const freeze = value => Object.freeze(value);

const ROLE_VALUES = freeze({
  night: {
    base: "#252a33", panel: "#252a33", raised: "#303641", control: "#353c48",
    text: "#f2f3f5", mutedText: "#b7c0cc", border: "#7b8793", accent: "#d8aa75"
  },
  graphite: {
    base: "#282a2d", panel: "#282a2d", raised: "#33363a", control: "#3b3e43",
    text: "#f3f3f1", mutedText: "#c0c2c3", border: "#84888d", accent: "#c6b7ef"
  },
  ink: {
    base: "#1d273b", panel: "#1d273b", raised: "#26334c", control: "#2d3a55",
    text: "#f0f3fb", mutedText: "#bbc6dd", border: "#7284a3", accent: "#9dc9ed"
  },
  ember: {
    base: "#352924", panel: "#352924", raised: "#42332c", control: "#4c3a32",
    text: "#fff4e9", mutedText: "#dac1b4", border: "#9e8275", accent: "#edb781"
  },
  wood: {
    base: "#352a24", panel: "#352a24", raised: "#43342a", control: "#4e3c30",
    text: "#fff4e7", mutedText: "#dbc8b5", border: "#9e8572", accent: "#e9be8c"
  },
  chalk: {
    base: "#fcfcfa", panel: "#fcfcfa", raised: "#f2f1eb", control: "#e9e9e5",
    text: "#252b30", mutedText: "#4f5b62", border: "#80878a", accent: "#225e71"
  },
  museum: {
    base: "#f3efe6", panel: "#f3efe6", raised: "#e7e1d5", control: "#ddd6c9",
    text: "#302b26", mutedText: "#635d54", border: "#80786e", accent: "#66528e"
  },
  linen: {
    base: "#f5eddf", panel: "#f5eddf", raised: "#eae0cf", control: "#e0d3bd",
    text: "#302a22", mutedText: "#655b4e", border: "#827663", accent: "#30635e"
  },
  kraft: {
    base: "#eee0cc", panel: "#eee0cc", raised: "#dfcbb1", control: "#d7bfa1",
    text: "#30251a", mutedText: "#5f4d3f", border: "#7f6650", accent: "#314f66"
  },
  azure: {
    base: "#eaf4fb", panel: "#eaf4fb", raised: "#d9eaf6", control: "#c7e0f0",
    text: "#152d3c", mutedText: "#446171", border: "#5f8294", accent: "#075578"
  }
});

const ROLE_KEYS = freeze([
  "base", "panel", "raised", "control", "text", "mutedText", "border", "accent"
]);

const DEFINITIONS = [
  {
    id: "night", name: "Night", mode: "dark", base: "#1e252b",
    type: "organic", sd: 1.65, chroma: 46, defaultVignette: 0,
    desc: "soft organic coloured noise"
  },
  {
    id: "graphite", name: "Graphite", mode: "dark", base: "#2b2d2f",
    type: "fine", sd: 1.10, chroma: 6, defaultVignette: 0,
    desc: "neutral charcoal fine grain"
  },
  {
    id: "ink", name: "Ink", mode: "dark", base: "#141c2b",
    type: "cloudy", sd: 1.25, chroma: 22, defaultVignette: 0,
    desc: "deep desaturated navy clouds"
  },
  {
    id: "ember", name: "Ember", mode: "dark", base: "#3a2a23",
    type: "ember", sd: 1.15, chroma: 34, defaultVignette: 0,
    desc: "warm charcoal mottle"
  },
  {
    id: "wood", name: "Wood", mode: "dark", base: "#6f523b",
    type: "wood", sd: 0, chroma: 0, defaultVignette: 0,
    desc: "original module wood image", wood: true
  },
  {
    id: "chalk", name: "Chalk", mode: "light", base: "#e8e8e8",
    type: "cloudy", sd: 0.55, chroma: 8, defaultVignette: 0,
    desc: "faint cloudy chalk"
  },
  {
    id: "museum", name: "Museum", mode: "light", base: "#c9c0ad",
    type: "flat", sd: 0.65, chroma: 7, defaultVignette: 0,
    desc: "flat warm light stone"
  },
  {
    id: "linen", name: "Linen", mode: "light", base: "#cdbf9f",
    type: "linen", sd: 1.65, chroma: 32, defaultVignette: 50,
    desc: "oat coloured linen weave"
  },
  {
    id: "kraft", name: "Kraft", mode: "light", base: "#996e4c",
    type: "kraft", sd: 2.70, chroma: 42, defaultVignette: 50,
    desc: "fibrous directional flecks"
  },
  {
    id: "azure", name: "Azure", mode: "light", base: "#1e82ce",
    type: "fine", sd: 2.80, chroma: 34, defaultVignette: 50,
    desc: "fine bright grain"
  }
];

/** Ten fixed desk materials in exact dark-then-light order. */
export const DESK_SURFACES = freeze(DEFINITIONS.map(entry => freeze({ ...entry })));
const INTERFACE_CACHE = new Map();
const INTERFACE_CACHE_LIMIT = DESK_SURFACES.length;
const SURFACES_BY_ID = new Map(DESK_SURFACES.map(surface => [surface.id, surface]));

export const DESK_BACKGROUND_TYPE = "desk-surface";

/** Resolve one surface id, falling back to Night for anything unknown. */
export function deskSurface(id) {
  return SURFACES_BY_ID.get(typeof id === "string" ? id : "") ?? SURFACES_BY_ID.get("night");
}

function clampVignette(value, fallback) {
  const numeric = typeof value === "number" ? value
    : (typeof value === "string" && value.trim() !== "" ? Number(value) : NaN);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(100, Math.max(0, numeric));
}

/** Clamp a vignette percentage to 0-100, using the fallback for non-numbers. */
export function clampDeskVignette(value, fallback = 0) {
  return clampVignette(value, fallback);
}

/**
 * Resolved interface value for a desk surface (safe to pass to bindRoot).
 * The eight requested roles are literal values from the design reference and
 * are resolved by the real interface resolver with no live palette.
 */
export function resolveDeskInterface(id) {
  const surface = deskSurface(id);
  const cached = INTERFACE_CACHE.get(surface.id);
  if (cached) return cached;
  const source = ROLE_VALUES[surface.id];
  const roles = {};
  for (const role of ROLE_KEYS) roles[role] = literal(source[role]);
  const value = resolveInterface({ mode: surface.mode, roles, live: null }, { registry: null }).value;
  if (INTERFACE_CACHE.size >= INTERFACE_CACHE_LIMIT) {
    const oldest = INTERFACE_CACHE.keys().next().value;
    if (oldest !== undefined) INTERFACE_CACHE.delete(oldest);
  }
  INTERFACE_CACHE.set(surface.id, value);
  return value;
}

/** JSON-safe canvas background marker for one desk surface and vignette. */
export function deskBackground(id, vignette) {
  const surface = deskSurface(id);
  const level = vignette === undefined || vignette === null
    ? surface.defaultVignette
    : clampVignette(vignette, surface.defaultVignette);
  return { type: DESK_BACKGROUND_TYPE, id: surface.id, vignette: level };
}

/** True only for the desk-surface marker produced by this contract. */
export function isDeskBackground(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    && value.type === DESK_BACKGROUND_TYPE;
}
