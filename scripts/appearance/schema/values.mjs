/**
 * Appearance schema values: shared primitives, colour and asset helpers, and the
 * category/viewer settings validators.
 *
 * Pure and offline: no Foundry globals, no DOM, no I/O. Invalid public mutations
 * are rejected here; legacy normalizers keep their own historical clamping
 * behaviour.
 */
import {
  BACKGROUND_SOURCES, CORNER_OWNERS, DEFAULT_FONT_KEYS, EDGE_FITS, EDGE_TYPES,
  ID_PATTERN, INTERFACE_MODES, INTERFACE_ROLES, INTERFACE_SEMANTIC, LIMITS, LINK_END_KEYS,
  LINK_PATTERN_KEYS, PICTURE_MODES, mutationError
} from "../types.mjs";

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
      const result = numberIn(child, 0.8, 15, path);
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
    if (!["definitionId", "playerId", "color"].includes(key)) return invalid(`${path} is not allowed`, path);
    if (key === "definitionId") {
      if (!isDefinitionId(child)) return invalid(`${path} must be a definition id`, path);
    } else if (key === "color") {
      if (child === null) continue;
      const hex = normalizeHex(child);
      if (!hex) return invalid(`${path} must be null or a hex colour`, path);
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
// Internal helpers shared by the sibling schema modules; not part of the public façade.
export {
  CATEGORY_VALIDATORS, DANGEROUS_KEYS, enumValue, invalid, ok,
  validateBackgroundValues, validateFrame, validateInterfaceValues, validateNoteMaterial
};
