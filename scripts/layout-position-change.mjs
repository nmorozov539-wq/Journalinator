/**
 * Conservative fast-path for confirmed card-only shared layout motion updates.
 *
 * Ordinary relay/direct card drags commit a narrow keyed update on the one configured shared
 * layout page: changed `system.cards.<id>.x`/`.y` axes, a corresponding partial `autoSizeOrigin`
 * and, on the guarded direct path, removal of the operation's own reservation flag (plus
 * incidental `_stats`). Foundry's post-update hook may report only the changed axes and uses a
 * ForcedDeletion operator object for the removed reservation key. Only that exact shape during
 * an `update` hook qualifies. Mixed cards/pins/labels, board transfers (`boardId`/`subBoards`),
 * sizing, appearance, links, membership claim publication, add/delete markers, unknown paths
 * and malformed values fall back to the normal refresh path.
 *
 * Both released (layout beside shared notes) and separate-desk (2a) storage use the existing
 * configured layout identity helpers, so a same-id shadow under the wrong parent never matches.
 */
import { configuredLayoutIdentity } from "./store/desk-binding.mjs";

const MODULE_ID = "fvtt-journalinator";
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const RESERVATION_KEY = "boardGeometryReservations";
const CARD_FIELDS = new Set(["x", "y", "autoSizeOrigin"]);
const STATS_FIELDS = new Set(["modifiedTime", "lastModifiedBy"]);
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const SAFE_RESERVATION_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeCardId(value) {
  return typeof value === "string" && !RESERVED_KEYS.has(value)
    && SAFE_ID_RE.test(value);
}

