/**
 * Appearance patch planning and application: set/unset path validation, the
 * whitelisted unset shape, overlap rejection and merge/no-op helpers.
 *
 * Pure and offline. A validated patch is a normalized copy; applying it never
 * mutates stored values.
 */
import { CATEGORY_KEYS, INTERFACE_ROLES, INTERFACE_SEMANTIC, LIMITS } from "../types.mjs";
import {
  CATEGORY_VALIDATORS, DANGEROUS_KEYS, cloneJson, hasOwn, invalid, isPlainObject, jsonBytes, ok,
  stableStringify, validateCategoryValues, validateViewerValues
} from "./values.mjs";


const COLOR_SHAPE = Object.freeze({
  type: 1, value: 1, id: 1, fallback: 1, paletteId: 1, swatchId: 1
});
const EDGE_SHAPE_PATHS = Object.freeze({
  type: 1, thickness: 1, color: COLOR_SHAPE, asset: { src: 1 }, fit: 1
});
const TEXTURE_SHAPE = Object.freeze({
  enabled: 1, definitionId: 1, scale: 1, strength: 1
});
const BACKGROUND_SHAPE = Object.freeze({
  definitionId: 1,
  color: COLOR_SHAPE,
  live: { source: 1, role: 1 },
  texture: TEXTURE_SHAPE,
  picture: Object.freeze({
    enabled: 1, asset: { src: 1 }, mode: 1, scale: 1, crop: { x: 1, y: 1 },
    tint: COLOR_SHAPE, brightness: 1, textureOverlay: 1
  }),
  frame: Object.freeze({
    enabled: 1, definitionId: 1,
    edges: Object.freeze({ top: EDGE_SHAPE_PATHS, right: EDGE_SHAPE_PATHS, bottom: EDGE_SHAPE_PATHS, left: EDGE_SHAPE_PATHS }),
    cornerOwner: 1,
    corners: Object.freeze({ tl: { src: 1 }, tr: { src: 1 }, bl: { src: 1 }, br: { src: 1 } })
  }),
  lighting: Object.freeze({
    enabled: 1, highlight: 1,
    vignette: { color: COLOR_SHAPE, strength: 1, start: 1, end: 1 }
  })
});
const INTERFACE_SHAPE = Object.freeze({
  definitionId: 1, mode: 1,
  roles: Object.freeze(Object.fromEntries(INTERFACE_ROLES.map(role => [role, COLOR_SHAPE]))),
  semantic: Object.freeze(Object.fromEntries(INTERFACE_SEMANTIC.map(role => [role, COLOR_SHAPE]))),
  live: { source: 1, surfaceRole: 1, accentRole: 1 }
});
const NOTE_SHAPE = Object.freeze({
  rendererId: 1,
  autoRenderers: "array",
  material: Object.freeze({
    definitionId: 1, color: COLOR_SHAPE, texture: TEXTURE_SHAPE, ink: COLOR_SHAPE, font: 1,
    image: { enabled: 1, asset: { src: 1 }, strength: 1 }
  }),
  effects: Object.freeze({
    edge: { definitionId: 1, amount: 1 },
    tilt: { enabled: 1, seed: 1, amplitude: 1 },
    shadow: { definitionId: 1 }
  })
});
const LINK_SHAPE = Object.freeze({
  materialId: 1, thickness: 1, hang: 1, color: COLOR_SHAPE, secondaryColor: COLOR_SHAPE,
  pattern: 1, ends: 1
});
const PIN_SHAPE = Object.freeze({ definitionId: 1, playerId: 1, color: 1 });
const STAMP_SHAPE = Object.freeze({ enabled: 1, definitionId: 1, ink: COLOR_SHAPE, size: 1 });
const VIEWER_SHAPE = Object.freeze({
  backgroundMode: 1,
  followGM: 1,
  personalBackground: BACKGROUND_SHAPE,
  interface: INTERFACE_SHAPE,
  placement: Object.freeze({ note: NOTE_SHAPE, link: LINK_SHAPE, pin: PIN_SHAPE, stamp: STAMP_SHAPE })
});
const SHAPE_ROOTS = Object.freeze({
  background: BACKGROUND_SHAPE,
  interface: INTERFACE_SHAPE,
  note: NOTE_SHAPE,
  link: LINK_SHAPE,
  pin: PIN_SHAPE,
  stamp: STAMP_SHAPE,
  viewer: VIEWER_SHAPE
});

function shapePathAllowed(parts) {
  let shape = SHAPE_ROOTS[parts[0]] ?? VIEWER_SHAPE[parts[0]];
  if (!shape) return false;
  if (parts.length === 1) return true;
  for (let index = 1; index < parts.length; index += 1) {
    const key = parts[index];
    if (shape === "array") return /^\d+$/.test(key);
    if (!shape || typeof shape !== "object" || !hasOwn(shape, key)) return false;
    shape = shape[key];
    if (index === parts.length - 1) return true;
  }
  return false;
}

// --- patches --------------------------------------------------------------------------------

