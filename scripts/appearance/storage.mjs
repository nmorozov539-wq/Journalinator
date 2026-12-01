/**
 * Pure storage planning for appearance envelopes.
 *
 * The adapters use this module to read snapshots, validate revisions and build
 * the next envelope. It never writes a document or setting; transport and
 * authority checks live in the shared/private/preferences adapters.
 */
import {
  CATEGORY_KEYS, ENVELOPE_VERSION, TARGET_CATEGORIES, mutationError
} from "./types.mjs";
import {
  applyPatchToValues, cloneJson, deepEqual, isPlainObject, patchIsNoop, readEnvelope,
  validateCategoryValues, validateEnvelopeForWrite, validatePatch, validateTarget,
  validateViewerValues
} from "./schema.mjs";

export function rootsForTarget(target) {
  if (target?.kind === "viewer") {
    return ["backgroundMode", "followGM", "personalBackground", "interface", "placement"];
  }
  return [...(TARGET_CATEGORIES[target?.kind] ?? [])];
}

export function allowedCategoriesForTarget(target) {
  if (target?.kind === "viewer") {
    return ["backgroundMode", "followGM", "personalBackground", "interface", "placement"];
  }
  return [...(TARGET_CATEGORIES[target?.kind] ?? [])];
}

/** Reads the target's stored envelope values, preserving an absent marker. */
export function readTargetRaw(target, rawEnvelope) {
  return readEnvelope(rawEnvelope);
}

/** Values visible to one target from an envelope. */
export function selectTargetValues(target, values = {}) {
  if (target?.kind === "viewer") {
    return {
      backgroundMode: values.backgroundMode,
      followGM: values.followGM,
      personalBackground: values.personalBackground,
      interface: values.interface,
      placement: values.placement
    };
  }
  const selected = {};
  for (const key of TARGET_CATEGORIES[target?.kind] ?? []) {
    if (Object.hasOwn(values, key)) selected[key] = values[key];
  }
  return selected;
}

/** Strips undefined so the effective input stays JSON-safe. */
function compact(value) {
  if (!isPlainObject(value)) return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (child !== undefined) result[key] = child;
  }
  return result;
}

/**
 * Validates the values this target would actually consume. A future version or a corrupt
 * category is ignored for rendering rather than thrown from a resolver; the stored document is
 * never rewritten by a read.
 */
function storedValuesProblem(target, values) {
  const selected = selectTargetValues(target, values ?? {});
  if (target.kind === "viewer") {
    const result = validateViewerValues(compact(selected));
    return result.ok ? null : result.error;
  }
  for (const [category, value] of Object.entries(selected)) {
    const result = validateCategoryValues(category, value);
    if (!result.ok) return result.error;
  }
  return null;
}

function legacyInput(legacy) {
  if (!legacy || !isPlainObject(legacy)) return {};
  const effective = {};
  for (const [key, value] of Object.entries(legacy)) effective[key] = cloneJson(value);
  return compact(effective);
}

/**
 * Builds the synchronous read result. `legacy` is a partial projection supplied
 * by the adapter; stored values always win, and the old fields remain untouched.
 */
export function readSettingsSnapshot({ target, rawEnvelope, legacy = null, diagnostics = [] }) {
  // Reads are ingested from callers and are not guaranteed to have gone through `plan`, so
  // validate the target before any keyed lookup. A bad key must not reach a stored map or a
  // prototype; it degrades to an invalid-input diagnostic instead.
  const targetResult = validateTarget(target);
  if (!targetResult.ok) {
    return {
      stored: null,
      effectiveInput: {},
      revision: 0,
      diagnostics: [...diagnostics, { code: "invalid-input", message: targetResult.error.message }]
    };
  }
  const cleanTarget = targetResult.value;
  const read = readTargetRaw(cleanTarget, rawEnvelope);
  if (!read.ok) {
    return {
      stored: null,
      effectiveInput: {},
      revision: 0,
      diagnostics: [...diagnostics, { code: read.error.code === "unsupported-version" ? "unsupported-version" : "invalid-input", message: read.error.message }]
    };
  }
  if (read.unknownVersion) {
    // Future envelopes are preserved in storage but never applied or rewritten by a read.
    return {
      stored: null,
      effectiveInput: legacyInput(legacy),
      revision: 0,
      diagnostics: [...diagnostics, { code: "unsupported-version", message: "unknown appearance envelope version" }]
    };
  }
  const problem = storedValuesProblem(cleanTarget, read.envelope.values);
  if (problem) {
    return {
      stored: null,
      effectiveInput: legacyInput(legacy),
      revision: 0,
      diagnostics: [...diagnostics, {
        code: "invalid-input",
        path: problem.path ?? null,
        message: problem.message ?? "stored appearance values are invalid"
      }]
    };
  }
  const stored = read.absent ? null : cloneJson(selectTargetValues(cleanTarget, read.envelope.values));
  const effective = cloneJson(selectTargetValues(cleanTarget, read.envelope.values));
  if (legacy && isPlainObject(legacy)) {
    for (const [key, value] of Object.entries(legacy)) {
      if (effective[key] === undefined) effective[key] = cloneJson(value);
    }
  }
  return {
    stored,
    effectiveInput: compact(effective),
    revision: read.absent ? 0 : read.envelope.revision,
    diagnostics: [...diagnostics]
  };
}

function flatten(value, base, output) {
  if (value === undefined) return;
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) flatten(child, `${base}/${key}`, output);
    return;
  }
  output.push({ path: base, value });
}

