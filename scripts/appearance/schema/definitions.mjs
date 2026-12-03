/**
 * Appearance definition schema: kind-specific defaults plus the serializable
 * definition envelope accepted by the registry.
 *
 * Pure and offline. The public façade still exposes validateDefinition and
 * kindInDomain.
 */
import { KIND_DOMAINS, KINDS, LIMITS, SCHEMA_VERSION } from "../types.mjs";
import {
  cloneJson, enumValue, invalid, isDefinitionId, isFiniteNumber, isHexColor, isPlainObject,
  normalizeHex, numberIn, ok, providerOf, validateAssetRef, validateBackgroundValues,
  validateColorValue, validateFrame, validateInterfaceValues, validateNoteMaterial
} from "./values.mjs";

// --- definition defaults --------------------------------------------------------------------

const DEFAULT_VALIDATORS = Object.freeze({
  texture(value) {
    if (!isPlainObject(value)) return invalid("texture defaults must be an object");
    const asset = validateAssetRef(value.asset, "defaults.asset");
    if (!asset.ok) return asset;
    if (typeof value.tintable !== "boolean") return invalid("defaults.tintable must be boolean");
    if (!isPlainObject(value.tileSize)) return invalid("defaults.tileSize must be {width,height}");
    for (const axis of ["width", "height"]) {
      const result = numberIn(value.tileSize[axis], 1, 16384, `defaults.tileSize.${axis}`);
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
