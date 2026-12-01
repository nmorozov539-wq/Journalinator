/**
 * Shared validation, cloning and patch application for the appearance API.
 *
 * Everything in this module is pure and offline: no Foundry globals, no DOM,
 * no I/O. Invalid public mutations are rejected here; legacy normalizers keep
 * their own historical clamping behaviour.
 */
import {
  CATEGORY_KEYS, EDGE_FITS, EDGE_TYPES, ENVELOPE_VERSION, ID_PATTERN, INTERFACE_MODES,
  INTERFACE_ROLES, INTERFACE_SEMANTIC, KINDS, KIND_DOMAINS, LIMITS, LINK_END_KEYS,
  LINK_PATTERN_KEYS, PICTURE_MODES, SCHEMA_VERSION, TARGET_CATEGORIES, TARGET_KINDS,
  BACKGROUND_SOURCES, DEFAULT_FONT_KEYS, CORNER_OWNERS, mutationError
} from "./types.mjs";
import { isSafeAnchorId, isSafeTargetId } from "../board/keys.mjs";

const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const HEX_SHORT = /^#[0-9a-f]{3}$/i;
const HEX_LONG = /^#[0-9a-f]{6}$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TRAVERSAL = /(?:^|[/\\])\.\.(?:[/\\]|$)/;

export function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object ?? {}, key);
}

export function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

export function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Deterministic JSON with sorted object keys; array order is preserved. */
export function stableStringify(value) {
  const seen = new Set();
  const walk = item => {
    if (item === null || typeof item === "number" || typeof item === "boolean" || typeof item === "string") {
      return JSON.stringify(item);
    }
    if (Array.isArray(item)) return `[${item.map(walk).join(",")}]`;
    if (isPlainObject(item)) {
      if (seen.has(item)) throw new TypeError("appearance value is cyclic");
      seen.add(item);
      const result = `{${Object.keys(item).sort().map(key => `${JSON.stringify(key)}:${walk(item[key])}`).join(",")}}`;
      seen.delete(item);
      return result;
    }
    throw new TypeError(`appearance value is not JSON-safe: ${typeof item}`);
  };
  return walk(value);
}