function changesBetween(before, after) {
  const beforeLeaves = new Map();
  const afterLeaves = new Map();
  const beforeList = [];
  const afterList = [];
  flatten(before ?? {}, "", beforeList);
  flatten(after ?? {}, "", afterList);
  for (const entry of beforeList) beforeLeaves.set(entry.path, entry.value);
  for (const entry of afterList) afterLeaves.set(entry.path, entry.value);
  const paths = new Set([...beforeLeaves.keys(), ...afterLeaves.keys()]);
  const changes = [];
  for (const path of [...paths].sort()) {
    const hadBefore = beforeLeaves.has(path);
    const hasAfter = afterLeaves.has(path);
    const beforeValue = beforeLeaves.get(path);
    const afterValue = afterLeaves.get(path);
    if (hasAfter && hadBefore && deepEqual(beforeValue, afterValue)) continue;
    if (!hasAfter && !hadBefore) continue;
    changes.push({
      path,
      before: hadBefore ? beforeValue : null,
      after: hasAfter ? afterValue : null
    });
  }
  return changes;
}

function validateTargetValues(target, values) {
  if (target.kind === "viewer") {
    for (const key of Object.keys(values)) {
      if (!["backgroundMode", "followGM", "personalBackground", "interface", "placement"].includes(key)) {
        return { ok: false, error: mutationError("invalid", key, "unknown viewer category") };
      }
    }
    return { ok: true };
  }
  for (const [key, value] of Object.entries(values)) {
    if (!TARGET_CATEGORIES[target.kind].includes(key)) {
      return { ok: false, error: mutationError("invalid", key, "category is not assigned to this target") };
    }
    const result = validateCategoryValues(key, value);
    if (!result.ok) return result;
  }
  return { ok: true };
}

/**
 * Synchronous validation/permission plan. It intentionally does not acquire a
 * lease and is never trusted by apply.
 */
export function planAppearancePatch({
  target: rawTarget, rawEnvelope = null, patch, expectedRevision = null,
  expectedWorkspaceRevision = null, leasePresent = false, actorId = null,
  aggregateKey = null, allowUnknownVersion = false
}) {
  const targetResult = validateTarget(rawTarget);
  if (!targetResult.ok) {
    return { ok: false, error: targetResult.error, target: rawTarget };
  }
  const target = targetResult.value;
  const read = readTargetRaw(target, rawEnvelope);
  if (!read.ok) {
    return { ok: false, target, error: read.error };
  }
  if (read.unknownVersion && !allowUnknownVersion) {
    return {
      ok: false, target,
      error: mutationError("unsupported-version", "appearance.version", "unsupported appearance envelope version")
    };
  }
  const revision = read.absent || read.unknownVersion ? 0 : read.envelope.revision;
  if (expectedRevision !== null && expectedRevision !== undefined && expectedRevision !== revision) {
    return {
      ok: false, target, expectedRevision, actualRevision: revision,
      error: mutationError("staleRevision", "revision", `expected appearance revision ${expectedRevision}, found ${revision}`)
    };
  }
  const patchResult = validatePatch(patch, { allowedRoots: rootsForTarget(target) });
  if (!patchResult.ok) return { ok: false, target, expectedRevision, error: patchResult.error };
  const beforeValues = read.absent ? {} : cloneJson(read.envelope.values);
  const afterValues = applyPatchToValues(beforeValues, patchResult.value);
  const targetValidation = validateTargetValues(target, target.kind === "viewer" ? afterValues : selectTargetValues(target, afterValues));
  if (!targetValidation.ok) {
    return { ok: false, target, expectedRevision, error: targetValidation.error };
  }
  const changed = !deepEqual(beforeValues, afterValues);
  const changes = changesBetween(
    selectTargetValues(target, beforeValues),
    selectTargetValues(target, afterValues)
  );
  return {
    ok: true,
    target,
    changes,
    changed,
    noop: !changed,
    revision,
    nextRevision: changed ? revision + 1 : revision,
    beforeValues,
    afterValues,
    expectedRevision,
    expectedWorkspaceRevision,
    leasePresent: Boolean(leasePresent),
    actorId,
    aggregateKey,
    diagnostics: []
  };
}

export function nextEnvelopeFromPlan(plan, { requestId, actorId }) {
  if (!plan?.ok) throw new TypeError("cannot build an envelope from an invalid plan");
  if (!plan.changed) return {
    version: ENVELOPE_VERSION,
    revision: plan.revision,
    values: cloneJson(plan.beforeValues),
    lastWrite: null
  };
  return {
    version: ENVELOPE_VERSION,
    revision: plan.revision + 1,
    values: cloneJson(plan.afterValues),
    lastWrite: { requestId: String(requestId), actorId: String(actorId ?? "") }
  };
}

/** Idempotency: only the most recent confirmed request may replay without increment. */
export function recentRequestReplay(rawEnvelope, requestId) {
  const read = readEnvelope(rawEnvelope);
  if (!read.ok || read.unknownVersion) return null;
  if (read.envelope.lastWrite?.requestId === requestId) return read.envelope;
  return null;
}

/** Validates an envelope loaded from any document/setting before exposing it. */
export function validateStoredEnvelope(rawEnvelope, { allowedCategories = CATEGORY_KEYS } = {}) {
  return validateEnvelopeForWrite(rawEnvelope, { allowedCategories });
}

export function noopPatch(values, patch) {
  return patchIsNoop(values ?? {}, patch ?? {});
}
