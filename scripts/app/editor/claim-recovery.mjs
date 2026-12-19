/**
 * Interactive recovery for shared direct-mode save claims.
 *
 * The direct editor keeps a losing author's Markdown in `system.saveClaims`. This module
 * presents those versions next to the current saved text and lets the author copy, save one
 * as a separate note, or deliberately restore one after re-reading the current version.
 *
 * Safety rules:
 * - A restore is never applied by this module. It returns the chosen body to the caller,
 *   which only opens/updates the editor after the author asked for it.
 * - Before returning a restore, authoritative state is re-read. If another edit arrived
 *   while the dialog was open, both sides are shown again and the author must choose again.
 * - Without verifiable state the restore control is disabled; copy/save-as-note remain.
 * - Private/hidden pages are not in `notesStore`, so they never expose claims here.
 * - Ignore, Restore and a successful Save-as-new-note mark the claim resolved through
 *   `resolveSaveClaim`; the page's `resolvedAt` is authoritative, while a small scoped local
 *   store keeps same-browser reloads quiet when the reply is missing (soft failure, bounded).
 */

import {
  isResolvedSaveClaim, normalizeClaimResolution as canonicalClaimResolution, normalizeSaveClaims
} from "../../editor/save-claims.mjs";
import {
  copyToClipboard, draftTimestamp, openClaimsRecoveryDialog
} from "../../editor/recovery.mjs";
import { readStateEntry, readClaimResolution } from "../../editor/socket-transport.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { validBoard } from "../../visual-boards.mjs";
import { getLayout } from "../../layouts/registry.mjs";

/** How long a durable page-side resolution suppresses a claim locally (matches claim TTL). */
export const CLAIM_RESOLUTION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** How long a failed resolution may hide a claim before it is offered again. */
export const CLAIM_RESOLUTION_RETRY_MS = 10 * 60 * 1000;
export const CLAIM_RESOLUTION_LIMIT = 200;
export const CLAIM_RESOLUTION_KEY_PREFIX = "journalinator.claimResolution.";

const RESOLUTION_VALUES = new Map([
  ["restored", "restored"],
  ["restore", "restored"],
  ["dismissed", "dismissed"],
  ["discard", "dismissed"],
  ["savedAsNote", "savedAsNote"],
  ["saveAsNote", "savedAsNote"]
]);

function safeSegment(value) {
  const text = value == null ? "" : String(value);
  try {
    return encodeURIComponent(text).replace(/\./g, "%2E");
  } catch {
    return "";
  }
}

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Canonical resolution value sent to the page handler (`restored`/`dismissed`/`savedAsNote`). */
export function normalizeClaimResolution(value) {
  const canonical = RESOLUTION_VALUES.get(value) ?? value;
  return canonicalClaimResolution(canonical) || "dismissed";
}

/** A claim the page already marked resolved is never offered again. */
export function isClaimResolved(claim) {
  return isResolvedSaveClaim(claim);
}

/**
 * Durable local memory of claim resolutions, keyed by note + claim and scoped like drafts so
 * another tab/world never suppresses a claim it did not resolve.
 *
 * A successful page-side resolution is remembered for the claim TTL. An attempted resolution
 * whose reply is missing/unsupported is remembered only for a short retry window, so a failed
 * write cannot hide the claim forever; the next open retries it.
 */
export class ClaimResolutionStore {
  constructor({
    origin = "",
    worldId = "",
    userId = "",
    canvasId = "",
    storage = defaultStorage(),
    now = () => Date.now(),
    ttlMs = CLAIM_RESOLUTION_TTL_MS,
    retryMs = CLAIM_RESOLUTION_RETRY_MS,
    limit = CLAIM_RESOLUTION_LIMIT
  } = {}) {
    this.storage = storage ?? null;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : CLAIM_RESOLUTION_TTL_MS;
    this.retryMs = Number.isFinite(retryMs) && retryMs >= 0
      ? retryMs : CLAIM_RESOLUTION_RETRY_MS;
    this.limit = Number.isInteger(limit) && limit > 0 ? limit : CLAIM_RESOLUTION_LIMIT;
    this._prefix = CLAIM_RESOLUTION_KEY_PREFIX + [origin, worldId, userId, canvasId]
      .map(safeSegment)
      .join(".") + ".";
  }

