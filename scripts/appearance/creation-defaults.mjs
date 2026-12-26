/**
 * Writable appearance data for fresh-object creation.
 *
 * Creation defaults come only from the stored viewer placement snapshot. Resolved
 * placement values are display output (renderer objects, effective color strings)
 * and are deliberately neither read nor converted here.
 */
import { cloneJson, validateEnvelopeForWrite } from "./schema.mjs";
import { viewerTarget } from "./target-builders.mjs";

const PLACEMENT_CATEGORIES = new Set(["note", "link", "pin", "stamp"]);
const NOTE_CREATION_CATEGORIES = Object.freeze(["note", "stamp"]);

/** Validate and defensively clone an optional fresh-note appearance envelope. */
export function validatedCreationAppearance(value, {
  allowedCategories = NOTE_CREATION_CATEGORIES
} = {}) {
  if (value === null || value === undefined) return null;
  if (value?.revision !== 0 || value?.lastWrite !== null
      || !value?.values || typeof value.values !== "object"
      || !Object.keys(value.values).some(category => allowedCategories.includes(category))) {
    throw new TypeError("fresh creation requires a revision-zero appearance with a category");
  }
  const result = validateEnvelopeForWrite(value, { allowedCategories });
  if (!result.ok) {
    throw new TypeError(result.error?.message ?? "invalid creation appearance");
  }
  return cloneJson(result.value);
}

/**
 * Pin and thread colours come from live author identity, never stored creation defaults.
 * Existing stored colour fields stay in preferences untouched; only fresh creation payloads
 * omit them so newly placed objects store the author (the server stores createdBy) only.
 */
function stripAuthorColors(category, values) {
  if (!values || typeof values !== "object" || Array.isArray(values)) return values;
  const clean = cloneJson(values);
  if (category === "link") {
    delete clean.color;
    delete clean.secondaryColor;
  } else if (category === "pin") {
    delete clean.color;
    delete clean.playerId;
  }
  return clean;
}

/**
 * Build a revision-zero creation envelope from one explicitly stored placement
 * category. Unset placement produces no creation write; unreadable or invalid
 * stored placement throws so callers cannot mistake corruption for absence.
 * The same helper is reusable for note, link, pin and stamp creation workers.
 */
export function creationAppearanceForPlacement(snapshot, category) {
  if (!PLACEMENT_CATEGORIES.has(category)) {
    throw new TypeError(`unknown creation placement category: ${String(category)}`);
  }
  const values = snapshot?.stored?.placement?.[category];
  if (values === null || values === undefined) return null;
  return validatedCreationAppearance({
    version: 1,
    revision: 0,
    values: { [category]: stripAuthorColors(category, values) },
    lastWrite: null
  }, { allowedCategories: [category] });
}

/** Read the current viewer's stored placement without invoking the resolver. */
export function viewerCreationAppearance(appearance, category, userId) {
  // A missing facade is the supported legacy/no-appearance creation path.
  if (!appearance) return null;
  if (!PLACEMENT_CATEGORIES.has(category)) {
    throw new TypeError(`unknown creation placement category: ${String(category)}`);
  }
  if (typeof userId !== "string" || !userId) {
    throw new TypeError("creation defaults require a viewer user id");
  }
  if (typeof appearance.settings?.read !== "function") {
    throw new TypeError("creation defaults require readable viewer settings");
  }
  const snapshot = appearance.settings.read(viewerTarget(userId));
  return creationAppearanceForPlacement(snapshot, category);
}