function safeReservationKey(value) {
  return typeof value === "string" && !RESERVED_KEYS.has(value)
    && SAFE_RESERVATION_KEY_RE.test(value);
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
  const identity = configuredLayoutIdentity();
  if (!identity.ok) return false;
  if (pageId !== identity.layoutId) return false;
  const parentId = parentIdOf(page);
  return !!parentId && parentId === identity.layoutParentId;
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

function originAxes(value) {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (!keys.length || keys.length > 2) return null;
  const axes = new Set();
  for (const key of keys) {
    if ((key !== "x" && key !== "y") || !Number.isFinite(value[key])) return null;
    axes.add(key);
  }
  return axes;
}

function addCardField(state, id, field, value) {
  if (!safeCardId(id) || !CARD_FIELDS.has(field)) return false;
  const fields = state.fields.get(id);
  if (fields?.has(field)) return false;
  if (field === "autoSizeOrigin") {
    const axes = originAxes(value);
    if (!axes) return false;
    state.origins.set(id, axes);
  } else if (!Number.isFinite(value)) return false;
  if (fields) fields.add(field);
  else state.fields.set(id, new Set([field]));
  return true;
}

function cardObject(state, id, value) {
  if (!isPlainObject(value) || Object.keys(value).length === 0) return false;
  for (const [key, raw] of Object.entries(value)) {
    const dot = key.indexOf(".");
    if (dot !== -1) {
      const field = key.slice(0, dot);
      if (key.slice(dot + 1)) return false;
      if (!addCardField(state, id, field, raw)) return false;
    } else if (!addCardField(state, id, key, raw)) {
      return false;
    }
  }
  return true;
}

function cardsMap(state, value) {
  if (!isPlainObject(value) || Object.keys(value).length === 0) return false;
  for (const [key, raw] of Object.entries(value)) {
    if (key.includes(".")) {
      const dot = key.indexOf(".");
      const id = key.slice(0, dot);
      const field = key.slice(dot + 1);
      if (!safeCardId(id) || field.includes(".")) return false;
      if (!addCardField(state, id, field, raw)) return false;
    } else {
      if (!safeCardId(key) || !cardObject(state, key, raw)) return false;
    }
  }
  return true;
}

function systemEntry(state, key, value) {
  if (key === "cards") return cardsMap(state, value);
  if (!key.startsWith("cards.")) return false;
  const rest = key.slice("cards.".length);
  const dot = rest.indexOf(".");
  if (dot === -1) {
    return safeCardId(rest) && cardObject(state, rest, value);
  }
  const id = rest.slice(0, dot);
  const field = rest.slice(dot + 1);
  if (!safeCardId(id) || field.includes(".")) return false;
  return addCardField(state, id, field, value);
}

function systemObject(state, value) {
  if (!isPlainObject(value) || Object.keys(value).length === 0) return false;
  for (const [key, raw] of Object.entries(value)) {
    if (!systemEntry(state, key, raw)) return false;
  }
  return true;
}

/** Genuine installed Foundry ForcedDeletion operator instance, without a meaningful payload. */
function isForcedDeletionInstance(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const operators = globalThis.foundry?.data?.operators;
  const ForcedDeletion = operators?.ForcedDeletion;
  const operatorValue = operators?.OPERATOR_VALUE;
  if (typeof ForcedDeletion !== "function" || typeof operatorValue !== "symbol") return false;
  let genuine = false;
  try {
    genuine = value instanceof ForcedDeletion;
  } catch {
    return false;
  }
  if (!genuine || Object.getPrototypeOf(value) !== ForcedDeletion.prototype) return false;
  let prototypeKeys;
  try {
    prototypeKeys = Reflect.ownKeys(ForcedDeletion.prototype);
  } catch {
    return false;
  }
  if (prototypeKeys.length !== 1 || prototypeKeys[0] !== "constructor") return false;
  if (Object.keys(value).length !== 0) return false;
  let ownKeys;
  try {
    ownKeys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  for (const key of ownKeys) {
    if (key !== operatorValue || value[key] !== undefined) return false;
  }
  return true;
}

/** Harmless reservation-key deletion marker: installed operator instance or exact plain undefined. */
function forcedDeletionRemoval(value) {
  if (isForcedDeletionInstance(value)) return true;
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2) return false;
  for (const key of keys) {
    if (key !== "__$OPERATOR$__" && key !== "value") return false;
  }
  if (!Object.hasOwn(value, "__$OPERATOR$__") || !Object.hasOwn(value, "value")) return false;
  if (value["__$OPERATOR$__"] !== "ForcedDeletion") return false;
  return value.value === undefined;
}

/** Only the guarded commit's own reservation-key removal is benign in a motion update. */
function reservationRemovalKey(key) {
  if (typeof key !== "string" || !key.startsWith("-=")) return false;
  return safeReservationKey(key.slice(2));
}

function reservationRemovalEntry(key, value) {
  if (reservationRemovalKey(key)) return value === null;
  return safeReservationKey(key) && forcedDeletionRemoval(value);
}

function reservationMap(value) {
  if (!isPlainObject(value)) return false;
  // An expanded `.-=key` deletion can arrive as an empty reservation map.
  for (const [key, raw] of Object.entries(value)) {
    if (!reservationRemovalEntry(key, raw)) return false;
  }
  return true;
}

function modulePath(rest, value) {
  const dot = rest.indexOf(".");
  const key = dot === -1 ? rest : rest.slice(0, dot);
  if (key !== RESERVATION_KEY) return false;
  if (dot === -1) return reservationMap(value);
  const tail = rest.slice(dot + 1);
  if (tail.startsWith("-=")) return value === null && safeReservationKey(tail.slice(2));
  return safeReservationKey(tail) && forcedDeletionRemoval(value);
}

function moduleObject(value) {
  if (!isPlainObject(value) || Object.keys(value).length === 0) return false;
  for (const [key, raw] of Object.entries(value)) {
    if (!modulePath(key, raw)) return false;
  }
  return true;
}

function flagsEntry(key, value) {
  if (key === MODULE_ID) return moduleObject(value);
  if (!key.startsWith(`${MODULE_ID}.`)) return false;
  return modulePath(key.slice(MODULE_ID.length + 1), value);
}

function flagsObject(value) {
  if (!isPlainObject(value) || Object.keys(value).length === 0) return false;
  for (const [key, raw] of Object.entries(value)) {
    if (!flagsEntry(key, raw)) return false;
  }
  return true;
}

export function classifySharedLayoutPositionChange(page, changes, kind = "update") {
  if (kind !== "update" || !isConfiguredSharedLayout(page)) return null;
  if (!isPlainObject(changes)) return null;
  const entries = Object.entries(changes);
  if (!entries.length) return null;
  const pageId = objectId(page);
  const state = { fields: new Map(), origins: new Map() };
  for (const [key, value] of entries) {
    if (key === "_id") {
      if (typeof value !== "string" || !pageId || value !== pageId) return null;
      continue;
    }
    if (key === "_stats") {
      if (!statsObject(value)) return null;
      continue;
    }
    if (key.startsWith("_stats.")) {
      if (!STATS_FIELDS.has(key.slice(7)) || !incidentalValue(value)) return null;
      continue;
    }
    if (key === "system") {
      if (!systemObject(state, value)) return null;
      continue;
    }
    if (key.startsWith("system.")) {
      if (!systemEntry(state, key.slice(7), value)) return null;
      continue;
    }
    if (key === "flags") {
      if (!flagsObject(value)) return null;
      continue;
    }
    if (key.startsWith("flags.")) {
      if (!flagsEntry(key.slice("flags.".length), value)) return null;
      continue;
    }
    return null;
  }
  if (!state.fields.size) return null;
  const cardIds = [];
  for (const [id, fields] of state.fields) {
    const axes = new Set();
    for (const field of fields) {
      if (field === "x" || field === "y") axes.add(field);
      else if (field !== "autoSizeOrigin" || !CARD_FIELDS.has(field)) return null;
    }
    // At least one changed position axis is required; a lone origin is not a position update.
    if (!axes.size) return null;
    const origin = state.origins.get(id);
    if (origin) {
      // Partial origins are valid only for the axes this card actually changed.
      for (const axis of origin) if (!axes.has(axis)) return null;
    }
    if (axes.size === 1) {
      // A lone axis without its matching origin is ambiguous (for example an unknown card).
      const axis = axes.has("x") ? "x" : "y";
      if (!origin?.has(axis)) return null;
    }
    cardIds.push(id);
  }
  return { kind: "cards", cardIds };
}

export function isSharedLayoutPositionChange(page, changes, kind = "update") {
  return classifySharedLayoutPositionChange(page, changes, kind) !== null;
}

export function sharedLayoutPositionChangeCardIds(page, changes, kind = "update") {
  return classifySharedLayoutPositionChange(page, changes, kind)?.cardIds ?? null;
}