  keyFor(noteId, claimId) {
    return this._prefix + safeSegment(noteId) + "." + safeSegment(claimId);
  }

  isAvailable() {
    return !!this.storage;
  }

  /** Stored record, or null when absent/expired/corrupt. */
  get(noteId, claimId) {
    if (!this.storage || typeof noteId !== "string" || typeof claimId !== "string") return null;
    const key = this.keyFor(noteId, claimId);
    let record;
    try {
      const raw = this.storage.getItem(key);
      if (typeof raw !== "string") return null;
      record = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!isObject(record) || !Number.isFinite(record.at)) {
      this._remove(key);
      return null;
    }
    if (this.now() - record.at > this.ttlMs) {
      this._remove(key);
      return null;
    }
    return { ...record, noteId, claimId };
  }

  /** True while this claim must not be offered again. */
  isSuppressed(noteId, claimId) {
    const record = this.get(noteId, claimId);
    if (!record) return false;
    const window = record.durable === true ? this.ttlMs : this.retryMs;
    return this.now() - record.at <= window;
  }

  /**
   * @param {string} noteId
   * @param {string} claimId
   * @param {Object} options
   * @param {"discard"|"restore"|"saveAsNote"} options.resolution
   * @param {boolean} options.durable True only after the page acknowledged the resolution.
   * @param {boolean} [options.refresh] False keeps the first-failure timestamp (retry path).
   */
  record(noteId, claimId, { resolution, durable = false, refresh = true } = {}) {
    if (!this.storage || typeof noteId !== "string" || typeof claimId !== "string") {
      return null;
    }
    const existing = this.get(noteId, claimId);
    const at = existing && refresh === false ? existing.at : this.now();
    const record = {
      noteId,
      claimId,
      resolution: normalizeClaimResolution(resolution),
      durable: durable === true,
      at
    };
    try {
      this.storage.setItem(this.keyFor(noteId, claimId), JSON.stringify(record));
    } catch {
      return null;
    }
    this.prune();
    return record;
  }

  forget(noteId, claimId) {
    return this._remove(this.keyFor(noteId, claimId));
  }

  /** Failed resolutions still awaiting a successful page write. */
  pending(noteId = null) {
    return this.entries().filter(record => record.durable !== true
      && (noteId === null || record.noteId === noteId));
  }

  /** Every live resolution record for this scope, newest first. */
  entries(now = this.now()) {
    if (!this.storage) return [];
    const keys = this._keys();
    const records = [];
    for (const key of keys) {
      if (!key.startsWith(this._prefix)) continue;
      try {
        const record = JSON.parse(this.storage.getItem(key));
        if (!isObject(record) || !Number.isFinite(record.at)) continue;
        if (now - record.at > this.ttlMs) continue;
        const suffix = key.slice(this._prefix.length);
        const dot = suffix.indexOf(".");
        if (dot < 0) continue;
        records.push({
          ...record,
          noteId: decodeSegment(suffix.slice(0, dot)),
          claimId: decodeSegment(suffix.slice(dot + 1))
        });
      } catch {
        // Ignore corrupted resolution entries.
      }
    }
    return records.sort((a, b) => b.at - a.at);
  }

  /** Drops expired entries and keeps the newest `limit` records. */
  prune(now = this.now()) {
    if (!this.storage) return 0;
    let removed = 0;
    const live = [];
    for (const key of this._keys()) {
      if (!key.startsWith(this._prefix)) continue;
      let record;
      try {
        record = JSON.parse(this.storage.getItem(key));
      } catch {
        this._remove(key);
        removed += 1;
        continue;
      }
      if (!isObject(record) || !Number.isFinite(record.at) || now - record.at > this.ttlMs) {
        this._remove(key);
        removed += 1;
        continue;
      }
      live.push({ key, at: record.at });
    }
    live.sort((a, b) => b.at - a.at);
    for (const entry of live.slice(this.limit)) {
      if (this._remove(entry.key)) removed += 1;
    }
    return removed;
  }

