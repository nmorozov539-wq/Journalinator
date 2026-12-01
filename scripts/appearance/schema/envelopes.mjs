/**
 * Appearance envelopes: the empty/absent envelope, read validation that keeps
 * unknown future versions intact, and write validation with version rules.
 *
 * Pure and offline. Unknown stored versions survive reads unchanged and resolve
 * with a diagnostic; unknown versions reject writes.
 */
import { CATEGORY_KEYS, ENVELOPE_VERSION, LIMITS, mutationError } from "../types.mjs";
import {
  cloneJson, invalid, isPlainObject, jsonBytes, ok, validateCategoryValues, validateViewerValues
} from "./values.mjs";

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
