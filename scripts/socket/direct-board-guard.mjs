/**
 * Cooperative GM-less guard for shared board geometry writes.
 *
 * There is no server compare-and-set and no authoritative writer in direct mode. Board create,
 * move, resize, delete and board-geometry history replay therefore publish one short-lived,
 * uniquely keyed reservation under `flags.fvtt-journalinator.<boardGeometryReservations>` on
 * the shared layout page, then read a fresh authoritative snapshot before entering the mutation.
 *
 * Only the operation's own key is published or released. On simultaneous conflicting claims the
 * lowest key retains its pending claim briefly and re-reads the fresh snapshot; every other
 * contender withdraws immediately and retries after a bounded delay with a fresh preflight so it
 * does not add a claim while another holder is live. Retaining never grants entry: the retainer
 * must still confirm its own live, unexpired claim with no live foreign keys on an updated fresh
 * snapshot before entering. If the other claim is still live, it is respected untouched and the
 * retainer withdraws too. Expired, well-formed foreign keys are removed by exact key path;
 * malformed foreign data is never edited and blocks entry. Bounded retry delays include jitter
 * and leave room for real publish/read/release latency. The guard is a cooperative
 * collision-avoidance mechanism, not a lock server:
 * - a client can stall or crash after its reservation expires; the TTL only bounds obstruction
 *   and cannot stop a stalled writer from still issuing its document update later;
 * - flags are owner-editable world document data, so a malicious or buggy client can ignore the
 *   protocol;
 * - the window between the fresh validation and the document update is not atomic.
 * The guard also never serializes note writes, drag previews or editor saves.
 */

import { MODULE_ID } from "./core.mjs";

export const BOARD_GEOMETRY_RESERVATIONS_KEY = "boardGeometryReservations";
export const BOARD_GEOMETRY_TTL_MS = 12000;
export const BOARD_GEOMETRY_MAX_ATTEMPTS = 4;
export const BOARD_GEOMETRY_HOLD_SETTLE_MS = 1200;
export const BOARD_GEOMETRY_RETRY_DELAYS_MS = Object.freeze([1500, 2000, 2500]);
export const BOARD_GEOMETRY_RETRY_JITTER_MS = 120;

const RESERVATIONS_PREFIX = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}`;
const RESERVATION_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const MAX_RESERVATION_ENTRIES = 64;
const MAX_EXPIRED_CLEANUP = 32;

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); } catch { return null; }
}

function snapshotSystem(system) {
  const source = typeof system?.toObject === "function" ? system.toObject() : system;
  return cloneJson(source ?? {});
}

/** Deep value comparison for plain board plans and snapshots. */
export function sameGuardValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => sameGuardValue(value, right[index]));
  }
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every(key => Object.hasOwn(right, key)
      && sameGuardValue(left[key], right[key]));
}

/**
 * Foundry server time is shared by all clients; fall back to local time only without it. It is
 * used only for reservation expiry, never to choose a lock winner.
 */
export function boardGeometryNow() {
  const serverTime = globalThis.game?.time?.serverTime;
  return Number.isFinite(serverTime) ? serverTime : Date.now();
}

let keySequence = 0;

function randomToken() {
  const bytes = new Uint8Array(12);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  let token = "";
  for (const byte of bytes) token += byte.toString(36).padStart(2, "0");
  return token;
}

function newReservationKey() {
  keySequence = (keySequence + 1) % 1_679_616;
  let base = randomToken().replace(/[^A-Za-z0-9_-]/g, "");
  if (base.length < 8) {
    const fallback = globalThis.foundry?.utils?.randomID;
    const generated = typeof fallback === "function" ? fallback() : "";
    base += String(generated ?? "").replace(/[^A-Za-z0-9_-]/g, "");
  }
  if (base.length < 8) base += `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const suffix = keySequence.toString(36).slice(-6);
  return `${base.slice(0, 48)}${suffix}`.slice(0, 64);
}

function nonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Bounded retry delay for withdrawn contenders. The schedule leaves a window for a live
 * publisher/fresh read/release to finish before preflight retries are exhausted; jitter is
 * bounded and only spaces retries, never grants entry.
 */