export function jsonBytes(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export function isDefinitionId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

export function providerOf(id) {
  return isDefinitionId(id) ? id.slice(0, id.indexOf(":")) : null;
}

// --- colours --------------------------------------------------------------------------------

export function normalizeHex(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (HEX_SHORT.test(text)) {
    return `#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}`.toLowerCase();
  }
  if (HEX_LONG.test(text)) return text.toLowerCase();
  return null;
}

export function isHexColor(value) {
  return normalizeHex(value) !== null;
}

/** Literal colour helper used by defaults and built-ins. */
export function literalColor(value) {
  const hex = normalizeHex(value);
  return hex ? { type: "literal", value: hex } : null;
}

/**
 * Validates a ColorValue. Fallbacks are stored opaquely and resolved later, so
 * a missing swatch/palette never changes the stored reference.
 */
export function validateColorValue(value, path = "") {
  if (!isPlainObject(value)) return invalid(`${path || "color"} must be a ColorValue`);
  if (value.type === "literal") {
    const hex = normalizeHex(value.value);
    if (!hex) return invalid(`${path || "color"}.value must be #rgb or #rrggbb`);
    return { ok: true, value: { type: "literal", value: hex } };
  }
  if (value.type === "swatch") {
    if (!isDefinitionId(value.id)) {
      return invalid(`${path || "color"}.id must be a definition id`);
    }
    const fallback = normalizeHex(value.fallback);
    if (!fallback) return invalid(`${path || "color"}.fallback must be #rgb or #rrggbb`);
    return { ok: true, value: { type: "swatch", id: value.id, fallback } };
  }
  if (value.type === "palette") {
    if (!isDefinitionId(value.paletteId)) return invalid(`${path || "color"}.paletteId must be a definition id`);
    if (typeof value.swatchId !== "string" || !/^s\d{1,2}$/.test(value.swatchId)) {
      return invalid(`${path || "color"}.swatchId must be s0..s99`);
    }
    const fallback = normalizeHex(value.fallback);
    if (!fallback) return invalid(`${path || "color"}.fallback must be #rgb or #rrggbb`);
    return { ok: true, value: { type: "palette", paletteId: value.paletteId, swatchId: value.swatchId, fallback } };
  }
  return invalid(`${path || "color"}.type must be literal, swatch or palette`);
}

export function hexToRgb(hex) {
  const normalized = normalizeHex(hex);
  if (!normalized) return null;
  return {
    r: parseInt(normalized.slice(1, 3), 16),
    g: parseInt(normalized.slice(3, 5), 16),
    b: parseInt(normalized.slice(5, 7), 16)
  };
}

// --- assets ---------------------------------------------------------------------------------

function decoded(value) {
  let current = value;
  for (let depth = 0; depth < 4; depth++) {
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  // Still changing after four passes: an over-encoded path can decode differently downstream.
  return null;
}

/**
 * Validates an external image reference. Bundled SVG is allowed as an image URL
 * but never as inline markup. Only relative paths may later pass through getRoute.
 */
export function validateAssetRef(value, path = "asset") {
  if (!isPlainObject(value) || typeof value.src !== "string") {
    return invalid(`${path} must be {src}`);
  }
  const src = value.src.trim();
  if (!src || src.length > LIMITS.assetSrc) return invalid(`${path}.src is empty or too long`);
  if (CONTROL_CHARS.test(src)) return invalid(`${path}.src contains control characters`);
  if (/%25/i.test(src)) return invalid(`${path}.src must not contain encoded percent signs`);
  if (src.startsWith("/") || src.startsWith("\\") || src.startsWith("//") || src.includes("\\")) {
    return invalid(`${path}.src must be relative or https`);
  }
  const decodedSrc = decoded(src);
  if (decodedSrc === null) return invalid(`${path}.src has invalid or nested percent encoding`);
  if (CONTROL_CHARS.test(decodedSrc)) return invalid(`${path}.src contains control characters`);
  if (decodedSrc.startsWith("/") || decodedSrc.includes("\\") || decodedSrc.startsWith("//")) {
    return invalid(`${path}.src must be relative or https`);
  }
  if (TRAVERSAL.test(decodedSrc.replace(/\\/g, "/"))) {
    return invalid(`${path}.src contains traversal`);
  }
  // Encoded separators are rejected even when another consumer might decode again. Encoded
  // dots are safe when they are part of a filename; a `%2e%2e` dot segment is caught by the
  // stable-decoded traversal check above.
  if (/%2f|%5c/i.test(src)) return invalid(`${path}.src contains encoded path syntax`);
  if (decodedSrc.includes("#")) return invalid(`${path}.src must not contain a CSS fragment`);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(decodedSrc);
  if (scheme) {
    if (scheme[1].toLowerCase() !== "https") return invalid(`${path}.src scheme is not allowed`);
    try {
      const url = new URL(decodedSrc);
      if (url.protocol !== "https:") return invalid(`${path}.src scheme is not allowed`);
      if (url.username || url.password) return invalid(`${path}.src must not contain credentials`);
      if (url.href.length > LIMITS.assetSrc) return invalid(`${path}.src is too long`);
    } catch {
      return invalid(`${path}.src is not a valid URL`);
    }
  }
  return { ok: true, value: { src } };
}

// --- primitives -----------------------------------------------------------------------------

function invalid(message, path) {
  return { ok: false, error: mutationError("invalid", path, message) };
}

function ok(value) {
  return { ok: true, value };
}

export function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

export function numberIn(value, min, max, path, { integer = false } = {}) {
  if (!isFiniteNumber(value)) return invalid(`${path} must be finite`, path);
  if (integer && !Number.isInteger(value)) return invalid(`${path} must be an integer`, path);
  if (value < min || value > max) return invalid(`${path} must be ${min}..${max}`, path);
  return ok(value);
}

function booleanValue(value, path) {
  if (typeof value !== "boolean") return invalid(`${path} must be a boolean`, path);
  return ok(value);
}

function enumValue(value, keys, path) {
  if (!keys.includes(value)) return invalid(`${path} must be one of ${keys.join(", ")}`, path);
  return ok(value);
}

function plainObject(value, path) {
  if (!isPlainObject(value)) return invalid(`${path} must be a plain object`, path);
  return ok(value);
}

// --- settings shape validation --------------------------------------------------------------

const EDGE_SHAPE = Object.freeze({
  type: { type: "enum", keys: EDGE_TYPES },
  thickness: { type: "number", min: 0, max: 256 },
  color: { type: "color" },
  asset: { type: "asset", nullable: true },
  fit: { type: "enum", keys: EDGE_FITS }
});

function validateEdge(value, path) {
  if (!isPlainObject(value)) return invalid(`${path} must be an Edge`, path);
  for (const [key, child] of Object.entries(value)) {
    if (!hasOwn(EDGE_SHAPE, key)) return invalid(`${path}.${key} is not allowed`, `${path}.${key}`);
    const spec = EDGE_SHAPE[key];
    if (spec.type === "color") {
      const result = validateColorValue(child, `${path}.${key}`);
      if (!result.ok) return result;
    } else if (spec.type === "asset") {
      if (child === null) continue;
      const result = validateAssetRef(child, `${path}.${key}`);
      if (!result.ok) return result;
    } else if (spec.type === "enum") {
      const result = enumValue(child, spec.keys, `${path}.${key}`);
      if (!result.ok) return result;
    } else {
      const result = numberIn(child, spec.min, spec.max, `${path}.${key}`);
      if (!result.ok) return result;
    }
  }
  return ok(value);
}

function validateColorField(value, path) {
  return validateColorValue(value, path);
}

function validateTexture(value, path, { nullableId = true } = {}) {
  if (!isPlainObject(value)) return invalid(`${path} must be a texture object`, path);
  for (const [key, child] of Object.entries(value)) {
    if (!["enabled", "definitionId", "scale", "strength"].includes(key)) {
      return invalid(`${path}.${key} is not allowed`, `${path}.${key}`);
    }
    if (key === "enabled") {
      const result = booleanValue(child, `${path}.enabled`);
      if (!result.ok) return result;
    } else if (key === "definitionId") {
      if (child === null && nullableId) continue;
      if (!isDefinitionId(child)) return invalid(`${path}.definitionId must be a definition id`, `${path}.definitionId`);
    } else {
      const result = numberIn(child, key === "scale" ? 0.05 : 0, key === "scale" ? 20 : 1, `${path}.${key}`);
      if (!result.ok) return result;
    }
  }
  return ok(value);
}

function validateBackgroundValues(value) {
  if (!isPlainObject(value)) return invalid("background must be an object", "background");
  for (const [key, child] of Object.entries(value)) {
    const path = `background.${key}`;
    if (!["definitionId", "color", "live", "texture", "picture", "frame", "lighting"].includes(key)) {
      return invalid(`${path} is not allowed`, path);
    }
    if (key === "definitionId") {
      if (!isDefinitionId(child)) return invalid(`${path} must be a definition id`, path);
    } else if (key === "color") {
      const result = validateColorField(child, path);
      if (!result.ok) return result;
    } else if (key === "live") {
      if (child === null) continue;
      if (!isPlainObject(child)) return invalid(`${path} must be null or an object`, path);
      const source = enumValue(child.source, BACKGROUND_SOURCES, `${path}.source`);
      if (!source.ok) return source;
      const role = enumValue(child.role, ["canvas"], `${path}.role`);
      if (!role.ok) return role;
      if (Object.keys(child).some(entry => !["source", "role"].includes(entry))) {
        return invalid(`${path} has unknown keys`, path);
      }
    } else if (key === "texture") {
      const result = validateTexture(child, path);
      if (!result.ok) return result;
    } else if (key === "picture") {
      const result = validatePicture(child, path);
      if (!result.ok) return result;
    } else if (key === "frame") {
      const result = validateFrame(child, path);
      if (!result.ok) return result;
    } else if (key === "lighting") {
      const result = validateLighting(child, path);
      if (!result.ok) return result;
    }
  }
  return ok(value);
}

function validatePicture(value, path) {
  if (!isPlainObject(value)) return invalid(`${path} must be an object`, path);
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (!["enabled", "asset", "mode", "scale", "crop", "tint", "brightness", "textureOverlay"].includes(key)) {
      return invalid(`${childPath} is not allowed`, childPath);
    }
    if (key === "enabled" || key === "textureOverlay") {
      const result = booleanValue(child, childPath);
      if (!result.ok) return result;
    } else if (key === "asset") {
      if (child === null) continue;
      const result = validateAssetRef(child, childPath);
      if (!result.ok) return result;
    } else if (key === "mode") {
      const result = enumValue(child, PICTURE_MODES, childPath);
      if (!result.ok) return result;
    } else if (key === "scale") {
      const result = numberIn(child, 0.05, 20, childPath);
      if (!result.ok) return result;
    } else if (key === "brightness") {
      const result = numberIn(child, 0, 2, childPath);
      if (!result.ok) return result;
    } else if (key === "crop") {
      if (!isPlainObject(child)) return invalid(`${childPath} must be {x,y}`, childPath);
      for (const axis of ["x", "y"]) {
        const result = numberIn(child[axis], 0, 1, `${childPath}.${axis}`);
        if (!result.ok) return result;
      }
      if (Object.keys(child).some(axis => !["x", "y"].includes(axis))) {
        return invalid(`${childPath} has unknown keys`, childPath);
      }
    } else if (key === "tint") {
      if (child === null) continue;
      const result = validateColorValue(child, childPath);
      if (!result.ok) return result;
    }
  }
  return ok(value);
}

function validateFrame(value, path) {
  if (!isPlainObject(value)) return invalid(`${path} must be an object`, path);
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (!["enabled", "definitionId", "edges", "cornerOwner", "corners"].includes(key)) {
      return invalid(`${childPath} is not allowed`, childPath);
    }
    if (key === "enabled") {
      const result = booleanValue(child, childPath);
      if (!result.ok) return result;
    } else if (key === "definitionId") {
      if (child === null) continue;
      if (!isDefinitionId(child)) return invalid(`${childPath} must be a definition id`, childPath);
    } else if (key === "cornerOwner") {
      const result = enumValue(child, CORNER_OWNERS, childPath);
      if (!result.ok) return result;
    } else if (key === "edges") {
      if (!isPlainObject(child)) return invalid(`${childPath} must contain top/right/bottom/left`, childPath);
      for (const edge of ["top", "right", "bottom", "left"]) {
        if (!hasOwn(child, edge)) continue;
        const result = validateEdge(child[edge], `${childPath}.${edge}`);
        if (!result.ok) return result;
      }
      if (Object.keys(child).some(edge => !["top", "right", "bottom", "left"].includes(edge))) {
        return invalid(`${childPath} has unknown edges`, childPath);
      }
    } else if (key === "corners") {
      if (!isPlainObject(child)) return invalid(`${childPath} must contain tl/tr/bl/br`, childPath);
      for (const corner of ["tl", "tr", "bl", "br"]) {
        if (!hasOwn(child, corner)) continue;
        if (child[corner] === null) continue;
        const result = validateAssetRef(child[corner], `${childPath}.${corner}`);
        if (!result.ok) return result;
      }
      if (Object.keys(child).some(corner => !["tl", "tr", "bl", "br"].includes(corner))) {
        return invalid(`${childPath} has unknown corners`, childPath);
      }
    }
  }
  return ok(value);
}

