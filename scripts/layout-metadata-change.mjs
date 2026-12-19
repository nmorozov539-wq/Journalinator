/**
 * Conservative fast-path for confirmed shared layout metadata updates.
 *
 * Direct-board reservations, durable clipboard receipts and pin-operation receipts live in
 * nonvisual module flags on the one configured shared layout page. Their publication/removal
 * must not repaint the board or invalidate appearance settings/preload. Only the configured
 * shared layout page during an `update` hook qualifies, and every changed path must stay inside
 * those three flag namespaces (plus matching `_id` and incidental safe `_stats` timestamps).
 * Record payloads stay opaque so large receipts are never walked; mixed system/claim updates,
 * other scopes/modules, malformed or ambiguous shapes and unrelated deletions take the normal
 * refresh path.
 */
import { getContainerIds } from "./store/containers.mjs";

const MODULE_ID = "fvtt-journalinator";
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const METADATA_KEYS = new Set([
  "boardGeometryReservations", "clipboardReceipts", "directPinOperations"
]);
const RESERVATION_FIELDS = new Set([
  "kind", "by", "at", "expires", "members", "operation"
]);
const STATS_FIELDS = new Set(["modifiedTime", "lastModifiedBy"]);
const SAFE_TOKEN_RE = /^[A-Za-z0-9_-]{1,256}$/;
const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeToken(value) {
  return typeof value === "string" && !RESERVED_KEYS.has(value)
    && SAFE_TOKEN_RE.test(value);
}

function objectId(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = typeof value.id === "string" && value.id ? value.id : null;
  const raw = typeof value._id === "string" && value._id ? value._id : null;
  if (id && raw && id !== raw) return null;
  return id ?? raw;
}

function parentIdOf(page) {
  const ids = [];
  for (const parent of [page?.parent, page?.entry]) {
    if (parent === undefined || parent === null) continue;
    const id = objectId(parent);
    if (!id) return null;
    ids.push(id);
  }
  return ids.length && ids.every(id => id === ids[0]) ? ids[0] : null;
}

function isConfiguredSharedLayout(page) {
  if (!page || typeof page !== "object" || Array.isArray(page)) return false;
  if (page.type !== LAYOUT_TYPE) return false;
  const pageId = objectId(page);
  if (!pageId) return false;
  let ids;
  try { ids = getContainerIds(); } catch { return false; }
  if (!ids || typeof ids.shared !== "string" || !ids.shared
      || typeof ids.layoutPage !== "string" || !ids.layoutPage) return false;
  if (pageId !== ids.layoutPage) return false;
  const parentId = parentIdOf(page);
  return !!parentId && parentId === ids.shared;
}

function isOpaqueValue(value) {
  return value !== undefined && typeof value !== "function" && typeof value !== "symbol";
}

function isRecord(value) {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

function metadataPath(metadataKey, segments, value, state) {
  if (!segments.length) return false;
  const last = segments[segments.length - 1];
  if (last.startsWith("-=")) {
    if (segments.length !== 1 || value !== null) return false;
    const id = last.slice(2);
    if (!safeToken(id)) return false;
    state.changed = true;
    return true;
  }
  const [id, ...fields] = segments;
  if (!safeToken(id) || id.startsWith("-=")) return false;
  if (!fields.length) {
    if (!isRecord(value)) return false;
    state.changed = true;
    return true;
  }
  if (fields.some(field => !safeToken(field) || field.startsWith("-="))) return false;
  if (metadataKey === "boardGeometryReservations") {
    if (!RESERVATION_FIELDS.has(fields[0])) return false;
    if (fields.length > 1 && fields[0] !== "members") return false;
  }
  if (fields.length > 16 || !isOpaqueValue(value)) return false;
  state.changed = true;
  return true;
}

function metadataMap(metadataKey, map, state) {
  if (!isPlainObject(map) || Object.keys(map).length === 0) return false;
  for (const [key, value] of Object.entries(map)) {
    if (key.startsWith("-=")) {
      if (!safeToken(key.slice(2)) || value !== null) return false;
      state.changed = true;
      continue;
    }
    if (key.includes(".")) {
      if (!metadataPath(metadataKey, key.split("."), value, state)) return false;
      continue;
    }
    if (!safeToken(key) || !isRecord(value)) return false;
    state.changed = true;
  }
  return true;
}

function modulePath(rest, value, state) {
  const dot = rest.indexOf(".");
  const key = dot === -1 ? rest : rest.slice(0, dot);
  if (!METADATA_KEYS.has(key)) return false;
  return dot === -1
    ? metadataMap(key, value, state)
    : metadataPath(key, rest.slice(dot + 1).split("."), value, state);
}

function nestedModule(module, state) {
  if (!isPlainObject(module) || Object.keys(module).length === 0) return false;
  for (const [key, value] of Object.entries(module)) {
    const dot = key.indexOf(".");
    const metadataKey = dot === -1 ? key : key.slice(0, dot);
    if (!METADATA_KEYS.has(metadataKey)) return false;
    if (dot === -1) {
      if (!metadataMap(metadataKey, value, state)) return false;
    } else if (!metadataPath(metadataKey, key.slice(dot + 1).split("."), value, state)) {
      return false;
    }
  }
  return true;
}

function nestedFlags(flags, state) {
  if (!isPlainObject(flags) || Object.keys(flags).length === 0) return false;
  for (const [key, value] of Object.entries(flags)) {
    if (key === MODULE_ID) {
      if (!nestedModule(value, state)) return false;
    } else if (key.startsWith(`${MODULE_ID}.`)) {
      if (!modulePath(key.slice(MODULE_ID.length + 1), value, state)) return false;
    } else return false;
  }
  return true;
}

function incidentalValue(value) {
  return value === null || typeof value === "string" || typeof value === "number"
    || typeof value === "boolean";
}

function statsObject(stats) {
  if (!isPlainObject(stats) || Object.keys(stats).length === 0) return false;
  return Object.entries(stats).every(([key, value]) =>
    STATS_FIELDS.has(key) && incidentalValue(value));
}

function flatFlags(rest, value, state) {
  if (rest === MODULE_ID) return nestedModule(value, state);
  if (!rest.startsWith(`${MODULE_ID}.`)) return false;
  return modulePath(rest.slice(MODULE_ID.length + 1), value, state);
}

export function isSharedLayoutMetadataChange(page, changes, kind = "update") {
  if (kind !== "update" || !isConfiguredSharedLayout(page)) return false;
  if (!isPlainObject(changes)) return false;
  const entries = Object.entries(changes);
  if (!entries.length) return false;
  const state = { changed: false };
  for (const [key, value] of entries) {
    if (key === "_id") {
      if (typeof value !== "string" || value !== objectId(page)) return false;
      continue;
    }
    if (key === "_stats") {
      if (!statsObject(value)) return false;
      continue;
    }
    if (key === "flags") {
      if (!nestedFlags(value, state)) return false;
      continue;
    }
    if (key.startsWith("_stats.")) {
      if (!STATS_FIELDS.has(key.slice(7)) || !incidentalValue(value)) return false;
      continue;
    }
    if (key.startsWith("flags.")) {
      if (!flatFlags(key.slice("flags.".length), value, state)) return false;
      continue;
    }
    return false;
  }
  return state.changed;
}
