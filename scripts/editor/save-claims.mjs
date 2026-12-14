/**
 * Pure selection, normalization and retention for direct-mode shared save claims.
 *
 * Direct saves race without a lease. The page keeps recovery evidence in `system.saveClaims`:
 *
 * - one replaceable routine claim per editor session for the latest successful save;
 * - one unique, explicitly unresolved claim per stale/rejected attempt.
 *
 * A later successful save from a session replaces only that session's routine claim. It never
 * replaces an unresolved conflict. Claims additionally carry a durable resolution
 * (`resolvedAt`, `resolvedBy`, `resolution`) so a restored/dismissed/saved-as-note claim is not
 * offered again after reload.
 *
 * This module turns that untrusted transport value into a small, stable, newest-first list the
 * recovery UI can reason about. It never writes and never throws. It also owns the bounded
 * retention plan used by the direct save path: count, age and byte budgets per page, with
 * unresolved claims protected from ordinary pruning.
 *
 * Claim record on the wire (validator rules are deliberately liberal so an older direct editor
 * that only wrote `{requestId, clientSessionId, body, at}` still recovers):
 *
 *   { id, requestId, clientSessionId, sequence, baseRevision, revision, bodyHash, body,
 *     authorId, at, outcome: "saved"|"stale", routine?, bodyBytes?, unresolved?,
 *     resolvedAt?, resolvedBy?, resolution?: "restored"|"dismissed"|"savedAsNote",
 *     recoveredAt? }
 */

export const SAVE_CLAIM_LIMIT = 32;
export const SAVE_CLAIM_MAX_LIMIT = 64;
export const SAVE_CLAIM_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Default per-page storage budget for recovery claims. One megabyte of serialized claims. */
export const SAVE_CLAIM_BYTE_BUDGET = 1024 * 1024;
export const SAVE_CLAIM_BODY_LIMIT = 200000;
export const SAVE_CLAIM_RAW_LIMIT = 512;
export const SAVE_CLAIM_RESOLUTIONS = Object.freeze(["restored", "dismissed", "savedAsNote"]);

export const SAFE_CLAIM_ID = /^[A-Za-z0-9_-]{1,100}$/;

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

/** UTF-8 byte length used by both the budget and the stored `bodyBytes` marker. */
export function claimByteSize(value) {
  try {
    const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    if (typeof globalThis.TextEncoder === "function") {
      return new globalThis.TextEncoder().encode(text).length;
    }
    return text.length;
  } catch {
    return 0;
  }
}