function validateLighting(value, path) {
  if (!isPlainObject(value)) return invalid(`${path} must be an object`, path);
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (!["enabled", "vignette", "highlight"].includes(key)) {
      return invalid(`${childPath} is not allowed`, childPath);
    }
    if (key === "enabled" || key === "highlight") {
      const result = booleanValue(child, childPath);
      if (!result.ok) return result;
    } else {
      if (!isPlainObject(child)) return invalid(`${childPath} must be an object`, childPath);
      for (const [vKey, vChild] of Object.entries(child)) {
        const vPath = `${childPath}.${vKey}`;
        if (!["color", "strength", "start", "end"].includes(vKey)) {
          return invalid(`${vPath} is not allowed`, vPath);
        }
        if (vKey === "color") {
          const result = validateColorValue(vChild, vPath);
          if (!result.ok) return result;
        } else {
          const result = numberIn(vChild, 0, 1, vPath);
          if (!result.ok) return result;
        }
      }
      if (typeof child.start === "number" && typeof child.end === "number" && child.start >= child.end) {
        return invalid(`${childPath}.start must be less than end`, childPath);
      }
    }
  }
  return ok(value);
}

function validateInterfaceValues(value) {
  if (!isPlainObject(value)) return invalid("interface must be an object", "interface");
  for (const [key, child] of Object.entries(value)) {
    const path = `interface.${key}`;
    if (!["definitionId", "mode", "roles", "semantic", "live"].includes(key)) {
      return invalid(`${path} is not allowed`, path);
    }
    if (key === "definitionId") {
      if (!isDefinitionId(child)) return invalid(`${path} must be a definition id`, path);
    } else if (key === "mode") {
      const result = enumValue(child, INTERFACE_MODES, path);
      if (!result.ok) return result;
    } else if (key === "roles") {
      if (!isPlainObject(child)) return invalid(`${path} must be an object`, path);
      for (const [role, color] of Object.entries(child)) {
        if (!INTERFACE_ROLES.includes(role)) return invalid(`${path}.${role} is not allowed`, `${path}.${role}`);
        const result = validateColorValue(color, `${path}.${role}`);
        if (!result.ok) return result;
      }
    } else if (key === "semantic") {
      if (!isPlainObject(child)) return invalid(`${path} must be an object`, path);
      for (const [role, color] of Object.entries(child)) {
        if (!INTERFACE_SEMANTIC.includes(role)) return invalid(`${path}.${role} is not allowed`, `${path}.${role}`);
        const result = validateColorValue(color, `${path}.${role}`);
        if (!result.ok) return result;
      }
    } else if (key === "live") {
      if (child === null) continue;
      if (!isPlainObject(child)) return invalid(`${path} must be null or an object`, path);
      const source = enumValue(child.source, ["viewer"], `${path}.source`);
      if (!source.ok) return source;
      const surface = enumValue(child.surfaceRole, ["surface"], `${path}.surfaceRole`);
      if (!surface.ok) return surface;
      const accent = enumValue(child.accentRole, ["accent"], `${path}.accentRole`);
      if (!accent.ok) return accent;
      if (Object.keys(child).some(entry => !["source", "surfaceRole", "accentRole"].includes(entry))) {
        return invalid(`${path} has unknown keys`, path);
      }
    }
  }
  return ok(value);
}

