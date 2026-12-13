/**
 * Pure selection/normalization for direct-mode shared save claims.
 *
 * Direct saves race without a lease. The losing author's Markdown is kept in the page's
 * `system.saveClaims` field and exposed by the begin/state replies as an array. This module
 * turns that untrusted transport value into a small, stable, newest-first list the recovery
 * UI can reason about. It never writes, never publishes text and never throws.
 *
 * Claim record on the wire (validator rules are deliberately liberal so an older direct
 * editor that only wrote `{requestId, clientSessionId, body, at}` still recovers):
 *
 *   { id, requestId, clientSessionId, sequence, baseRevision, revision, bodyHash,
 *     body, authorId, at, outcome: "saved"|"stale", recoveredAt? }
 */

export const SAVE_CLAIM_LIMIT = 32;
export const SAVE_CLAIM_MAX_LIMIT = 64;
export const SAVE_CLAIM_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const SAVE_CLAIM_BODY_LIMIT = 200000;
export const SAVE_CLAIM_RAW_LIMIT = 512;

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_TEXT = 200;

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function boundedText(value, limit = MAX_TEXT) {
  if (typeof value !== "string" || !value) return null;
  return value.length <= limit ? value : null;
}

/** Small deterministic string hash (FNV-1a), the same family as `noteBodyHash`. */
export function claimHash(value) {
  const text = String(value ?? "");
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function stableClaimId(entry, keyHint = null) {
  const candidate = boundedText(entry.id, 100) ?? boundedText(keyHint, 100);
  if (candidate && SAFE_ID.test(candidate)) return candidate;
  // A transport that predates ids still has enough identity to be stable across reloads.
  const seed = [
    entry.clientSessionId ?? "",
    entry.sequence ?? "",
    entry.baseRevision ?? "",
    entry.revision ?? "",
    entry.bodyHash ?? "",
    entry.authorId ?? "",
    entry.at ?? "",
    entry.body
  ].join("\u0000");
  return `claim-${claimHash(seed)}`;
}

function normalizeOutcome(value) {
  return value === "saved" || value === "stale" ? value : null;
}

function claimsArray(raw) {
  if (Array.isArray(raw)) {
    return raw.slice(0, SAVE_CLAIM_RAW_LIMIT).map(value => ({ value, key: null }));
  }
  if (!isObject(raw)) return [];
  return Object.entries(raw)
    .slice(0, SAVE_CLAIM_RAW_LIMIT)
    .map(([key, value]) => ({ value, key }));
}

function normalizeOne(entry, keyHint) {
  if (!isObject(entry)) return null;
  const body = typeof entry.body === "string" ? entry.body : null;
  if (body === null || body.length === 0 || body.length > SAVE_CLAIM_BODY_LIMIT) return null;
  const at = Number.isFinite(entry.at) && entry.at >= 0 ? entry.at : null;
  if (at === null) return null;

  const recoveredAt = Number.isFinite(entry.recoveredAt) && entry.recoveredAt >= 0
    ? entry.recoveredAt
    : null;
  const normalized = {
    id: stableClaimId(entry, keyHint),
    requestId: boundedText(entry.requestId),
    clientSessionId: boundedText(entry.clientSessionId),
    sequence: nonNegativeInteger(entry.sequence),
    baseRevision: nonNegativeInteger(entry.baseRevision),
    revision: nonNegativeInteger(entry.revision),
    bodyHash: boundedText(entry.bodyHash, 128),
    body,
    authorId: boundedText(entry.authorId),
    at,
    outcome: normalizeOutcome(entry.outcome),
    recoveredAt,
    recovered: recoveredAt !== null
  };
  return normalized;
}

function isNewer(candidate, current) {
  if (candidate.at !== current.at) return candidate.at > current.at;
  const candidateRevision = candidate.revision ?? -1;
  const currentRevision = current.revision ?? -1;
  if (candidateRevision !== currentRevision) return candidateRevision > currentRevision;
  return candidate.id < current.id;
}

/**
 * Normalizes the transport's `saveClaims` value.
 *
 * @param {Array|Object|*} raw Transport array (an id-keyed object from an older page is also read).
 * @param {Object} [options]
 * @param {string|null} [options.currentBody] Skip a claim that is already the visible saved text.
 * @param {number} [options.now] Clock used for TTL; defaults to `Date.now()`.
 * @param {number} [options.ttlMs] Retention window; 0 keeps everything currently sent.
 * @param {number} [options.limit] Maximum returned entries (1..64).
 * @param {boolean} [options.includeRecovered] Include claims already marked recovered.
 * @param {boolean} [options.includeCurrentBody] Keep a claim equal to `currentBody`.
 * @returns {Array<Object>} Stable, deduplicated, newest-first recoverable claims.
 */
export function normalizeSaveClaims(raw, {
  currentBody = null,
  now = Date.now(),
  ttlMs = SAVE_CLAIM_TTL_MS,
  limit = SAVE_CLAIM_LIMIT,
  includeRecovered = false,
  includeCurrentBody = false
} = {}) {
  const entries = [];
  try {
    const clock = Number.isFinite(now) && now >= 0 ? now : Date.now();
    const ttl = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : SAVE_CLAIM_TTL_MS;
    const visibleBody = typeof currentBody === "string" ? currentBody : null;

    for (const { value, key } of claimsArray(raw)) {
      let entry;
      try {
        entry = normalizeOne(value, key);
      } catch {
        entry = null;
      }
      if (!entry) continue;
      if (clock - entry.at > ttl) continue;
      if (!includeRecovered && entry.recovered) continue;
      if (!includeCurrentBody && visibleBody !== null && entry.body === visibleBody) continue;
      entries.push(entry);
    }
  } catch {
    return [];
  }

  // A retried save can produce two ids for the same text. Keep the newest id/body pair,
  // then deduplicate the exact Markdown so the UI never offers the same restore twice.
  const byId = new Map();
  for (const entry of entries) {
    const current = byId.get(entry.id);
    if (!current || isNewer(entry, current)) byId.set(entry.id, entry);
  }
  const byBody = new Map();
  for (const entry of byId.values()) {
    const current = byBody.get(entry.body);
    if (!current || isNewer(entry, current)) byBody.set(entry.body, entry);
  }

  return [...byBody.values()]
    .sort((a, b) => (a.at !== b.at
      ? b.at - a.at
      : (b.revision ?? -1) - (a.revision ?? -1) || a.id.localeCompare(b.id)))
    .slice(0, Number.isInteger(limit)
      ? Math.min(SAVE_CLAIM_MAX_LIMIT, Math.max(1, limit))
      : SAVE_CLAIM_LIMIT);
}

/** Named selection entry point for callers that read the result as a recovery list. */
export function selectRecoverableSaveClaims(raw, options = {}) {
  return normalizeSaveClaims(raw, options);
}

/** Finds one normalized claim by its stable id. */
export function findSaveClaim(claims, id) {
  if (!Array.isArray(claims) || typeof id !== "string") return null;
  return claims.find(claim => claim?.id === id) ?? null;
}
