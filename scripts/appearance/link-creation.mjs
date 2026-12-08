/** Keep the existing pen's visible style and the canonical future-link default in sync. */
import { normalizePen } from "../link-pen.mjs";
import { DEFAULT_NEW_LINK_COLOR } from "../link-colors.mjs";
import { validatedCreationAppearance } from "./creation-defaults.mjs";

const pending = new Map();
const literal = value => ({ type: "literal", value });

/** Writable LinkSettings matching the legacy pen preview's palette-slot choices. */
export function linkValuesFromPen(pen, palette = {}, dyeFallbacks = []) {
  const style = normalizePen(pen).current;
  const primarySlot = style.color || "link1";
  const secondarySlot = style.secondaryColor || "link2";
  return {
    materialId: style.material === "double" ? "journalinator:link-double" : "journalinator:link-linen",
    thickness: style.thickness,
    hang: style.slack,
    color: literal(style.color ? palette[primarySlot] ?? dyeFallbacks[0] ?? DEFAULT_NEW_LINK_COLOR : DEFAULT_NEW_LINK_COLOR),
    secondaryColor: literal(palette[secondarySlot] ?? dyeFallbacks[1] ?? "#c7a45e"),
    pattern: style.pattern,
    ends: style.ends
  };
}

function storedLink(appearance, userId) {
  const target = { kind: "viewer", userId };
  const snapshot = appearance.settings.read(target);
  return { target, snapshot, value: snapshot?.stored?.placement?.link };
}

/**
 * Serialize pen writes so slider changes cannot race the viewer revision. A rejected
 * write remains visible to the next creation call instead of silently using an old look.
 */
export function persistLinkPenDefault(appearance, userId, pen, palette = {}, dyeFallbacks = []) {
  const values = linkValuesFromPen(pen, palette, dyeFallbacks);
  const prior = pending.get(userId);
  const task = Promise.resolve(prior).catch(() => {}).then(async () => {
    const { target, snapshot } = storedLink(appearance, userId);
    const revision = snapshot?.revision;
    if (!Number.isInteger(revision) || revision < 0) {
      throw new Error("unreadable link creation default revision");
    }
    const result = await appearance.settings.apply({
      target, expectedRevision: revision,
      patch: { set: { placement: { link: values } }, unset: [] }
    });
    if (result?.ok !== true) throw new Error(`link creation default write failed: ${result?.reason ?? "unknown"}`);
    return result;
  });
  pending.set(userId, task);
  task.catch(() => {});
  return task;
}

/** Seed placement from the pen only when the viewer has no explicit link default. */
export async function ensureLinkPenDefault(appearance, userId, pen, palette = {}, dyeFallbacks = []) {
  let priorFailed = false;
  try {
    await pending.get(userId);
  } catch {
    // A prior pen write can fail because the client setting was briefly unavailable.
    // Retry the current pen rather than leaving every later creation poisoned.
    priorFailed = true;
  }
  const { value } = storedLink(appearance, userId);
  const followsBase = !normalizePen(pen).current.color;
  const oldBase = palette.link1 ?? dyeFallbacks[0] ?? '#b85d4d';
  const outdatedBase = followsBase && value?.color?.type === 'literal'
    && value.color.value?.toLowerCase() === oldBase.toLowerCase();
  const outdatedThickness = value?.thickness === 3 && normalizePen(pen).current.thickness === 7;
  if (!priorFailed && (outdatedBase || outdatedThickness)) {
    const task = Promise.resolve(pending.get(userId)).then(async () => {
      const current = storedLink(appearance, userId);
      const result = await appearance.settings.apply({
        target: current.target, expectedRevision: current.snapshot.revision,
        patch: { set: { placement: { link: {
          ...current.value,
          ...(outdatedBase ? { color: literal(DEFAULT_NEW_LINK_COLOR) } : {}),
          ...(outdatedThickness ? { thickness: 7 } : {})
        } } }, unset: [] }
      });
      if (result?.ok !== true) throw new Error(`link default dye update failed: ${result?.reason ?? 'unknown'}`);
      return result;
    });
    pending.set(userId, task);task.catch(() => {});
    return task;
  }
  if (!priorFailed && value !== undefined && value !== null && !outdatedBase && !outdatedThickness) return null;
  return persistLinkPenDefault(appearance, userId, pen, palette, dyeFallbacks);
}

/** Wait for all prior local pen changes before reading placement for creation. */
export async function waitForLinkPenDefault(userId) {
  let current;
  do {
    current = pending.get(userId);
    await current;
  } while (current !== pending.get(userId));
}

/** Tests may isolate users without retaining queue state. */
export function clearLinkPenDefaultQueue(userId) {
  pending.delete(userId);
}

/** Validate the projected shape with the same write contract used by creation. */
export function linkCreationEnvelopeFromPen(pen, palette = {}, dyeFallbacks = []) {
  return validatedCreationAppearance({
    version: 1, revision: 0,
    values: { link: linkValuesFromPen(pen, palette, dyeFallbacks) },
    lastWrite: null
  }, { allowedCategories: ["link"] });
}