function validateNoteValues(value) {
  if (!isPlainObject(value)) return invalid("note must be an object", "note");
  for (const [key, child] of Object.entries(value)) {
    const path = `note.${key}`;
    if (!["rendererId", "autoRenderers", "material", "effects"].includes(key)) {
      return invalid(`${path} is not allowed`, path);
    }
    if (key === "rendererId") {
      if (!isDefinitionId(child)) return invalid(`${path} must be a definition id`, path);
    } else if (key === "autoRenderers") {
      if (!Array.isArray(child) || child.length > LIMITS.autoRenderers) {
        return invalid(`${path} must be an array of at most ${LIMITS.autoRenderers} ids`, path);
      }
      const seen = new Set();
      for (const id of child) {
        if (!isDefinitionId(id)) return invalid(`${path} contains a non-definition id`, path);
        if (seen.has(id)) return invalid(`${path} contains a duplicate id`, path);
        seen.add(id);
      }
    } else if (key === "material") {
      const result = validateNoteMaterial(child, path);
      if (!result.ok) return result;
    } else if (key === "effects") {
      const result = validateNoteEffects(child, path);
      if (!result.ok) return result;
    }
  }
  return ok(value);
}

function validateNoteMaterial(value, path) {
  if (!isPlainObject(value)) return invalid(`${path} must be an object`, path);
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (!["definitionId", "color", "texture", "image", "ink", "font"].includes(key)) {
      return invalid(`${childPath} is not allowed`, childPath);
    }
    if (key === "definitionId" || key === "font") {
      if (key === "font" && !DEFAULT_FONT_KEYS.includes(child)) {
        return invalid(`${childPath} must be a known font`, childPath);
      }
      if (key === "definitionId" && !isDefinitionId(child)) {
        return invalid(`${childPath} must be a definition id`, childPath);
      }
    } else if (key === "color" || key === "ink") {
      const result = validateColorValue(child, childPath);
      if (!result.ok) return result;
    } else if (key === "texture") {
      const result = validateTexture(child, childPath);
      if (!result.ok) return result;
    } else if (key === "image") {
      if (!isPlainObject(child)) return invalid(`${childPath} must be an object`, childPath);
      for (const [iKey, iChild] of Object.entries(child)) {
        const iPath = `${childPath}.${iKey}`;
        if (!["enabled", "asset", "strength"].includes(iKey)) return invalid(`${iPath} is not allowed`, iPath);
        if (iKey === "enabled") {
          const result = booleanValue(iChild, iPath);
          if (!result.ok) return result;
        } else if (iKey === "asset") {
          if (iChild === null) continue;
          const result = validateAssetRef(iChild, iPath);
          if (!result.ok) return result;
        } else {
          const result = numberIn(iChild, 0, 1, iPath);
          if (!result.ok) return result;
        }
      }
    }
  }
  return ok(value);
}

