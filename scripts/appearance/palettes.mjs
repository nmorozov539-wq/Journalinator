/**
 * Saved and manual palette data helpers for appearance v1.
 *
 * Automatic scene colour extraction is retired: no pixel sampling, scene
 * image loading, clustering or palette derivation lives in this module.
 * Saving normalises plain data so a stored palette stays independent from
 * any live source object.
 */
import { EXTRACTION_VERSION, PALETTE_VERSION } from "./types.mjs";
import { normalizeHex } from "./schema.mjs";

export const PALETTE_ROLES = Object.freeze(["canvas", "surface", "accent"]);

/**
 * Saved palettes are plain data. Copying detaches the saved colors from the
 * live source object: deleting/changing a scene never mutates a saved palette.
 */
export function copyPalette(palette) {
  if (!palette || typeof palette !== "object") return null;
  const swatches = Array.isArray(palette.swatches)
    ? palette.swatches.map(swatch => ({
      id: swatch.id,
      color: normalizeHex(swatch.color) ?? "#000000",
      weight: typeof swatch.weight === "number" ? swatch.weight : 0
    }))
    : [];
  const roles = {};
  for (const role of PALETTE_ROLES) {
    const hex = normalizeHex(palette.roles?.[role]);
    if (hex) roles[role] = hex;
  }
  return {
    version: PALETTE_VERSION,
    swatches,
    roles,
    source: {
      sceneId: palette.source?.sceneId ?? null,
      sourceKey: palette.source?.sourceKey ?? null
    },
    extractionVersion: palette.extractionVersion ?? EXTRACTION_VERSION
  };
}

export const copyPaletteForStorage = copyPalette;

/** Compares two palette role sets for tests or change detection. */
export function paletteRolesEqual(a, b) {
  return PALETTE_ROLES.every(role => a?.roles?.[role] === b?.roles?.[role]);
}

export { EXTRACTION_VERSION, PALETTE_VERSION };