function splitPointer(pointer) {
  if (typeof pointer !== "string" || !pointer.startsWith("/")) return null;
  const parts = pointer.slice(1).split("/").map(part => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (parts.some(part => !part || DANGEROUS_KEYS.has(part))) return null;
  return parts;
}

function validSetValue(value, path, allowedRoots) {
  if (value === null) return ok(value);
  if (Array.isArray(value)) {
    return ok(cloneJson(value));
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return invalid(`${path} must be finite`, path);
    return ok(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return ok(value);
  if (isPlainObject(value)) {
    const result = {};
    for (const [key, child] of Object.entries(value)) {
      if (DANGEROUS_KEYS.has(key)) return invalid(`${path}.${key} is forbidden`, `${path}.${key}`);
      const childResult = validSetValue(child, `${path}.${key}`, allowedRoots);
      if (!childResult.ok) return childResult;
      result[key] = childResult.value;
    }
    return ok(result);
  }
  return invalid(`${path} is not a JSON value`, path);
}

function mergePlain(target, source) {
  const result = isPlainObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(source)) {
    result[key] = isPlainObject(value) && isPlainObject(result[key])
      ? mergePlain(result[key], value)
      : cloneJson(value);
  }
  return result;
}

function deletePath(target, parts) {
  let cursor = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const key = parts[index];
    if (!isPlainObject(cursor[key])) return;
    cursor = cursor[key];
  }
  delete cursor[parts[parts.length - 1]];
}

function pathsOverlap(a, b) {
  if (a.length === b.length) return a.every((part, index) => part === b[index]);
  if (a.length < b.length) return a.every((part, index) => part === b[index]);
  return b.every((part, index) => part === a[index]);
}

/**
 * Validates a patch and returns a normalized copy. `allowedRoots` limits the
 * top-level keys (`viewer` uses a different root shape from a category target).
 */
export function validatePatch(patch, { allowedRoots = CATEGORY_KEYS } = {}) {
  if (patch === undefined || patch === null) return ok({ set: {}, unset: [] });
  if (!isPlainObject(patch)) return invalid("patch must be {set,unset}");
  for (const key of Object.keys(patch)) {
    if (!["set", "unset"].includes(key)) return invalid(`patch.${key} is not allowed`, `patch.${key}`);
  }
  let patchBytes;
  try {
    patchBytes = jsonBytes(patch);
  } catch {
    return invalid("patch must be plain JSON", "patch");
  }
  if (patchBytes > LIMITS.envelopeBytes) return invalid("patch exceeds 32 KiB", "patch");
  const set = patch.set ?? {};
  const unset = patch.unset ?? [];
  if (!isPlainObject(set)) return invalid("patch.set must be a plain object", "patch.set");
  if (!Array.isArray(unset)) return invalid("patch.unset must be an array", "patch.unset");

  const cleanSet = {};
  const setPaths = [];
  for (const [root, value] of Object.entries(set)) {
    if (DANGEROUS_KEYS.has(root)) return invalid(`patch.set.${root} is forbidden`, `patch.set.${root}`);
    if (!allowedRoots.includes(root)) return invalid(`patch.set.${root} is not allowed`, `patch.set.${root}`);
    const result = validSetValue(value, `patch.set.${root}`, allowedRoots);
    if (!result.ok) return result;
    const categoryCheck = hasOwn(CATEGORY_VALIDATORS, root)
      ? validateCategoryValues(root, result.value)
      : (["backgroundMode", "followGM", "personalBackground", "interface", "placement"].includes(root)
        ? validateViewerValues({ [root]: result.value })
        : { ok: true });
    if (!categoryCheck.ok) return categoryCheck;
    cleanSet[root] = result.value;
    if (!isPlainObject(value) || Object.keys(value).length === 0) setPaths.push([root]);
    collectPaths(result.value, [root], setPaths);
  }

  const cleanUnset = [];
  const unsetPaths = [];
  for (const pointer of unset) {
    const parts = splitPointer(pointer);
    if (!parts) return invalid(`patch.unset ${pointer} is not a valid pointer`, "patch.unset");
    if (!allowedRoots.includes(parts[0])) return invalid(`patch.unset ${pointer} is not allowed`, "patch.unset");
    if (!shapePathAllowed(parts)) return invalid(`patch.unset ${pointer} is not a whitelisted path`, "patch.unset");
    if (unsetPaths.some(existing => existing.join("/") === parts.join("/"))) {
      return invalid(`patch.unset ${pointer} is duplicated`, "patch.unset");
    }
    unsetPaths.push(parts);
    cleanUnset.push(`/${parts.join("/")}`);
  }

  for (const setPath of setPaths) {
    if (unsetPaths.some(unsetPath => pathsOverlap(setPath, unsetPath)
        || (unsetPath.length === 1 && unsetPath[0] === setPath[0]))) {
      return invalid("patch set and unset paths overlap", "patch");
    }
  }
  return ok({ set: cleanSet, unset: cleanUnset });
}

function collectPaths(value, current, output) {
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const next = [...current, key];
    // Plain-object patches merge: only their leaves (or explicit empty objects)
    // own a path. Sibling removals must remain legal for exact appearance Undo.
    if (!isPlainObject(child) || Object.keys(child).length === 0) output.push(next);
    else collectPaths(child, next, output);
  }
}

/** Applies a validated patch to a copy of the current values. */
export function applyPatchToValues(values, patch) {
  const clean = isPlainObject(values) ? cloneJson(values) : {};
  for (const [key, value] of Object.entries(patch.set ?? {})) {
    clean[key] = isPlainObject(value) && isPlainObject(clean[key])
      ? mergePlain(clean[key], value)
      : cloneJson(value);
  }
  for (const pointer of patch.unset ?? []) {
    const parts = splitPointer(pointer);
    if (parts) deletePath(clean, parts);
  }
  return clean;
}

/** True when a patch would not change the stored values. */
export function patchIsNoop(values, patch) {
  return stableStringify(applyPatchToValues(values, patch)) === stableStringify(values ?? {});
}

// --- colour resolution helpers --------------------------------------------------------------

/** Deep merge used for category defaults; arrays replace and null is explicit. */
export function mergeValues(base, override) {
  return mergePlain(base, override ?? {});
}

export function deepEqual(a, b) {
  try {
    return stableStringify(a) === stableStringify(b);
  } catch {
    return false;
  }
}
