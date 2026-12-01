/**
 * Shared validation, cloning and patch application for the appearance API.
 *
 * This module is the stable public façade over the ownership-split modules in
 * ./schema/. Everything re-exported here is pure and offline: no Foundry
 * globals, no DOM, no I/O. Invalid public mutations are rejected there; legacy
 * normalizers keep their own historical clamping behaviour.
 */
export {
  cloneJson, deepFreeze, hasOwn, hexToRgb, isDefinitionId, isFiniteNumber,
  isHexColor, isPlainObject, jsonBytes, literalColor, normalizeHex, numberIn, providerOf,
  stableStringify, validateAssetRef, validateCategoryValues, validateColorValue,
  validateViewerValues
} from "./schema/values.mjs";
export { kindInDomain, validateDefinition } from "./schema/definitions.mjs";
export { canonicalTarget, validateTarget } from "./schema/targets.mjs";
export { EMPTY_ENVELOPE, readEnvelope, validateEnvelopeForWrite } from "./schema/envelopes.mjs";
export {
  applyPatchToValues, deepEqual, mergeValues, patchIsNoop, validatePatch
} from "./schema/patches.mjs";
export { CATEGORY_KEYS, TARGET_CATEGORIES, TARGET_KINDS } from "./types.mjs";