  _keys() {
    const storage = this.storage;
    if (!storage) return [];
    try {
      if (typeof storage.key === "function" && Number.isFinite(storage.length)) {
        const keys = [];
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (typeof key === "string") keys.push(key);
        }
        return keys;
      }
      if (storage instanceof Map) return [...storage.keys()];
      if (storage._map instanceof Map) return [...storage._map.keys()];
      if (typeof storage.keys === "function") {
        return [...storage.keys()].filter(key => typeof key === "string");
      }
    } catch {
      return [];
    }
    return [];
  }

  _remove(key) {
    if (!this.storage) return false;
    try {
      this.storage.removeItem(key);
      return true;
    } catch {
      return false;
    }
  }
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Claims a caller may surface: unresolved on the page and not suppressed locally. */
export function selectPendingClaims({
  noteId,
  claims,
  currentBody = null,
  now = Date.now(),
  dismissed = null,
  resolutions = null
} = {}) {
  return normalizeSaveClaims(claims, { currentBody, now }).filter(claim =>
    !isClaimResolved(claim)
    && !dismissed?.has?.(claim.id)
    && !resolutions?.isSuppressed?.(noteId, claim.id));
}

/**
 * Retries previously failed resolutions for claims still on the page. A claim that is no longer
 * present is forgotten; a claim whose retry fails keeps its original suppression deadline.
 */
export async function retryPendingClaimResolutions({
  noteId,
  claims,
  transport = null,
  resolutions = null,
  resolveClaim = null,
  now = Date.now(),
  timeoutMs = 4000
} = {}) {
  if (!resolutions) return { attempted: 0, resolved: 0 };
  if (claims === undefined || claims === null) {
    return { attempted: 0, resolved: 0 };
  }
  const send = resolveClaimSender(transport, resolveClaim);
  const records = resolutions.pending(noteId);
  if (!records.length) return { attempted: 0, resolved: 0 };

  // Include recovered/current-body claims so a pending record can be matched to the page even
  // when it is no longer offered for selection.
  const present = new Set(normalizeSaveClaims(claims, {
    now,
    includeRecovered: true,
    includeCurrentBody: true
  }).map(claim => claim.id));

  let attempted = 0;
  let resolved = 0;
  for (const record of records) {
    if (!present.has(record.claimId)) {
      resolutions.forget(noteId, record.claimId);
      continue;
    }
    if (typeof send !== "function") continue;
    attempted += 1;
    const outcome = await withTimeout(
      () => send({ noteId, claimId: record.claimId, resolution: record.resolution }),
      timeoutMs,
      transport
    );
    const result = outcome && typeof outcome.ok === "boolean"
      ? outcome
      : readClaimResolution(outcome, record.claimId);
    if (result?.ok === true) {
      resolutions.record(noteId, record.claimId, {
        resolution: record.resolution, durable: true
      });
      resolved += 1;
    }
  }
  return { attempted, resolved };
}

