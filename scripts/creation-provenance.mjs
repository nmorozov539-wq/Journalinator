/**
 * Creation-entry provenance ids shared by note metadata, presets and the
 * app-level creation-entry registry.
 *
 * This module is pure data validation: no Foundry globals, no DOM and no I/O.
 * A creation type id is a stable lowercase slug, never a definition id and
 * never a renderer selector.
 */

/** Lowercase slug used for creation-entry ids and note/preset provenance. */
export const CREATION_TYPE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/;

/**
 * Normalizes a creation type id. Non-strings, empty/oversized values, uppercase
 * text, spaces, path separators and markup characters return null.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeCreationTypeId(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 80) return null;
  return CREATION_TYPE_ID_PATTERN.test(text) ? text : null;
}

/** True when `value` normalizes to a valid creation type id. */
export function isCreationTypeId(value) {
  return normalizeCreationTypeId(value) !== null;
}
