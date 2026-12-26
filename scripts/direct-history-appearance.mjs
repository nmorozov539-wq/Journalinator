/**
 * Appearance-aware helpers for the per-client direct canvas history.
 *
 * Shared appearance targets store one versioned sparse envelope on a single keyed path. The
 * direct history records only the target's visual values (never the page, note text, body
 * revision, timestamps or replay receipts). Replay compares the current visual values of the
 * same target before writing narrow leaf updates, bumps the live envelope revision, clears the
 * receipt and restores inheritance (an empty envelope when values are removed).
 *
 * The recording seam is injected by `direct-history.mjs`, so the pure appearance writers and
 * their offline tests do not import the full direct history stack.
 */
import { canvasHistoryGroup, cloneHistory, sameHistory } from "./canvas-history.mjs";

export const APPEARANCE_CHANGE_KIND = "appearance";

const plainObject = value => !!value && typeof value === "object" && !Array.isArray(value);

/** Normalize a UI gesture/group object or already-resolved group id for history recording. */
export function historyGroupId(group) {
  if (!group) return null;
  if (typeof group === "string") return group;
  if (typeof group === "object") return canvasHistoryGroup(group);
  return null;
}

/**
 * Decode one stored appearance envelope for history comparison/replay.
 * An absent/null envelope reads as empty values; any invalid/unknown envelope is unreadable so
 * history never overwrites data it does not understand.
 */
export function readAppearanceValues(raw) {
  if (raw === null || raw === undefined) {
    return { ok: true, absent: true, values: {}, revision: 0, lastWrite: null };
  }
  if (!plainObject(raw) || raw.version !== 1 || !Number.isInteger(raw.revision)
      || raw.revision < 0 || !plainObject(raw.values)) {
    return { ok: false, absent: false, values: null, revision: null, lastWrite: null };
  }
  const lastWrite = raw.lastWrite ?? null;
  if (lastWrite !== null && (
    !plainObject(lastWrite)
    || typeof lastWrite.requestId !== "string"
    || typeof lastWrite.actorId !== "string"
  )) {
    return { ok: false, absent: false, values: null, revision: null, lastWrite: null };
  }
  return {
    ok: true,
    absent: false,
    values: cloneHistory(raw.values),
    revision: raw.revision,
    lastWrite: lastWrite === null ? null : cloneHistory(lastWrite)
  };
}

/** Build one exact appearance-target history change, or null for an unreadable/no-op write. */
export function appearanceChange({ target, noteId = null, path, beforeEnvelope, afterEnvelope }) {
  if ((target !== "note" && target !== "layout") || typeof path !== "string" || !path) return null;
  const before = readAppearanceValues(beforeEnvelope);
  const after = readAppearanceValues(afterEnvelope);
  if (!before.ok || !after.ok) return null;
  if (sameHistory(before.values, after.values)) return null;
  return {
    target,
    noteId: noteId ?? null,
    path,
    kind: APPEARANCE_CHANGE_KIND,
    before: cloneHistory(before.values),
    after: cloneHistory(after.values)
  };
}

export function isAppearanceChange(item) {
  return item?.kind === APPEARANCE_CHANGE_KIND && typeof item.path === "string";
}

function readPath(system, path) {
  let value = system;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

/**
 * Read-only replay preflight for one appearance change.
 *
 * `done` means the live target already holds the desired visual values (an interrupted replay
 * landed them, or a retry observed its own write). A later conflicting peer value on the same
 * target refuses the whole step instead of overwriting it.
 */
export function checkAppearanceReplay(raw, item, forward) {
  const desired = forward ? item.after : item.before;
  const expected = forward ? item.before : item.after;
  const current = readAppearanceValues(raw);
  if (!current.ok || current.absent) return { ok: false, done: false };
  if (sameHistory(current.values, desired)) return { ok: true, done: true };
  if (sameHistory(current.values, expected)) return { ok: true, done: false };
  return { ok: false, done: false };
}

export function verifyAppearanceReplay(raw, item, forward) {
  const desired = forward ? item.after : item.before;
  const current = readAppearanceValues(raw);
  return current.ok && !current.absent && sameHistory(current.values, desired);
}

function collectAppearanceUpdates(current, desired, base, updates) {
  if (sameHistory(current, desired)) return;
  const currentObject = plainObject(current);
  const desiredObject = plainObject(desired);
  if (!currentObject || !desiredObject) {
    updates[base] = cloneHistory(desired);
    return;
  }
  for (const key of Object.keys(current)) {
    if (!Object.hasOwn(desired, key)) updates[`${base}.-=${key}`] = null;
  }
  for (const key of Object.keys(desired)) {
    const path = `${base}.${key}`;
    if (!Object.hasOwn(current, key)) {
      const value = desired[key];
      if (plainObject(value) && Object.keys(value).length) {
        collectAppearanceUpdates({}, value, path, updates);
      } else updates[path] = cloneHistory(value);
      continue;
    }
    const before = current[key];
    const after = desired[key];
    if (sameHistory(before, after)) continue;
    if (plainObject(before) && plainObject(after)) {
      collectAppearanceUpdates(before, after, path, updates);
    } else updates[path] = cloneHistory(after);
  }
}

/**
 * Translate one recorded appearance delta into narrow dotted Foundry updates for the current
 * envelope. Only changed visual leaves are written; the live revision always increases and any
 * replay receipt is discarded. Never writes a whole page or a whole envelope object.
 */
export function appearanceReplayUpdates(raw, envelopePath, desiredValues) {
  const current = readAppearanceValues(raw);
  if (!current.ok || current.absent || !plainObject(desiredValues)) {
    return { ok: false, changes: {} };
  }
  const changes = {};
  collectAppearanceUpdates(
    current.values, desiredValues, `system.${envelopePath}.values`, changes
  );
  changes[`system.${envelopePath}.revision`] = current.revision + 1;
  if (current.lastWrite !== null) changes[`system.${envelopePath}.lastWrite`] = null;
  return { ok: true, changes };
}

function sharedForPage(page) {
  try {
    const ids = globalThis.game?.settings?.get?.("fvtt-journalinator", "containerIds");
    if (ids?.shared) {
      const shared = globalThis.game?.journal?.get?.(ids.shared) ?? null;
      if (shared?.pages) return shared;
    }
  } catch { /* fall through to the page parent */ }
  const parent = page?.parent;
  if (parent && typeof parent === "object" && parent.pages && parent.id) return parent;
  return null;
}

let recordChanges = null;

/** Installed by `direct-history.mjs`; keeps this module importable without the history stack. */
export function setDirectAppearanceHistoryRecorder(recorder) {
  recordChanges = typeof recorder === "function" ? recorder : null;
}

/**
 * Record one confirmed shared appearance write. Failures/no-ops never reach the stack, and an
 * unavailable direct history (offline unit fixtures without a shared container) is a safe no-op.
 */
export function recordDirectAppearanceWrite({
  page, target, noteId = null, path, before, after, actorId = null, group = null, shared = null
} = {}) {
  if (typeof recordChanges !== "function") return false;
  const change = appearanceChange({ target, noteId, path, beforeEnvelope: before, afterEnvelope: after });
  if (!change) return false;
  const userId = typeof actorId === "string" && actorId
    ? actorId : globalThis.game?.user?.id ?? null;
  if (!userId) return false;
  const container = shared ?? sharedForPage(page);
  if (!container) return false;
  try {
    return recordChanges({ changes: [change], userId, shared: container, group });
  } catch (error) {
    console.error("Journalinator: direct appearance history record failed", error);
    return false;
  }
}
