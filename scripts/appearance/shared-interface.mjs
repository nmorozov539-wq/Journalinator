/**
 * Shared interface snapshot publication and reading.
 *
 * This module is pure: Foundry settings access, active-GM checks and authority
 * epochs are injected by the runtime adapter. The snapshot is the only way a
 * player consumes the GM's resolved interface values; nothing here resolves
 * appearance or persists viewer settings.
 */
import { INTERFACE_ROLES, INTERFACE_SEMANTIC } from "./types.mjs";
import { ALPHA_TOKENS, CORE_TOKENS, SURFACE_TOKENS } from "./interface.mjs";
import {
  cloneJson, deepEqual, deepFreeze, isDefinitionId, isHexColor, isPlainObject
} from "./schema.mjs";

export const SHARED_INTERFACE_SNAPSHOT_VERSION = 1;

function safeCall(fn, fallback = null) {
  if (typeof fn !== "function") return fallback;
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * JSON round trip used for publication. Invalid/non-JSON input becomes null so
 * the snapshot is written as a fallback instead of failing publication or
 * persisting executable content. Plain objects are the only usable interface
 * value; arrays, functions and primitives are treated as absent.
 */
function plainInterface(value) {
  try {
    const copy = JSON.parse(JSON.stringify(value));
    return isPlainObject(copy) ? copy : null;
  } catch {
    return null;
  }
}

function completeHexMap(value, keys) {
  return isPlainObject(value) && keys.every(key => isHexColor(value[key]));
}

function completeNumberMap(value, keys) {
  return isPlainObject(value) && keys.every(key => {
    const number = value[key];
    return typeof number === "number" && Number.isFinite(number) && number >= 0 && number <= 1;
  });
}

function validShadow(value) {
  return isPlainObject(value)
    && isHexColor(value.color)
    && typeof value.alpha === "number" && Number.isFinite(value.alpha)
    && value.alpha >= 0 && value.alpha <= 1;
}

function validLive(value) {
  if (value === null) return true;
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value).sort();
  return keys.length === 3
    && keys[0] === "accentRole" && keys[1] === "source" && keys[2] === "surfaceRole"
    && value.source === "viewer"
    && value.surfaceRole === "surface"
    && value.accentRole === "accent";
}

const INTERFACE_KEY_PATTERN = /^[0-9a-f]{16}$/;

function isHashedInterfaceKey(value) {
  return typeof value === "string" && INTERFACE_KEY_PATTERN.test(value);
}

function validInterfaceKey(value) {
  return value === null || isHashedInterfaceKey(value);
}

function validAuthorityEpoch(value) {
  return value === null
    || typeof value === "string"
    || (typeof value === "number" && Number.isFinite(value));
}

/**
 * A published ready value must be a complete resolved interface. Partial or
 * corrupt snapshots become fallbacks rather than reaching renderer code.
 */
function validPublishedInterface(value) {
  if (!isPlainObject(value)
      || !isDefinitionId(value.definitionId)
      || (value.mode !== "light" && value.mode !== "dark")
      || !completeHexMap(value.roles, INTERFACE_ROLES)
      || !completeHexMap(value.semantic, INTERFACE_SEMANTIC)) {
    return false;
  }
  const tokens = value.tokens;
  if (!isPlainObject(tokens)
      || !completeHexMap(tokens, CORE_TOKENS)
      || !completeHexMap(tokens.semantic, INTERFACE_SEMANTIC)
      || !completeHexMap(tokens.surfaceText, SURFACE_TOKENS)
      || !completeHexMap(tokens.surfaceMuted, SURFACE_TOKENS)
      || !completeHexMap(tokens.surfaceBorder, SURFACE_TOKENS)
      || !completeHexMap(tokens.surfaceFocus, SURFACE_TOKENS)
      || !validShadow(tokens.shadow)
      || !validShadow(tokens.backdrop)
      || !completeNumberMap(tokens.alpha, ALPHA_TOKENS)) {
    return false;
  }
  return validLive(value.live);
}

/**
 * Snapshots must carry publisher-shaped, non-secret metadata. Ready snapshots
 * require a stored FNV-1a key; fallback snapshots may still have null.
 */
function validSnapshotMetadata(snapshot) {
  if (!isPlainObject(snapshot)) return false;
  if (snapshot.version !== SHARED_INTERFACE_SNAPSHOT_VERSION) return false;
  if (snapshot.status !== "ready" && snapshot.status !== "fallback") return false;
  if (!Number.isInteger(snapshot.revision) || snapshot.revision < 0) return false;
  if (!isPlainObject(snapshot.source) || snapshot.source.kind !== "shared-interface") return false;
  if (typeof snapshot.publisherId !== "string" || snapshot.publisherId.length === 0) return false;
  if (!validAuthorityEpoch(snapshot.authorityEpoch)) return false;
  return snapshot.status === "ready"
    ? isHashedInterfaceKey(snapshot.interfaceKey)
    : validInterfaceKey(snapshot.interfaceKey);
}