function validateNoteEffects(value, path) {
  if (!isPlainObject(value)) return invalid(`${path} must be an object`, path);
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (!["edge", "tilt", "shadow"].includes(key)) return invalid(`${childPath} is not allowed`, childPath);
    if (!isPlainObject(child)) return invalid(`${childPath} must be an object`, childPath);
    if (key === "edge") {
      for (const [eKey, eChild] of Object.entries(child)) {
        const ePath = `${childPath}.${eKey}`;
        if (!["definitionId", "amount"].includes(eKey)) return invalid(`${ePath} is not allowed`, ePath);
        if (eKey === "definitionId") {
          if (!isDefinitionId(eChild)) return invalid(`${ePath} must be a definition id`, ePath);
        } else {
          const result = numberIn(eChild, 0, 0.2, ePath);
          if (!result.ok) return result;
        }
      }
    } else if (key === "tilt") {
      for (const [tKey, tChild] of Object.entries(child)) {
        const tPath = `${childPath}.${tKey}`;
        if (!["enabled", "seed", "amplitude"].includes(tKey)) return invalid(`${tPath} is not allowed`, tPath);
        if (tKey === "enabled") {
          const result = booleanValue(tChild, tPath);
          if (!result.ok) return result;
        } else if (tKey === "seed") {
          const result = numberIn(tChild, 0, 0xffffffff, tPath, { integer: true });
          if (!result.ok) return result;
        } else {
          const result = numberIn(tChild, 0, 15, tPath);
          if (!result.ok) return result;
        }
      }
    } else {
      for (const [sKey, sChild] of Object.entries(child)) {
        const sPath = `${childPath}.${sKey}`;
        if (sKey !== "definitionId") return invalid(`${sPath} is not allowed`, sPath);
        if (!isDefinitionId(sChild)) return invalid(`${sPath} must be a definition id`, sPath);
      }
    }
  }
  return ok(value);
}

function validateLinkValues(value) {
  if (!isPlainObject(value)) return invalid("link must be an object", "link");
  for (const [key, child] of Object.entries(value)) {
    const path = `link.${key}`;
    if (!["materialId", "thickness", "hang", "color", "secondaryColor", "pattern", "ends"].includes(key)) {
      return invalid(`${path} is not allowed`, path);
    }
    if (key === "materialId") {
      if (!isDefinitionId(child)) return invalid(`${path} must be a definition id`, path);
    } else if (key === "thickness") {
      const result = numberIn(child, 0.8, 5, path);
      if (!result.ok) return result;
    } else if (key === "hang") {
      const result = numberIn(child, 0, 0.25, path);
      if (!result.ok) return result;
    } else if (key === "color" || key === "secondaryColor") {
      const result = validateColorValue(child, path);
      if (!result.ok) return result;
    } else if (key === "pattern") {
      const result = enumValue(child, LINK_PATTERN_KEYS, path);
      if (!result.ok) return result;
    } else if (key === "ends") {
      const result = enumValue(child, LINK_END_KEYS, path);
      if (!result.ok) return result;
    }
  }
  return ok(value);
}

function validatePinValues(value) {
  if (!isPlainObject(value)) return invalid("pin must be an object", "pin");
  for (const [key, child] of Object.entries(value)) {
    const path = `pin.${key}`;
    if (!["definitionId", "playerId"].includes(key)) return invalid(`${path} is not allowed`, path);
    if (key === "definitionId") {
      if (!isDefinitionId(child)) return invalid(`${path} must be a definition id`, path);
    } else if (child !== null && (typeof child !== "string" || child.length > 100)) {
      return invalid(`${path} must be null or a user id`, path);
    }
  }
  return ok(value);
}

function validateStampValues(value) {
  if (!isPlainObject(value)) return invalid("stamp must be an object", "stamp");
  for (const [key, child] of Object.entries(value)) {
    const path = `stamp.${key}`;
    if (!["enabled", "definitionId", "ink", "size"].includes(key)) return invalid(`${path} is not allowed`, path);
    if (key === "enabled") {
      const result = booleanValue(child, path);
      if (!result.ok) return result;
    } else if (key === "definitionId") {
      if (child === null) continue;
      if (!isDefinitionId(child)) return invalid(`${path} must be null or a definition id`, path);
    } else if (key === "ink") {
      const result = validateColorValue(child, path);
      if (!result.ok) return result;
    } else {
      const result = numberIn(child, 8, 512, path);
      if (!result.ok) return result;
    }
  }
  return ok(value);
}

const CATEGORY_VALIDATORS = Object.freeze({
  background: validateBackgroundValues,
  interface: validateInterfaceValues,
  note: validateNoteValues,
  link: validateLinkValues,
  pin: validatePinValues,
  stamp: validateStampValues
});

export function validateCategoryValues(category, value) {
  const validator = CATEGORY_VALIDATORS[category];
  if (!validator) return invalid(`unknown category ${category}`, category);
  return validator(value);
}

/** Viewer aggregate values persisted in the client preference setting. */
export function validateViewerValues(value) {
  if (!isPlainObject(value)) return invalid("viewer must be an object", "viewer");
  for (const [key, child] of Object.entries(value)) {
    const path = `viewer.${key}`;
    if (key === "backgroundMode") {
      const result = enumValue(child, ["follow-shared", "personal"], path);
      if (!result.ok) return result;
    } else if (key === "followGM") {
      const result = booleanValue(child, path);
      if (!result.ok) return result;
    } else if (key === "personalBackground") {
      const result = validateBackgroundValues(child);
      if (!result.ok) return result;
    } else if (key === "interface") {
      const result = validateInterfaceValues(child);
      if (!result.ok) return result;
    } else if (key === "placement") {
      if (!isPlainObject(child)) return invalid(`${path} must be an object`, path);
      for (const [pKey, pChild] of Object.entries(child)) {
        const pPath = `${path}.${pKey}`;
        const categories = { note: "note", link: "link", pin: "pin", stamp: "stamp" };
        if (!hasOwn(categories, pKey)) return invalid(`${pPath} is not allowed`, pPath);
        const result = validateCategoryValues(categories[pKey], pChild);
        if (!result.ok) return result;
      }
    } else {
      return invalid(`${path} is not allowed`, path);
    }
  }
  return ok(value);
}