export function boardGeometryRetryDelay(attempt = 0, jitter = 0) {
  const index = Math.min(
    BOARD_GEOMETRY_RETRY_DELAYS_MS.length - 1,
    nonNegativeInt(attempt)
  );
  const noise = Number.isFinite(jitter)
    ? Math.min(BOARD_GEOMETRY_RETRY_JITTER_MS, Math.max(0, jitter))
    : 0;
  return BOARD_GEOMETRY_RETRY_DELAYS_MS[index] + noise;
}

function randomRetryJitter() {
  const bytes = new Uint8Array(2);
  let fraction;
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    fraction = (bytes[0] * 256 + bytes[1]) / 65536;
  } else {
    fraction = Math.random();
  }
  return fraction * BOARD_GEOMETRY_RETRY_JITTER_MS;
}

function waitMs(delay) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, delay)));
}

function readReservationRecord(value) {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 3) return null;
  if (!keys.every(key => key === "by" || key === "at" || key === "expires")) return null;
  if (typeof value.by !== "string" || !value.by || value.by.length > 200) return null;
  if (!Number.isFinite(value.at) || !Number.isFinite(value.expires)) return null;
  if (value.expires <= value.at) return null;
  if (value.expires - value.at > BOARD_GEOMETRY_TTL_MS) return null;
  return { by: value.by, at: value.at, expires: value.expires };
}

function reservationsFromFlags(flags) {
  if (!isPlainObject(flags)) return { ok: false, map: null };
  const moduleFlags = flags[MODULE_ID];
  if (moduleFlags === undefined) return { ok: true, map: null };
  if (!isPlainObject(moduleFlags)) return { ok: false, map: null };
  const map = moduleFlags[BOARD_GEOMETRY_RESERVATIONS_KEY];
  if (map === undefined) return { ok: true, map: null };
  if (!isPlainObject(map)) return { ok: false, map: null };
  return { ok: true, map };
}

function inspectReservations(map, ownKey, senderUserId, ownRecord, now) {
  const result = {
    ownConfirmed: false,
    foreignLive: false,
    foreignMalformed: false,
    expiredKeys: [],
    liveKeys: []
  };
  if (!map) return result;
  const entries = Object.entries(map);
  if (entries.length > MAX_RESERVATION_ENTRIES) {
    result.foreignMalformed = true;
    return result;
  }
  for (const [id, value] of entries) {
    const safeKey = RESERVATION_KEY_RE.test(id) && !FORBIDDEN_KEYS.has(id);
    const record = safeKey ? readReservationRecord(value) : null;
    if (ownKey !== null && id === ownKey) {
      if (record && record.expires > now) result.liveKeys.push(id);
      if (record && record.by === senderUserId
          && record.at === ownRecord.at && record.expires === ownRecord.expires
          && record.expires > now) {
        result.ownConfirmed = true;
      }
      continue;
    }
    if (!safeKey || !record) {
      result.foreignMalformed = true;
      continue;
    }
    if (record.expires <= now) {
      if (result.expiredKeys.length < MAX_EXPIRED_CLEANUP) result.expiredKeys.push(id);
    } else {
      result.foreignLive = true;
      result.liveKeys.push(id);
    }
  }
  return result;
}

/** Read a fresh authoritative layout snapshot; writes still target the live embedded page. */
export async function readFreshLayoutSnapshot(shared, liveLayout) {
  const live = shared?.pages?.get?.(liveLayout?.id) ?? null;
  if (!live || (liveLayout?.id && live.id !== liveLayout.id)) {
    return { ok: false, reason: "missing", missing: true };
  }
  const DocumentClass = globalThis.JournalEntryPage;
  const database = DocumentClass?.database;
  if (typeof database?.get !== "function") {
    return {
      ok: true,
      fallback: true,
      missing: false,
      system: snapshotSystem(live.system),
      flags: live.flags === undefined ? {} : cloneJson(live.flags)
    };
  }
  try {
    const pages = await database.get(DocumentClass, {
      parent: shared,
      query: { _id: live.id }
    }, globalThis.game?.user);
    const fresh = Array.from(pages ?? []).find(candidate =>
      (candidate?.id ?? candidate?._id) === live.id);
    if (!fresh) return { ok: false, reason: "missing", missing: true };
    if (live.type && fresh.type && live.type !== fresh.type) {
      return { ok: false, reason: "missing", missing: true };
    }
    return {
      ok: true,
      fallback: false,
      missing: false,
      system: snapshotSystem(fresh.system),
      flags: fresh.flags === undefined ? {} : cloneJson(fresh.flags)
    };
  } catch (error) {
    return { ok: false, reason: "readFailed", error };
  }
}

