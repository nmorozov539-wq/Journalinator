/**
 * Ingress-safe identifiers for keys that reach stored objects or Foundry dotted update paths.
 *
 * Foundry document ids are 16 alphanumerics, but stored anchors, labels, pins and private note
 * ids have always been opaque `[A-Za-z0-9_-]` strings up to their own limits. These helpers do
 * not tighten a kind to the document-id shape: they reject only what is unsafe as an object key
 * (prototype names, path separators, dots and encoded separators), so legacy data stays readable.
 */

/** Reserved object keys that must never be used as user-owned ids. */
export const RESERVED_OBJECT_KEYS = Object.freeze([
  "__proto__", "prototype", "constructor"
]);

const RESERVED = new Set(RESERVED_OBJECT_KEYS);
const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;
const DOCUMENT_ID_RE = /^[A-Za-z0-9]{16}$/;

/**
 * True when `value` can be used as an own-property key and inside a dotted Foundry path.
 * Dots, slashes, brackets, percent-escapes and whitespace are rejected rather than escaped.
 */
export function isSafeObjectKey(value, { maxLength = 200 } = {}) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) return false;
  if (RESERVED.has(value)) return false;
  return SAFE_ID_RE.test(value);
}

/** Note, link, pin, workspace and user ids share the safe-key shape. */
export function isSafeTargetId(value) {
  return isSafeObjectKey(value);
}

/** Anchor ids are the same shape with their historical 100-character limit. */
export function isSafeAnchorId(value) {
  return isSafeObjectKey(value, { maxLength: 100 });
}

/** Label ids are created by this module or Foundry and follow the same safe shape. */
export function isSafeLabelId(value) {
  return isSafeObjectKey(value);
}

/** Foundry document ids stay exactly 16 alphanumerics where the protocol already required it. */
export function isDocumentId(value) {
  return typeof value === "string" && DOCUMENT_ID_RE.test(value);
}

/**
 * Own-property lookup that treats a prototype name, inherited key or missing map as absent.
 * Use this before every indexed lookup of a user-keyed collection.
 */
export function own(map, key) {
  return !!map && typeof map === "object"
    && typeof key === "string"
    && Object.hasOwn(map, key)
    ? map[key]
    : undefined;
}

/** Own-property membership without reading the value. */
export function hasOwnEntry(map, key) {
  return !!map && typeof map === "object"
    && typeof key === "string"
    && Object.hasOwn(map, key);
}