// --- definition defaults --------------------------------------------------------------------

const DEFAULT_VALIDATORS = Object.freeze({
  texture(value) {
    if (!isPlainObject(value)) return invalid("texture defaults must be an object");
    const asset = validateAssetRef(value.asset, "defaults.asset");
    if (!asset.ok) return asset;
    if (typeof value.tintable !== "boolean") return invalid("defaults.tintable must be boolean");
    if (!isPlainObject(value.tileSize)) return invalid("defaults.tileSize must be {width,height}");
    for (const axis of ["width", "height"]) {
      const result = numberIn(value.tileSize[axis], 1, 4096, `defaults.tileSize.${axis}`);
      if (!result.ok) return result;
    }
    const scale = numberIn(value.scale, 0.05, 20, "defaults.scale");
    if (!scale.ok) return scale;
    const strength = numberIn(value.strength, 0, 1, "defaults.strength");
    if (!strength.ok) return strength;
    return ok(value);
  },
  background(value) { return validateBackgroundValues(value); },
  frame(value) { return validateFrame(value, "defaults"); },
  interface(value) { return validateInterfaceValues(value); },
  "note-renderer"(value) {
    if (!isPlainObject(value) || !isPlainObject(value.sizing)) return invalid("note-renderer defaults.sizing is required");
    const sizing = value.sizing;
    if (!Array.isArray(sizing.widths) || sizing.widths.length < 1 || sizing.widths.length > 8) {
      return invalid("defaults.sizing.widths must have 1..8 entries");
    }
    let previous = 0;
    for (const width of sizing.widths) {
      const result = numberIn(width, 160, 800, "defaults.sizing.widths", { integer: true });
      if (!result.ok) return result;
      if (width <= previous) return invalid("defaults.sizing.widths must increase");
      previous = width;
    }
    const minHeight = numberIn(sizing.minHeight, 80, 1600, "defaults.sizing.minHeight");
    if (!minHeight.ok) return minHeight;
    const padding = numberIn(sizing.padding, 0, 80, "defaults.sizing.padding");
    if (!padding.ok) return padding;
    return ok(value);
  },
  "note-material"(value) { return validateNoteMaterial(value, "defaults"); },
  "note-effect"(value) {
    if (!isPlainObject(value)) return invalid("note-effect defaults must be an object");
    const type = enumValue(value.type, ["edge", "shadow", "tilt"], "defaults.type");
    if (!type.ok) return type;
    if (value.type === "edge") {
      const shape = enumValue(value.shape, ["rectangle", "clipped", "torn"], "defaults.shape");
      if (!shape.ok) return shape;
      if (value.amount !== undefined) {
        const amount = numberIn(value.amount, 0, 0.2, "defaults.amount");
        if (!amount.ok) return amount;
      }
    } else if (value.type === "shadow") {
      if (!Array.isArray(value.layers) || value.layers.length > 4) return invalid("defaults.layers must have at most 4 entries");
      for (const [index, layer] of value.layers.entries()) {
        const path = `defaults.layers[${index}]`;
        if (!isPlainObject(layer)) return invalid(`${path} must be an object`);
        for (const [key, min, max] of [["x", -32, 32], ["y", -32, 32], ["blur", 0, 64], ["spread", -16, 16], ["opacity", 0, 1]]) {
          const result = numberIn(layer[key], min, max, `${path}.${key}`);
          if (!result.ok) return result;
        }
        if (!isHexColor(layer.color)) return invalid(`${path}.color must be a hex colour`);
      }
    } else {
      const amplitude = numberIn(value.amplitude, 0, 15, "defaults.amplitude");
      if (!amplitude.ok) return amplitude;
    }
    return ok(value);
  },
  "link-material"(value) {
    if (!isPlainObject(value)) return invalid("link-material defaults must be an object");
    const base = numberIn(value.base, 0.1, 16, "defaults.base");
    if (!base.ok) return base;
    if (!Array.isArray(value.layers) || value.layers.length > 16) return invalid("defaults.layers must have at most 16 entries");
    for (const [index, layer] of value.layers.entries()) {
      const path = `defaults.layers[${index}]`;
      if (!isPlainObject(layer)) return invalid(`${path} must be an object`);
      if (typeof layer.role !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(layer.role)) return invalid(`${path}.role is invalid`);
      for (const [key, min, max] of [["widthFactor", 0, 8], ["opacity", 0, 1], ["dx", -8, 8], ["dy", -8, 8]]) {
        const result = numberIn(layer[key], min, max, `${path}.${key}`);
        if (!result.ok) return result;
      }
      if (layer.dash !== null && layer.dash !== undefined) {
        if (!Array.isArray(layer.dash) || layer.dash.length > 8) return invalid(`${path}.dash is invalid`);
        for (const dash of layer.dash) {
          if (!isFiniteNumber(dash) || dash <= 0 || dash > 64) return invalid(`${path}.dash entries must be 0..64`);
        }
      }
      if (layer.dashOffset !== undefined) {
        const offset = numberIn(layer.dashOffset, -64, 64, `${path}.dashOffset`);
        if (!offset.ok) return offset;
      }
      const color = enumValue(layer.color, ["primary", "secondary", "highlight", "shadow"], `${path}.color`);
      if (!color.ok) return color;
    }
    return ok(value);
  },
  pin(value) {
    if (!isPlainObject(value)) return invalid("pin defaults must be an object");
    if (!isPlainObject(value.size)) return invalid("defaults.size must be {width,height}");
    for (const axis of ["width", "height"]) {
      const result = numberIn(value.size[axis], 1, 256, `defaults.size.${axis}`);
      if (!result.ok) return result;
    }
    if (!isPlainObject(value.attachment)) return invalid("defaults.attachment must be {x,y}");
    for (const axis of ["x", "y"]) {
      const result = numberIn(value.attachment[axis], 0, 1, `defaults.attachment.${axis}`);
      if (!result.ok) return result;
    }
    if (!isPlainObject(value.artwork)) return invalid("defaults.artwork is required");
    const artwork = value.artwork;
    if (artwork.type === "silhouette") {
      const result = validateAssetRef(artwork.asset, "defaults.artwork.asset");
      if (!result.ok) return result;
    } else if (artwork.type === "layered") {
      if (!Array.isArray(artwork.layers) || artwork.layers.length > 8) return invalid("defaults.artwork.layers must have at most 8 entries");
      for (const [index, layer] of artwork.layers.entries()) {
        const result = validateAssetRef(layer, `defaults.artwork.layers[${index}]`);
        if (!result.ok) return result;
      }
      const mask = validateAssetRef(artwork.playerMask, "defaults.artwork.playerMask");
      if (!mask.ok) return mask;
    } else if (artwork.type === "image") {
      const asset = validateAssetRef(artwork.asset, "defaults.artwork.asset");
      if (!asset.ok) return asset;
      if (typeof artwork.ring !== "boolean") return invalid("defaults.artwork.ring must be boolean");
    } else if (artwork.type === "builtin") {
      const style = enumValue(artwork.style,
        ["default", "enamel", "brass", "iron", "wood", "decorative", "wax"],
        "defaults.artwork.style");
      if (!style.ok) return style;
    } else {
      return invalid("defaults.artwork.type is invalid");
    }
    return ok(value);
  },
  stamp(value) {
    if (!isPlainObject(value)) return invalid("stamp defaults must be an object");
    const asset = validateAssetRef(value.asset, "defaults.asset");
    if (!asset.ok) return asset;
    const ink = validateColorValue(value.ink, "defaults.ink");
    if (!ink.ok) return ink;
    const size = numberIn(value.size, 8, 512, "defaults.size");
    if (!size.ok) return size;
    return ok(value);
  },
  swatch(value) {
    if (!isPlainObject(value)) return invalid("swatch defaults must be an object");
    const color = normalizeHex(value.color);
    if (!color) return invalid("defaults.color must be #rgb or #rrggbb");
    return ok({ ...value, color });
  }
});