/** Delete only this operation's exact reservation key. */
export async function releaseBoardGeometryReservation(layout, key) {
  if (!layout || typeof layout.update !== "function"
      || typeof key !== "string" || !RESERVATION_KEY_RE.test(key)
      || FORBIDDEN_KEYS.has(key)) return false;
  try {
    const result = await layout.update({ [`${RESERVATIONS_PREFIX}.-=${key}`]: null });
    return result !== null && result !== false;
  } catch {
    return false;
  }
}

async function cleanupExpiredReservations(layout, keys) {
  const changes = {};
  for (const key of keys) {
    if (typeof key !== "string" || !RESERVATION_KEY_RE.test(key) || FORBIDDEN_KEYS.has(key)) continue;
    changes[`${RESERVATIONS_PREFIX}.-=${key}`] = null;
  }
  if (!Object.keys(changes).length) return;
  try { await layout.update(changes); } catch { /* best-effort bounded cleanup */ }
}

/**
 * Publish this operation's own flag only, then confirm it and absence of foreign live claims on a
 * fresh authoritative snapshot. Retry attempts first read a fresh preflight snapshot and skip
 * publishing while a foreign holder is live, so they do not interrupt that holder. On refusal
 * the own key is released; expired foreign keys are cleaned by exact key path only after this
 * operation's own live claim is confirmed.
 */
export async function acquireBoardGeometryReservation(
  shared, layout, senderUserId, { preflight = false } = {}
) {
  if (!layout || typeof layout.update !== "function") {
    return { ok: false, reason: "missingLayout", retryable: false };
  }
  if (typeof senderUserId !== "string" || !senderUserId) {
    return { ok: false, reason: "missingActor", retryable: false };
  }
  const localContainer = reservationsFromFlags(
    layout.flags === undefined ? {} : layout.flags
  );
  if (!localContainer.ok) {
    return { ok: false, reason: "malformedFlags", retryable: false };
  }
  const key = newReservationKey();
  if (preflight) {
    const preflightFresh = await readFreshLayoutSnapshot(shared, layout);
    if (!preflightFresh.ok) {
      return { ok: false, reason: preflightFresh.reason ?? "freshReadFailed", retryable: false };
    }
    const preflightParsed = reservationsFromFlags(
      preflightFresh.flags === undefined ? {} : preflightFresh.flags
    );
    if (!preflightParsed.ok) {
      return { ok: false, reason: "malformedFlags", retryable: false };
    }
    const preflightInspection = inspectReservations(
      preflightParsed.map, null, senderUserId, null, boardGeometryNow()
    );
    if (preflightInspection.foreignMalformed) {
      return { ok: false, reason: "malformedFlags", retryable: false };
    }
    if (preflightInspection.foreignLive) {
      return { ok: false, reason: "conflict", retryable: true };
    }
  }
  const now = boardGeometryNow();
  const record = { by: senderUserId, at: now, expires: now + BOARD_GEOMETRY_TTL_MS };
  const release = () => releaseBoardGeometryReservation(layout, key);
  const completeLease = async (snapshot, inspection) => {
    if (inspection.expiredKeys.length) {
      await cleanupExpiredReservations(layout, inspection.expiredKeys);
    }
    if (boardGeometryNow() >= record.expires) {
      await release();
      return { ok: false, reason: "reservationExpired", retryable: true };
    }
    return {
      ok: true,
      key,
      releasePath: `${RESERVATIONS_PREFIX}.-=${key}`,
      record,
      fresh: snapshot,
      expires: record.expires
    };
  };
  let published;
  try {
    published = await layout.update({ [`${RESERVATIONS_PREFIX}.${key}`]: record });
  } catch (error) {
    await release();
    throw error;
  }
  if (published === null || published === false) {
    await release();
    return { ok: false, reason: "reservationRejected", retryable: false };
  }
  const fresh = await readFreshLayoutSnapshot(shared, layout);
  if (!fresh.ok) {
    await release();
    return { ok: false, reason: fresh.reason ?? "freshReadFailed", retryable: false };
  }
  const parsed = reservationsFromFlags(fresh.flags === undefined ? {} : fresh.flags);
  if (!parsed.ok) {
    // A malformed container cannot contain a confirmed own key; preserve foreign data untouched.
    return { ok: false, reason: "malformedFlags", retryable: false };
  }
  const inspected = inspectReservations(
    parsed.map, key, senderUserId, record, boardGeometryNow()
  );
  if (inspected.foreignMalformed) {
    await release();
    return { ok: false, reason: "malformedFlags", retryable: false };
  }
  if (!inspected.ownConfirmed) {
    await release();
    return { ok: false, reason: "reservationNotConfirmed", retryable: true };
  }
  if (inspected.foreignLive) {
    const lowestKey = [...inspected.liveKeys].sort()[0];
    if (lowestKey !== key) {
      await release();
      return { ok: false, reason: "conflict", retryable: true };
    }
    // Keep the pending claim briefly without extending its TTL, then re-read for sole
    // confirmed ownership after other contenders have had a chance to withdraw.
    await waitMs(BOARD_GEOMETRY_HOLD_SETTLE_MS);
    const renewed = await readFreshLayoutSnapshot(shared, layout);
    if (!renewed.ok) {
      await release();
      return { ok: false, reason: renewed.reason ?? "freshReadFailed", retryable: false };
    }
    const renewedParsed = reservationsFromFlags(
      renewed.flags === undefined ? {} : renewed.flags
    );
    if (!renewedParsed.ok) {
      return { ok: false, reason: "malformedFlags", retryable: false };
    }
    const reinspected = inspectReservations(
      renewedParsed.map, key, senderUserId, record, boardGeometryNow()
    );
    if (reinspected.foreignMalformed) {
      await release();
      return { ok: false, reason: "malformedFlags", retryable: false };
    }
    if (!reinspected.ownConfirmed) {
      await release();
      return { ok: false, reason: "reservationNotConfirmed", retryable: true };
    }
    if (reinspected.foreignLive) {
      await release();
      return { ok: false, reason: "conflict", retryable: true };
    }
    return completeLease(renewed, reinspected);
  }
  return completeLease(fresh, inspected);
}