/** Serialized size of the id-keyed claim object as Foundry stores it. */
export function claimStoreByteSize(store) {
  if (!isObject(store)) return 0;
  return claimByteSize(store);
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
  if (candidate && SAFE_CLAIM_ID.test(candidate)) return candidate;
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

/** One of the durable resolution values, or "" when the claim is still open. */
export function normalizeClaimResolution(value) {
  return typeof value === "string" && SAVE_CLAIM_RESOLUTIONS.includes(value) ? value : "";
}

/**
 * True when a claim has been handled durably. `recoveredAt` is the pre-contract marker still
 * written by older builds; it is read as a resolved claim so an old record cannot be offered
 * again after reload.
 */
export function isResolvedSaveClaim(value) {
  if (!isObject(value)) return false;
  if (Number.isFinite(value.resolvedAt) && value.resolvedAt >= 0) return true;
  if (normalizeClaimResolution(value.resolution)) return true;
  if (Number.isFinite(value.recoveredAt) && value.recoveredAt >= 0) return true;
  return false;
}

/**
 * True for an unresolved conflict. Older records predate the explicit `unresolved` marker, so a
 * stale outcome is read as unresolved unless it also carries a durable resolution. This keeps an
 * old conflict protected from budget pruning and visible as unresolved in normalized output.
 */
export function isUnresolvedSaveClaim(value) {
  if (!isObject(value) || isResolvedSaveClaim(value)) return false;
  return value.unresolved === true || value.outcome === "stale";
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

/**
 * A claim object keyed by its canonical id is authoritative. An older session-keyed pointer whose
 * `id` names another stored entry is a duplicate and can be dropped. A record whose named twin is
 * absent is kept: it is still the only copy of that body.
 */
export function isSaveClaimAlias(key, value, current) {
  if (!isObject(value)) return false;
  const rawId = typeof value.id === "string" && SAFE_CLAIM_ID.test(value.id) ? value.id : null;
  const id = rawId ?? key;
  if (!id || id === key) return false;
  const twin = isObject(current) ? current[id] : null;
  return isObject(twin) && !Array.isArray(twin);
}

/**
 * Normalizes one claim record. Returns null for malformed entries (no body/time) rather than
 * inventing text. The exact Markdown is preserved byte-for-byte.
 */
export function normalizeSaveClaimRecord(entry, keyHint = null) {
  if (!isObject(entry)) return null;
  const body = typeof entry.body === "string" ? entry.body : null;
  if (body === null || body.length === 0 || body.length > SAVE_CLAIM_BODY_LIMIT) return null;
  const at = Number.isFinite(entry.at) && entry.at >= 0 ? entry.at : null;
  if (at === null) return null;

  const authorId = boundedText(entry.authorId) ?? "";
  const legacyRecoveredAt = Number.isFinite(entry.recoveredAt) && entry.recoveredAt >= 0
    ? entry.recoveredAt
    : null;
  const explicitResolvedAt = Number.isFinite(entry.resolvedAt) && entry.resolvedAt >= 0
    ? entry.resolvedAt
    : null;
  const resolvedAt = explicitResolvedAt ?? legacyRecoveredAt;
  const resolution = normalizeClaimResolution(entry.resolution)
    ?? "";
  const normalized = {
    id: stableClaimId(entry, keyHint),
    requestId: boundedText(entry.requestId),
    clientSessionId: boundedText(entry.clientSessionId),
    sequence: nonNegativeInteger(entry.sequence),
    baseRevision: nonNegativeInteger(entry.baseRevision),
    revision: nonNegativeInteger(entry.revision),
    bodyHash: boundedText(entry.bodyHash, 128),
    body,
    bodyBytes: claimByteSize(body),
    authorId,
    // Normalized convenience alias; the stored/wire field remains `authorId`.
    author: authorId,
    at,
    outcome: normalizeOutcome(entry.outcome),
    routine: entry.routine === true,
    resolvedAt,
    resolvedBy: boundedText(entry.resolvedBy) ?? "",
    resolution: resolution || (legacyRecoveredAt !== null ? "restored" : ""),
    resolved: resolvedAt !== null || !!resolution,
    // A stale outcome from an older build is still an unresolved conflict. A resolved claim is
    // never offered as unresolved, even if an old record still says so.
    unresolved: (entry.unresolved === true || entry.outcome === "stale")
      && resolvedAt === null
      && !resolution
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
 * Normalizes every readable claim on a page, including resolved claims and routine claims.
 * Used by `begin`/`state` replies so callers can see the complete durable state; recovery
 * selection uses `normalizeSaveClaims`, which excludes resolved claims by default.
 */
export function normalizeSaveClaimStore(raw) {
  const store = isObject(raw) ? raw : null;
  const byId = new Map();
  for (const { value, key } of claimsArray(raw)) {
    if (store && typeof key === "string" && isSaveClaimAlias(key, value, store)) continue;
    let entry;
    try {
      entry = normalizeSaveClaimRecord(value, key);
    } catch {
      entry = null;
    }
    if (!entry) continue;
    const current = byId.get(entry.id);
    // The entry stored under its own id is canonical; a legacy pointer never replaces it.
    if (!current || key === entry.id || isNewer(entry, current)) byId.set(entry.id, entry);
  }
  return [...byId.values()]
    .sort((a, b) => b.at - a.at || (b.revision ?? -1) - (a.revision ?? -1)
      || a.id.localeCompare(b.id))
    .map(record => ({ ...record }));
}

/**
 * Normalizes the transport's `saveClaims` value for recovery selection.
 *
 * @param {Array|Object|*} raw Transport array (an id-keyed object from an older page is also read).
 * @param {Object} [options]
 * @param {string|null} [options.currentBody] Skip a claim that is already the visible saved text.
 * @param {number} [options.now] Clock used for TTL; defaults to `Date.now()`.
 * @param {number} [options.ttlMs] Retention window for non-unresolved claims; 0 keeps everything.
 * @param {number} [options.limit] Maximum returned entries (1..64).
 * @param {boolean} [options.includeResolved] Include claims already resolved.
 * @param {boolean} [options.includeRecovered] Legacy name for `includeResolved`.
 * @param {boolean} [options.includeCurrentBody] Keep a claim equal to `currentBody`.
 * @returns {Array<Object>} Stable, deduplicated, newest-first recoverable claims.
 */
export function normalizeSaveClaims(raw, {
  currentBody = null,
  now = Date.now(),
  ttlMs = SAVE_CLAIM_TTL_MS,
  limit = SAVE_CLAIM_LIMIT,
  includeResolved = false,
  includeRecovered = false,
  includeCurrentBody = false
} = {}) {
  const entries = [];
  try {
    const clock = Number.isFinite(now) && now >= 0 ? now : Date.now();
    const ttl = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : SAVE_CLAIM_TTL_MS;
    const visibleBody = typeof currentBody === "string" ? currentBody : null;
    const keepResolved = includeResolved === true || includeRecovered === true;
    const store = isObject(raw) ? raw : null;

    for (const { value, key } of claimsArray(raw)) {
      if (store && typeof key === "string" && isSaveClaimAlias(key, value, store)) continue;
      let entry;
      try {
        entry = normalizeSaveClaimRecord(value, key);
      } catch {
        entry = null;
      }
      if (!entry) continue;
      // Age bounds recovery selection. Storage retention protects unresolved conflicts from
      // budget pruning, but a claim older than the shared retention window is not offered.
      if (clock - entry.at > ttl) continue;
      if (!keepResolved && entry.resolved) continue;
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

/** Storage/overflow status for one page's claim object. Reported, never enforced by deletion. */
export function saveClaimBudgetStatus(raw, {
  now = Date.now(),
  ttlMs = SAVE_CLAIM_TTL_MS,
  maxClaims = SAVE_CLAIM_LIMIT,
  byteBudget = SAVE_CLAIM_BYTE_BUDGET
} = {}) {
  const store = isObject(raw) ? raw : {};
  const entries = [];
  for (const { value, key } of claimsArray(store)) {
    if (typeof key === "string" && isSaveClaimAlias(key, value, store)) continue;
    let entry;
    try {
      entry = normalizeSaveClaimRecord(value, key);
    } catch {
      entry = null;
    }
    if (entry) entries.push({ key, entry });
  }
  const unresolved = entries.filter(({ entry }) => entry.unresolved);
  const unresolvedStore = Object.fromEntries(unresolved.map(({ key, entry }) => [key, entry]));
  const bytes = claimStoreByteSize(store);
  const unresolvedBytes = claimStoreByteSize(unresolvedStore);
  const claimCount = entries.length;
  const expiredCount = entries.filter(({ entry }) => !isUnresolvedSaveClaim(entry)
    && Number.isFinite(now) && now - entry.at > Math.max(0, ttlMs)).length;
  const overBytes = bytes > byteBudget;
  const overCount = claimCount > maxClaims;
  return {
    bytes,
    byteBudget,
    maxClaims,
    ttlMs,
    claimCount,
    unresolvedCount: unresolved.length,
    unresolvedBytes,
    expiredCount,
    overflow: overBytes,
    countOverflow: overCount,
    unresolvedOverflow: overBytes && unresolvedBytes > byteBudget,
    reason: overBytes ? "bytes" : (overCount ? "count" : null)
  };
}

function validStoreEntries(source) {
  const entries = new Map();
  const remove = new Set();
  for (const [key, value] of Object.entries(isObject(source) ? source : {})) {
    if (!SAFE_CLAIM_ID.test(key) || !isObject(value)) {
      remove.add(key);
      continue;
    }
    if (isSaveClaimAlias(key, value, source)) {
      remove.add(key);
      continue;
    }
    entries.set(key, value);
  }
  return { entries, remove };
}

function projectedStore(entries, remove) {
  const store = {};
  for (const [key, value] of entries) {
    if (!remove.has(key)) store[key] = value;
  }
  return store;
}

/**
 * Plans the bounded retention write for one page claim object.
 *
 * - Malformed entries and duplicated session pointers are removed.
 * - A successful save replaces the same session's previous routine claim. Unresolved claims are
 *   never replaced or pruned by that shortcut.
 * - Expired non-unresolved claims are removed.
 * - If count or byte budgets are exceeded, resolved claims are pruned first, then routine claims,
 *   then other legacy saved claims, oldest first.
 * - The newly written claim is always retained, even when it alone (or unresolved claims alone)
 *   exceeds a budget; the returned status reports the overflow instead of deleting the only copy.
 *
 * @param {Object|*} current The page's current id-keyed claim object.
 * @param {Object} options
 * @param {string} options.newKey Canonical key of the claim being written.
 * @param {Object} options.newClaim The claim record being written.
 * @param {number} [options.now]
 * @param {number} [options.ttlMs]
 * @param {number} [options.maxClaims]
 * @param {number} [options.byteBudget]
 * @returns {{remove: string[], keep: string[], status: Object, overflow: Object|null}}
 */
export function planSaveClaimRetention(current, {
  newKey,
  newClaim,
  now = Date.now(),
  ttlMs = SAVE_CLAIM_TTL_MS,
  maxClaims = SAVE_CLAIM_LIMIT,
  byteBudget = SAVE_CLAIM_BYTE_BUDGET
} = {}) {
  const clock = Number.isFinite(now) && now >= 0 ? now : Date.now();
  const max = Number.isInteger(maxClaims) && maxClaims > 0 ? maxClaims : SAVE_CLAIM_LIMIT;
  const ttl = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : SAVE_CLAIM_TTL_MS;
  const budget = Number.isFinite(byteBudget) && byteBudget >= 0
    ? byteBudget
    : SAVE_CLAIM_BYTE_BUDGET;
  const { entries, remove } = validStoreEntries(current);
  if (typeof newKey === "string" && SAFE_CLAIM_ID.test(newKey)) {
    entries.set(newKey, newClaim);
  }

  // Unresolved conflicts are protected from every ordinary bound.
  const keep = new Set();
  if (typeof newKey === "string") keep.add(newKey);
  for (const [key, value] of entries) {
    if (key === newKey) continue;
    if (isUnresolvedSaveClaim(value)) keep.add(key);
  }

  // A successful save from a session owns exactly one routine claim. Drop old successful
  // attempts from that session, but never a stale/unresolved conflict.
  if (newClaim?.routine === true && typeof newClaim.clientSessionId === "string") {
    for (const [key, value] of entries) {
      if (key === newKey || !isObject(value)) continue;
      if (value.clientSessionId !== newClaim.clientSessionId) continue;
      if (isUnresolvedSaveClaim(value)) continue;
      remove.add(key);
      keep.delete(key);
    }
  }

  const candidates = [];
  for (const [key, value] of entries) {
    if (key === newKey || keep.has(key) || remove.has(key)) continue;
    const at = Number(value.at) || 0;
    const resolved = isResolvedSaveClaim(value);
    if (!resolved && clock - at > ttl) {
      remove.add(key);
      continue;
    }
    candidates.push({
      key,
      at,
      // Lower rank is pruned first under budget pressure.
      rank: resolved ? 0 : (value.routine === true ? 1 : 2)
    });
  }

  for (const candidate of candidates) keep.add(candidate.key);
  const count = () => [...entries.keys()].filter(key => !remove.has(key)).length;
  const bytes = () => claimStoreByteSize(projectedStore(entries, remove));
  candidates.sort((a, b) => a.rank - b.rank || a.at - b.at || a.key.localeCompare(b.key));
  for (const candidate of candidates) {
    if (count() <= max && bytes() <= budget) break;
    remove.add(candidate.key);
    keep.delete(candidate.key);
  }

  const finalStore = projectedStore(entries, remove);
  const status = saveClaimBudgetStatus(finalStore, {
    now: clock, ttlMs: ttl, maxClaims: max, byteBudget: budget
  });
  return {
    remove: [...remove],
    keep: [...keep],
    status,
    overflow: status.overflow || status.countOverflow ? status : null
  };
}