/** Validates only the serializable envelope of a definition. */
export function validateDefinition(definition) {
  if (!isPlainObject(definition)) return invalid("definition must be an object");
  if (definition.schemaVersion !== SCHEMA_VERSION) {
    return invalid(`schemaVersion must be ${SCHEMA_VERSION}`, "schemaVersion");
  }
  if (!isDefinitionId(definition.id)) return invalid("id must match the definition id pattern", "id");
  const provider = providerOf(definition.id);
  if (definition.provider !== provider) return invalid("provider must equal the id prefix", "provider");
  if (!KINDS.includes(definition.kind)) return invalid("kind is unknown", "kind");
  if (typeof definition.label !== "string" || !definition.label.trim() || definition.label.length > LIMITS.label) {
    return invalid(`label must be 1..${LIMITS.label} characters`, "label");
  }
  if (definition.labelKey !== null && definition.labelKey !== undefined) {
    if (typeof definition.labelKey !== "string" || definition.labelKey.length > LIMITS.labelKey) {
      return invalid("labelKey must be null or a short string", "labelKey");
    }
  }
  if (definition.preview !== null && definition.preview !== undefined) {
    if (!isPlainObject(definition.preview)) return invalid("preview must be null or an object", "preview");
    const asset = validateAssetRef(definition.preview.asset, "preview.asset");
    if (!asset.ok) return asset;
    if (typeof definition.preview.alt !== "string" || definition.preview.alt.length > LIMITS.previewAlt) {
      return invalid("preview.alt is invalid", "preview.alt");
    }
  }
  if (!isPlainObject(definition.defaults)) return invalid("defaults must be a plain object", "defaults");
  const validated = DEFAULT_VALIDATORS[definition.kind](definition.defaults);
  if (!validated.ok) return validated;
  const clean = {
    schemaVersion: SCHEMA_VERSION,
    id: definition.id,
    provider,
    kind: definition.kind,
    label: definition.label,
    labelKey: definition.labelKey ?? null,
    preview: definition.preview ?? null,
    defaults: cloneJson(definition.defaults)
  };
  return ok(clean);
}

/** True when a definition kind belongs to the requested domain. */
export function kindInDomain(kind, domain) {
  return Boolean(KIND_DOMAINS[kind]?.includes(domain));
}

// --- target descriptors ---------------------------------------------------------------------

const TARGET_FIELDS = Object.freeze({
  viewer: ["kind", "userId"],
  "shared-background": ["kind"],
  "shared-interface": ["kind"],
  "private-background": ["kind", "workspaceId"],
  note: ["kind", "board", "noteId", "workspaceId"],
  "note-link": ["kind", "board", "noteId", "linkId", "workspaceId"],
  "pin-link": ["kind", "board", "linkId", "workspaceId"],
  "anchor-pin": ["kind", "board", "noteId", "anchorId", "workspaceId"],
  "board-pin": ["kind", "board", "pinId", "workspaceId"]
});