const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const FNV1A_64_MASK = 0xffffffffffffffffn;

/**
 * Deterministic 64-bit FNV-1a hash of a shared-settings/context key. The hash is
 * computed over each UTF-16 code unit's low byte then high byte, which is stable
 * across processes and avoids storing raw palette/context text in the snapshot.
 * Returns 16 lowercase hex characters, or null for non-string/empty input.
 */
export function hashInterfaceKey(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  let hash = FNV1A_64_OFFSET;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    hash ^= BigInt(code & 0xff);
    hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
    hash ^= BigInt((code >>> 8) & 0xff);
    hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Creates the active-GM publisher. Writes serialize through an internal promise
 * tail; authority and the optional verification callback run immediately before
 * the write, and the revision is re-read at that point.
 */
export function createSharedInterfacePublisher({
  isActiveGM = () => false,
  getPublisherId = () => null,
  getAuthorityEpoch = () => null,
  readSnapshot = () => null,
  writeSnapshot = async () => undefined
} = {}) {
  const active = () => safeCall(isActiveGM, false) === true;
  const publisherId = () => safeCall(getPublisherId, null);
  const authorityEpoch = () => safeCall(getAuthorityEpoch, null);
  const read = () => safeCall(readSnapshot, null);

  let tail = Promise.resolve();
  return {
    isActiveGM: active,
    getPublisherId: publisherId,
    getAuthorityEpoch: authorityEpoch,
    readSnapshot: read,
    publish(descriptor = {}) {
      const run = async () => {
        if (!active()) return null;
        if (typeof descriptor.verify === "function" && descriptor.verify() !== true) return null;

        const value = plainInterface(descriptor.interface);
        const status = value ? "ready" : "fallback";
        const interfaceKey = hashInterfaceKey(descriptor.interfaceKey);
        const current = read();
        // Idempotence is about the resolved interface, not the context key:
        // unrelated palette/settings changes must not bump the revision. A
        // malformed current snapshot is repaired instead of being preserved.
        if (current
            && validSnapshotMetadata(current)
            && current.status === status
            && deepEqual(current.interface ?? null, value)) {
          return current;
        }

        // Re-read immediately before writing so concurrent serialized publishes
        // never reuse a stale revision.
        const latest = read();
        const revision = Number.isInteger(latest?.revision) && latest.revision >= 0
          ? latest.revision + 1
          : 1;
        const snapshot = deepFreeze({
          version: SHARED_INTERFACE_SNAPSHOT_VERSION,
          revision,
          source: { kind: "shared-interface" },
          publisherId: publisherId(),
          authorityEpoch: authorityEpoch(),
          status,
          interface: value,
          interfaceKey
        });
        await writeSnapshot(snapshot);
        return snapshot;
      };
      const result = tail.then(run, run);
      tail = result.then(() => undefined, () => undefined);
      return result;
    }
  };
}

/**
 * Reads a published snapshot defensively. Null, non-objects and unknown versions
 * are ignored; a fallback status never yields usable interface values.
 */
export function readPublishedInterface(snapshot) {
  if (!isPlainObject(snapshot)) return null;
  if (snapshot.version !== SHARED_INTERFACE_SNAPSHOT_VERSION) return null;

  const readyRequested = snapshot.status === "ready";
  const value = readyRequested ? plainInterface(snapshot.interface) : null;
  const valid = readyRequested
    && validPublishedInterface(value)
    && validSnapshotMetadata(snapshot);
  const status = valid ? "ready" : "fallback";
  const diagnostics = [];
  if (!valid) {
    if (readyRequested) {
      diagnostics.push({
        code: "invalid-input", path: "/interface",
        message: "published shared interface snapshot is invalid"
      });
    }
    diagnostics.push({
      code: "live-fallback", path: "/interface",
      message: "shared interface snapshot is fallback"
    });
  }
  const revision = Number.isInteger(snapshot.revision) && snapshot.revision >= 0
    ? snapshot.revision
    : null;
  return deepFreeze({
    value: valid ? cloneJson(value) : null,
    revision,
    key: validInterfaceKey(snapshot.interfaceKey) ? snapshot.interfaceKey : null,
    status,
    publisherId: typeof snapshot.publisherId === "string" ? snapshot.publisherId : null,
    authorityEpoch: validAuthorityEpoch(snapshot.authorityEpoch) ? snapshot.authorityEpoch : null,
    diagnostics
  });
}