/** Bounded contention backoff; jitter only spaces retries before a fresh preflight. */
export async function waitBoardGeometryBackoff(attempt) {
  const delay = boardGeometryRetryDelay(attempt, randomRetryJitter());
  await waitMs(delay);
}

/** True when the fresh flags still carry this operation's exact key. */
export function hasBoardGeometryReservation(flags, key) {
  if (typeof key !== "string" || !RESERVATION_KEY_RE.test(key)) return false;
  const parsed = reservationsFromFlags(flags === undefined ? {} : flags);
  if (!parsed.ok || !parsed.map) return false;
  return Object.hasOwn(parsed.map, key);
}

/** True when every keyed board-patch path has its planned value in the fresh system. */
export function boardPatchPersisted(system, patch) {
  if (!isPlainObject(system) || !isPlainObject(patch)) return false;
  for (const [path, desired] of Object.entries(patch)) {
    const parts = path.split(".");
    if (parts.length === 2 && parts[1].startsWith("-=")) {
      const map = system[parts[0]];
      const id = parts[1].slice(2);
      if (!isPlainObject(map) || Object.hasOwn(map, id)) return false;
      continue;
    }
    let node = system;
    for (const part of parts) {
      if (!isPlainObject(node) || !Object.hasOwn(node, part)) {
        node = undefined;
        break;
      }
      node = node[part];
    }
    if (!sameGuardValue(node, desired)) return false;
  }
  return true;
}

/** Board geometry history replay covers board creation/deletion and x/y/width/height changes. */
export function historyTouchesBoardGeometry(changes) {
  if (!Array.isArray(changes)) return false;
  const geometryFields = new Set(["x", "y", "width", "height"]);
  for (const item of changes) {
    if (!item || item.target !== "layout" || typeof item.path !== "string") continue;
    let path = item.path;
    if (path.startsWith("layout.")) path = path.slice("layout.".length);
    const parts = path.split(".");
    if (parts[0] !== "subBoards") continue;
    if (parts.length <= 2) return true;
    if (parts.length === 3 && geometryFields.has(parts[2])) return true;
  }
  return false;
}