function withTimeout(factory, ms, transport) {
  let promise;
  try {
    promise = Promise.resolve(factory());
  } catch {
    return Promise.resolve({ ok: false, reason: "timeout" });
  }
  const setTimer = typeof transport?.setTimeout === "function"
    ? transport.setTimeout.bind(transport)
    : globalThis.setTimeout.bind(globalThis);
  const clearTimer = typeof transport?.clearTimeout === "function"
    ? transport.clearTimeout.bind(transport)
    : globalThis.clearTimeout.bind(globalThis);
  if (typeof setTimer !== "function" || !Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise(resolve => {
    let done = false;
    const timer = setTimer(() => {
      if (done) return;
      done = true;
      resolve({ ok: false, reason: "timeout" });
    }, ms);
    timer?.unref?.();
    promise.then(value => {
      if (done) return;
      done = true;
      clearTimer?.(timer);
      resolve(value);
    }, () => {
      if (done) return;
      done = true;
      clearTimer?.(timer);
      resolve({ ok: false, reason: "timeout" });
    });
  });
}

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function extractClaims(reply, noteId) {
  if (!isObject(reply)) return null;
  if (reply.saveClaims !== undefined) return reply.saveClaims;
  const entry = readStateEntry(reply, noteId);
  if (isObject(entry) && entry.saveClaims !== undefined) return entry.saveClaims;
  if (isObject(reply.note) && reply.note.saveClaims !== undefined) return reply.note.saveClaims;
  if (isObject(reply.noteState) && reply.noteState.saveClaims !== undefined) {
    return reply.noteState.saveClaims;
  }
  return null;
}

/** Replicated page claims, used when the transport adapter does not forward them yet. */
export function readClaimsFromStore(noteId) {
  if (typeof noteId !== "string" || !noteId) return null;
  try {
    const page = notesStore.getNote(noteId);
    const claims = page?.system?.saveClaims;
    return claims ?? null;
  } catch {
    return null;
  }
}

/**
 * Reads the newest authoritative note plus its raw claims. Returns null when neither the
 * transport nor the caller supplied a usable snapshot.
 *
 * @param {Object} options
 * @param {Object} [options.transport]
 * @param {string} options.noteId
 * @param {Object|null} [options.note] Fallback note when the transport is uncertain.
 * @param {boolean} [options.exists] Fallback existence.
 * @param {Array|Object|null} [options.claims] Fallback claims.
 * @returns {Promise<{note: Object|null, exists: boolean, claims: *, verified: boolean}|null>}
 */
export async function readRecoverySnapshot({
  transport,
  noteId,
  note = null,
  exists = true,
  claims = undefined
} = {}) {
  if (transport && typeof transport.state === "function") {
    let reply;
    try {
      reply = await transport.state({ noteId });
    } catch {
      reply = null;
    }
    const entry = readStateEntry(reply, noteId);
    if (isObject(entry)
        && (typeof entry.body === "string" || entry.deleted === true)) {
      return {
        note: {
          noteId,
          revision: Number.isInteger(entry.revision) ? entry.revision : 0,
          body: typeof entry.body === "string" ? entry.body : "",
          layout: entry.layout,
          skin: entry.skin,
          template: entry.template ?? null,
          deleted: entry.deleted === true
        },
        exists: entry.deleted !== true,
        claims: extractClaims(reply, noteId) ?? claims ?? readClaimsFromStore(noteId),
        verified: true
      };
    }
  }

  if (isObject(note)) {
    return {
      note: {
        noteId,
        revision: Number.isInteger(note.revision) ? note.revision : 0,
        body: typeof note.body === "string" ? note.body : "",
        layout: note.layout,
        skin: note.skin,
        template: note.template ?? null,
        deleted: note.deleted === true
      },
      exists: exists !== false && note.deleted !== true,
      claims: claims ?? readClaimsFromStore(noteId),
      verified: false
    };
  }
  if (claims !== undefined) {
    return {
      note: null,
      exists: exists !== false,
      claims,
      verified: false
    };
  }
  return null;
}

/**
 * Creates a separate shared note from claim text. The injected callback wins; otherwise the
 * ordinary `createNote` command is used without changing the claim's Markdown.
 */
export async function saveClaimAsNewNote({
  body,
  noteId = null,
  createNote = null,
  requestEditReply = null,
  clientSessionId = undefined,
  x = null,
  y = null
} = {}) {
  const text = typeof body === "string" ? body : "";
  if (!text) return { ok: false, reason: "empty" };
  if (typeof createNote === "function") {
    try {
      const result = await createNote({ body: text });
      return result && typeof result === "object" ? result : { ok: !!result };
    } catch {
      return { ok: false, reason: "createFailed" };
    }
  }

  let send = requestEditReply;
  if (typeof send !== "function") {
    try {
      const socket = await import("../../socket.mjs");
      send = socket.requestEditReply;
    } catch {
      send = null;
    }
  }
  if (typeof send !== "function") return { ok: false, reason: "transport" };

  let seed;
  try {
    const templates = await import("../../templates.mjs");
    seed = templates.createNoteFromTemplate("blank");
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  const layout = notesStore.getLayout();
  const boards = layout?.subBoards ?? {};
  const sourceBoardId = layout?.cards?.[noteId]?.boardId;
  const boardId = [sourceBoardId, "default", ...Object.keys(boards)]
    .find(id => typeof id === "string" && validBoard(boards[id]));
  if (!boardId) return { ok: false, reason: "destination" };
  const board = boards[boardId];
  const width = getLayout(seed.layout).widths[0];
  const placementX = Number.isFinite(x) ? x : board.x + board.width / 2 - width / 2;
  const placementY = Number.isFinite(y) ? y : board.y + board.height / 2;
  let reply;
  try {
    reply = await send({
      type: "createNote",
      body: text,
      layout: seed.layout,
      skin: seed.skin,
      x: placementX,
      y: placementY,
      boardId,
      requestEdit: false,
      ...(typeof clientSessionId === "string" && clientSessionId
        ? { clientSessionId }
        : {})
    });
  } catch {
    return { ok: false, reason: "transport" };
  }
  if (!reply || reply.type !== "noteCreated" || typeof reply.noteId !== "string") {
    return { ok: false, reason: reply?.reason ?? reply?.type ?? "rejected", reply };
  }
  return { ok: true, noteId: reply.noteId, reply };
}

/**
 * Runs the shared-claim recovery loop.
 *
 * @param {Object} options
 * @param {string} options.noteId
 * @param {Object} [options.note] Fallback note.
 * @param {boolean} [options.exists]
 * @param {Object} [options.transport] NoteEditTransport (must implement `state`).
 * @param {Array|Object} [options.claims] Claims supplied by a caller/begin reply.
 * @param {Object} [options.snapshot] Already-read snapshot.
 * @param {Function} options.t
 * @param {() => number} options.now
 * @param {HTMLElement} [options.host]
 * @param {(dialog: Object|null) => void} [options.onDialog]
 * @param {Function} [options.createNote]
 * @param {Function} [options.requestEditReply]
 * @param {Function} [options.resolveAuthor]
 * @param {string} [options.clientSessionId]
 * @param {Set<string>} [options.dismissed] Claim ids ignored for this open.
 * @param {number} [options.maxAttempts]
 */
export async function recoverSaveClaims({
  noteId,
  note = null,
  exists = true,
  transport = null,
  claims = undefined,
  snapshot = undefined,
  t,
  now = () => Date.now(),
  host,
  onDialog = null,
  createNote = null,
  requestEditReply = null,
  resolveAuthor = null,
  clientSessionId = undefined,
  dismissed = new Set(),
  resolutions = null,
  resolveClaim = null,
  resolveTimeoutMs = 4000,
  maxAttempts = 6
} = {}) {
  let current = snapshot !== undefined
    ? snapshot
    : await readRecoverySnapshot({ transport, noteId, note, exists, claims });
  let changed = false;

  const settle = (claim, resolution) => settleClaimResolution({
    noteId,
    claim,
    resolution,
    transport,
    resolveClaim,
    resolutions,
    timeoutMs: resolveTimeoutMs
  });

  if (resolutions) {
    // A prior open may have marked a claim resolved without a usable page reply. Retry before
    // deciding what to show; failures keep their original short suppression deadline.
    await retryPendingClaimResolutions({
      noteId,
      claims: current?.claims ?? claims,
      transport,
      resolutions,
      resolveClaim,
      now: now(),
      timeoutMs: resolveTimeoutMs
    });
    if (!current) current = await readRecoverySnapshot({ transport, noteId, note, exists, claims });
  }

  const saveAsNote = async args => {
    const result = await saveClaimAsNewNote({
      ...args,
      noteId,
      createNote,
      requestEditReply,
      clientSessionId
    });
    if (result?.ok === true && args?.claim) {
      await settle(args.claim, "saveAsNote");
    }
    return result;
  };

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const currentBody = current?.note && typeof current.note.body === "string"
      ? current.note.body
      : (typeof note?.body === "string" ? note.body : null);
    const visible = selectPendingClaims({
      noteId,
      claims: current?.claims ?? claims,
      currentBody,
      now: now(),
      dismissed,
      resolutions
    });

    if (!visible.length) {
      return {
        proceed: true,
        note: current?.note ?? note,
        exists: current?.exists ?? exists,
        claims: []
      };
    }

    const canRestore = current?.verified === true && current?.exists !== false;
    const dialog = openClaimsRecoveryDialog({
      state: {
        currentBody: currentBody ?? "",
        note: current?.note ?? note,
        exists: current?.exists ?? exists,
        claims: visible,
        changed,
        canRestore
      },
      t,
      host,
      copy: copyToClipboard,
      formatTime: at => draftTimestamp(at, { now: now() }),
      resolveAuthor,
      saveAsNote
    });
    onDialog?.(dialog);
    const result = await dialog.promise;
    onDialog?.(null);

    if (result.action === "defer") {
      return {
        proceed: true,
        deferred: true,
        note: current?.note ?? note,
        exists: current?.exists ?? exists,
        claims: visible
      };
    }
    if (result.action === "discard") {
      const ignored = visible.find(entry => entry.id === result.claimId);
      if (ignored) await settle(ignored, "discard");
      if (typeof result.claimId === "string") dismissed.add(result.claimId);
      continue;
    }
    if (result.action !== "restore") continue;

    const claim = visible.find(entry => entry.id === result.claimId)
      ?? visible.find(entry => entry.body === result.body);
    if (!claim) continue;

    const fresh = await readRecoverySnapshot({ transport, noteId, note, exists, claims });
    if (!fresh || fresh.verified !== true) {
      // Never overwrite text we cannot compare with the current server version.
      return { proceed: false, reason: "offline" };
    }

    const displayedBody = currentBody ?? "";
    if (fresh.note?.deleted === true) {
      current = fresh;
      changed = true;
      continue;
    }
    if (fresh.note?.body !== displayedBody) {
      // Another edit arrived during recovery. Preserve both sides: refresh the comparison
      // and require a second explicit restore instead of replacing unseen text.
      current = fresh;
      changed = true;
      continue;
    }

    // A delayed claim from the same base can arrive after the dialog was drawn. It is not an
    // edit to the visible body, but it is still recoverable: refresh once so the author sees
    // every surviving text before choosing.
    const freshClaims = normalizeSaveClaims(fresh.claims, {
      currentBody: fresh.note?.body ?? null,
      now: now()
    });
    const shownBodies = new Set(normalizeSaveClaims(current?.claims ?? claims, {
      currentBody: currentBody,
      now: now()
    }).filter(entry => !dismissed.has(entry.id)
      && !resolutions?.isSuppressed?.(noteId, entry.id)).map(entry => entry.body));
    if (freshClaims.some(entry => !dismissed.has(entry.id)
        && !resolutions?.isSuppressed?.(noteId, entry.id)
        && !shownBodies.has(entry.body))) {
      current = fresh;
      changed = true;
      continue;
    }

    // The claim body becomes the editor text. Mark it resolved so it is not offered again; a
    // missing reply is a soft failure and only suppresses it for the retry window.
    await settle(claim, "restore");

    return {
      proceed: true,
      body: claim.body,
      note: fresh.note,
      exists: true,
      claim,
      claims: freshClaims
    };
  }

  return { proceed: false, reason: "recoveryLoop" };
}

/**
 * Sends one claim resolution and records the durable/soft outcome. Never throws and never lets
 * a missing handler block a copy/restore the author already chose.
 */
async function settleClaimResolution({
  noteId,
  claim,
  resolution,
  transport = null,
  resolveClaim = null,
  resolutions = null,
  timeoutMs = 4000
} = {}) {
  if (!isObject(claim) || typeof claim.id !== "string") return { ok: false, reason: "invalid" };
  const send = resolveClaimSender(transport, resolveClaim);
  let outcome = { ok: false, reason: "unavailable" };
  if (typeof send === "function") {
    outcome = await withTimeout(
      () => send({
        noteId,
        claimId: claim.id,
        resolution: normalizeClaimResolution(resolution)
      }),
      timeoutMs,
      transport
    );
  }
  // A transport adapter already normalizes the reply; a raw injected resolver may return the
  // page handler's `noteSaveClaimResolved` record instead.
  const result = outcome && typeof outcome.ok === "boolean"
    ? outcome
    : readClaimResolution(outcome, claim.id);
  const ok = result?.ok === true;
  if (resolutions) {
    // Keep the first-failure timestamp when this is not durable: repeated opens must still let
    // the claim reappear after the retry window instead of extending the hidden period.
    const existing = resolutions.get(noteId, claim.id);
    resolutions.record(noteId, claim.id, {
      resolution,
      durable: ok,
      refresh: ok || !existing
    });
  }
  return { ...result, ok };
}

/** Keeps a transport method's receiver; a bare extracted method would lose `this`. */
function resolveClaimSender(transport, resolveClaim) {
  if (typeof resolveClaim === "function") {
    return args => resolveClaim(args);
  }
  if (transport && typeof transport.resolveClaim === "function") {
    return args => transport.resolveClaim(args);
  }
  return null;
}