export function validateTarget(target, { currentUserId = null } = {}) {
  if (!isPlainObject(target)) return invalid("target must be an object");
  if (!TARGET_KINDS.includes(target.kind)) return invalid("target kind is unknown", "target.kind");
  const allowed = TARGET_FIELDS[target.kind];
  for (const key of Object.keys(target)) {
    if (!allowed.includes(key)) return invalid(`target.${key} is not allowed`, `target.${key}`);
  }
  const idOk = value => isSafeTargetId(value);
  if (target.kind === "viewer") {
    if (!idOk(target.userId)) return invalid("target.userId is required", "target.userId");
    if (currentUserId && target.userId !== currentUserId) {
      return invalid("viewer target belongs to another user", "target.userId");
    }
  }
  if (target.kind === "private-background" && !idOk(target.workspaceId)) {
    return invalid("target.workspaceId is required", "target.workspaceId");
  }
  if (["note", "note-link", "pin-link", "anchor-pin", "board-pin"].includes(target.kind)) {
    if (target.board !== "shared" && target.board !== "private") {
      return invalid("target.board must be shared or private", "target.board");
    }
    if (target.board === "private" && !idOk(target.workspaceId)) {
      return invalid("private targets require workspaceId", "target.workspaceId");
    }
    if (target.board === "shared" && target.workspaceId !== undefined) {
      return invalid("shared targets must not carry workspaceId", "target.workspaceId");
    }
  }
  if (["note", "note-link", "anchor-pin"].includes(target.kind) && !idOk(target.noteId)) {
    return invalid("target.noteId is required", "target.noteId");
  }
  if (target.kind === "note-link" && !idOk(target.linkId)) return invalid("target.linkId is required", "target.linkId");
  if (target.kind === "pin-link" && !idOk(target.linkId)) return invalid("target.linkId is required", "target.linkId");
  if (target.kind === "anchor-pin" && !isSafeAnchorId(target.anchorId)) {
    return invalid("target.anchorId is required", "target.anchorId");
  }
  if (target.kind === "board-pin" && !idOk(target.pinId)) return invalid("target.pinId is required", "target.pinId");
  return ok(cloneJson(target));
}

/** Canonical target string used for matching expected revisions and dedupe. */
export function canonicalTarget(target) {
  return stableStringify(validateTarget(target).value ?? target);
}

// --- envelopes ------------------------------------------------------------------------------

export const EMPTY_ENVELOPE = Object.freeze({
  version: ENVELOPE_VERSION, revision: 0, values: Object.freeze({}), lastWrite: null
});

/**
 * Reads an envelope without writing or migrating it. Unknown future versions
 * survive copies unchanged and resolve with a diagnostic.
 */
export function readEnvelope(raw) {
  if (raw === null || raw === undefined) {
    return { ok: true, envelope: cloneJson(EMPTY_ENVELOPE), absent: true, unknownVersion: false };
  }
  if (!isPlainObject(raw)) return { ok: false, error: mutationError("incompatible", "appearance", "appearance envelope is invalid") };
  if (raw.version !== ENVELOPE_VERSION) {
    return { ok: true, envelope: cloneJson(raw), absent: false, unknownVersion: true };
  }
  if (!isPlainObject(raw.values)) return { ok: false, error: mutationError("incompatible", "appearance.values") };
  if (!Number.isInteger(raw.revision) || raw.revision < 0) {
    return { ok: false, error: mutationError("incompatible", "appearance.revision") };
  }
  if (raw.lastWrite !== null && raw.lastWrite !== undefined) {
    if (!isPlainObject(raw.lastWrite)
        || typeof raw.lastWrite.requestId !== "string"
        || typeof raw.lastWrite.actorId !== "string") {
      return { ok: false, error: mutationError("incompatible", "appearance.lastWrite") };
    }
  }
  return {
    ok: true,
    envelope: {
      version: ENVELOPE_VERSION,
      revision: raw.revision,
      values: cloneJson(raw.values),
      lastWrite: raw.lastWrite ?? null
    },
    absent: false,
    unknownVersion: false
  };
}

/** Validates an envelope for an appearance mutation. Unknown versions reject. */
export function validateEnvelopeForWrite(raw, { allowedCategories = CATEGORY_KEYS } = {}) {
  if (raw === null || raw === undefined) {
    return ok({ version: ENVELOPE_VERSION, revision: 0, values: {}, lastWrite: null });
  }
  if (!isPlainObject(raw)) return invalid("appearance envelope is invalid", "appearance");
  if (raw.version !== ENVELOPE_VERSION) {
    return { ok: false, error: mutationError("unsupported-version", "appearance.version", "unsupported appearance envelope version") };
  }
  const read = readEnvelope(raw);
  if (!read.ok) return read;
  const envelope = read.envelope;
  if (jsonBytes(envelope) > LIMITS.envelopeBytes) return invalid("appearance envelope exceeds 32 KiB", "appearance");
  for (const [key, value] of Object.entries(envelope.values)) {
    if (!allowedCategories.includes(key)) return invalid(`appearance category ${key} is not allowed`, `appearance.values.${key}`);
    const result = validateViewerValuesKey(key, value, allowedCategories);
    if (!result.ok) return result;
  }
  return ok(envelope);
}

function validateViewerValuesKey(key, value, allowedCategories) {
  if (key === "backgroundMode" || key === "followGM" || key === "personalBackground"
      || key === "interface" || key === "placement") {
    return validateViewerValues({ [key]: value });
  }
  const category = key;
  if (!allowedCategories.includes(category)) return invalid(`category ${category} is not allowed`, category);
  return validateCategoryValues(category, value);
}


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
const PIN_SHAPE = Object.freeze({ definitionId: 1, playerId: 1 });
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
    output.push(next);
    collectPaths(child, next, output);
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

export { CATEGORY_KEYS, TARGET_CATEGORIES, TARGET_KINDS };
