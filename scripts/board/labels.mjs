/**
 * Shared pure label rules for the shared socket board and the private workspace.
 *
 * Labels are plain layout data (`{text,x,y,size,color,stamp,noteId,corner}`). This module owns
 * only the value rules: text length, coordinate/size bounds, colour syntax and patch planning.
 * Persistence, lease/lock checks, GM authority and randomized ids stay with their callers.
 *
 * Intentional board difference — colour:
 * - The shared board accepts an empty value, a hex colour or a simple CSS colour name via
 *   `sanitizeLabelColor` below. It lowercases and trims the value.
 * - The private board deliberately restricts label ink to the six canonical `STAMP_COLORS`
 *   through its own normalizer injected as `normalizeColor`. It does not trim or lowercase, so a
 *   value that normalization would silently rewrite is rejected instead. Keep that distinction
 *   in the caller; do not fold the canonical palette into this module.
 *
 * Coordinate coercion is also injected: the shared socket rejects non-finite raw values before
 * clamping, while the private workspace historically coerces with `Number(...)` first. Callers
 * therefore pass `normalizeCoordinate: strictLabelCoordinate` (default) or
 * `clampLabelCoordinate` explicitly.
 */
import { isStampCorner } from "../stamps.mjs";

/** Historical shared protocol limit for label text. */
export const MAX_LABEL_TEXT_LENGTH = 500;
/** Private-board name for the same limit. */
export const MAX_LABEL_TEXT = MAX_LABEL_TEXT_LENGTH;
export const MIN_LABEL_SIZE = 8;
export const MAX_LABEL_SIZE = 96;
export const MAX_LABEL_COORDINATE = 1_000_000;

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/;
const CSS_COLOR_NAME_RE = /^[a-z]{3,20}$/;

/**
 * Shared colour rule: accepts empty, a hex colour, or a simple CSS colour name; rejects anything
 * else. Returns `null` for invalid input so callers can reject the whole patch.
 */
export function sanitizeLabelColor(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") return null;
  const color = value.trim().toLowerCase();
  if (HEX_COLOR_RE.test(color) || CSS_COLOR_NAME_RE.test(color)) return color;
  return null;
}

/** Clamp any `Number()`-coercible value to the board coordinate bounds, or `null` if not finite. */
export function clampLabelCoordinate(value) {
  const number = Number(value);
  return Number.isFinite(number)
    ? Math.max(-MAX_LABEL_COORDINATE, Math.min(MAX_LABEL_COORDINATE, number))
    : null;
}

/** Strict coordinate rule used by the shared socket: reject coercible non-numbers instead. */
export function strictLabelCoordinate(value) {
  return Number.isFinite(value) ? clampLabelCoordinate(value) : null;
}

/** Clamp a finite size to the label bounds; invalid sizes use `fallback` (historical 14). */
export function clampLabelSize(value, fallback = 14) {
  const number = Number(value);
  return Number.isFinite(number)
    ? Math.max(MIN_LABEL_SIZE, Math.min(MAX_LABEL_SIZE, number))
    : fallback;
}

/**
 * Plans one label patch from update fields. Returns a flat normalized patch, or `null` when any
 * present field is invalid or nothing would change. Presence is own-property only, so inherited
 * prototype keys never become a patch.
 *
 * Options:
 * - `normalizeCoordinate`: coordinate rule; defaults to the strict shared rule.
 * - `normalizeColor`: colour rule; defaults to `sanitizeLabelColor`. The private board injects
 *   its canonical-palette normalizer (see the module comment).
 * - `validateCorner`: corner rule for a present `corner` field. The shared board additionally
 *   requires the current label to be an attached, valid stamp, so it passes a contextual check.
 */
export function planLabelPatch(fields, {
  normalizeCoordinate = strictLabelCoordinate,
  normalizeColor = sanitizeLabelColor,
  validateCorner = isStampCorner
} = {}) {
  if (!fields || typeof fields !== "object") return null;
  const patch = {};
  if (Object.hasOwn(fields, "text")) {
    if (typeof fields.text !== "string") return null;
    patch.text = fields.text.slice(0, MAX_LABEL_TEXT_LENGTH);
  }
  for (const field of ["x", "y"]) {
    if (!Object.hasOwn(fields, field)) continue;
    const value = normalizeCoordinate(fields[field]);
    if (value === null) return null;
    patch[field] = value;
  }
  if (Object.hasOwn(fields, "size")) {
    if (!Number.isFinite(fields.size)) return null;
    patch.size = clampLabelSize(fields.size);
  }
  if (Object.hasOwn(fields, "color")) {
    const color = normalizeColor(fields.color);
    if (color === null) return null;
    patch.color = color;
  }
  if (Object.hasOwn(fields, "corner")) {
    if (!validateCorner(fields.corner)) return null;
    patch.corner = fields.corner;
  }
  return Object.keys(patch).length ? patch : null;
}
