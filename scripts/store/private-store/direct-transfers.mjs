/**
 * Pure rules for GM-less direct private transfer offers.
 *
 * Offers live only on the sender's trusted, separately provisioned outbox page in one narrowly
 * keyed versioned flag. Terminal decisions are payload-free acknowledgements on the recipient's
 * own trusted outbox. Nothing here reads workspace bodies during discovery or counts, and no
 * record here ever carries note content into transport replies or logs.
 *
 * Canonical offer shape (version 1):
 *   { version, id, senderId, recipientId, sourceKind, sourcePageId, sourceIds, createdAt, transfer }
 * The transfer payload is the existing transferVersion 2 copy shape. sourceIds are sorted so a
 * reversed selection retry still binds to the original offer identity.
 */

import { t } from "../../i18n.mjs";
import { stableStringify } from "../../clipboard-model.mjs";
import { isSafeObjectKey } from "../../board/keys.mjs";
import { isLayout } from "../../layouts/registry.mjs";
import {
  MAX_TRANSFER_BODY, MAX_TRANSFER_NOTES, countTransferDrops
} from "../../private-transfer.mjs";
import {
  MAX_TRANSFER_STORAGE, RESERVED_TRANSFER_IDS, TRANSFER_ID_RE, TRANSFER_TTL_MS,
  validateTransferRecord
} from "./transfers.mjs";
import { MAX_TITLE_LENGTH } from "./workspace.mjs";
import { deriveNoteName } from "./notes.mjs";
import { OUTBOX_FLAG, sameOwnershipMap } from "./outboxes.mjs";
import { MODULE_ID } from "../write-mode.mjs";

export const DIRECT_OUTBOX_TRANSFERS_FLAG = "directTransferOutbox";
export const DIRECT_TRANSFER_VERSION = 1;
/** Small forward clock skew is tolerated; timestamps beyond it count as expired, never immortal. */
export const DIRECT_CLOCK_SKEW_MS = 5 * 60 * 1000;

const PRIVATE_FLAG = "private";
const PRIVATE_TYPE = "text";
const FINGERPRINT_RE = /^[a-f0-9]{64}$/;
const OFFER_KEYS = Object.freeze([
  "createdAt", "id", "recipientId", "senderId", "sourceIds", "sourceKind",
  "sourcePageId", "transfer", "version"
]);
const TRANSFER_KEYS = Object.freeze([
  "createdAt", "fromUserId", "notes", "pinLinks", "summary", "toUserId", "transferVersion"
]);
const ENTRY_KEYS = Object.freeze(["card", "labels", "note", "pins"]);
const SUMMARY_KEYS = Object.freeze(["count", "droppedLinks", "droppedWaypoints", "titles"]);
const DECISION_KEYS = Object.freeze([
  "at", "decision", "fingerprint", "offerId", "senderId", "version"
]);

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sameScore(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortTransferSourceIds(ids) {
  return [...ids].sort(sameScore);
}

function clone(value) {
  const deepClone = globalThis.foundry?.utils?.deepClone;
  if (typeof deepClone === "function") return deepClone(value);
  return structuredClone(value);
}

function exactKeys(value, keys) {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort(sameScore);
  const expected = [...keys].sort(sameScore);
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

export function validDirectTransferId(value) {
  return typeof value === "string" && TRANSFER_ID_RE.test(value)
    && !RESERVED_TRANSFER_IDS.has(value);
}

function validSafeId(value, maxLength = 200) {
  return isSafeObjectKey(value, { maxLength });
}

const validTransferId = validDirectTransferId;

export function isDirectReceiptId(value) {
  return typeof value === "string" && FINGERPRINT_RE.test(value);
}

/**
 * Shared bounded age check for offers and terminal decisions. Records older than the TTL expire
 * normally; timestamps more than a small skew in the future are treated as expired so owner-edited
 * timestamps cannot make records immortal.
 */
export function directTimestampExpired(at, now = Date.now(), {
  ttl = TRANSFER_TTL_MS, skew = DIRECT_CLOCK_SKEW_MS
} = {}) {
  if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(now)) return false;
  return now - at > ttl || at > now + skew;
}

/** SHA-256 over UTF-8, implemented synchronously so inbox listing and decisions share one token. */
function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text));
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  const rotr = (value, count) => (value >>> count) | (value << (32 - count));
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index++) {
      words[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index++) {
      const s0 = rotr(words[index - 15], 7) ^ rotr(words[index - 15], 18)
        ^ (words[index - 15] >>> 3);
      const s1 = rotr(words[index - 2], 17) ^ rotr(words[index - 2], 19)
        ^ (words[index - 2] >>> 10);
      words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let index = 0; index < 64; index++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[index] + words[index]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(value => value.toString(16).padStart(8, "0")).join("");
}

/** Opaque, collision-free safe handle for one sender's operationId. */
export function directOfferHandle(senderId, offerId) {
  if (!validSafeId(senderId, 64) || !validTransferId(offerId)) return "";
  return `${senderId.length}_${senderId}_${offerId}`;
}

export function parseDirectOfferHandle(handle) {
  if (typeof handle !== "string" || handle.length > 200) return null;
  const separator = handle.indexOf("_");
  if (separator < 1 || separator > 2) return null;
  const lengthText = handle.slice(0, separator);
  if (!/^[1-9][0-9]?$/.test(lengthText)) return null;
  const senderLength = Number(lengthText);
  const senderStart = separator + 1;
  const senderEnd = senderStart + senderLength;
  if (handle[senderEnd] !== "_") return null;
  const senderId = handle.slice(senderStart, senderEnd);
  const offerId = handle.slice(senderEnd + 1);
  if (directOfferHandle(senderId, offerId) !== handle) return null;
  return { senderId, offerId };
}

export function directTransferError(reason, messageKey, data = undefined) {
  const error = new Error(t(messageKey, data));
  error.reason = reason;
  error.userMessage = error.message;
  return error;
}

export function readDirectOutbox(page) {
  const raw = page?.flags?.[MODULE_ID]?.[DIRECT_OUTBOX_TRANSFERS_FLAG];
  if (raw === undefined) {
    return {
      present: false, ok: true, offersRecord: true, decisionsRecord: true,
      offers: {}, decisions: {}
    };
  }
  if (!isRecord(raw)) {
    return {
      present: true, ok: false, offersRecord: false, decisionsRecord: false,
      offers: {}, decisions: {}
    };
  }
  const offersRecord = raw.offers === undefined || isRecord(raw.offers);
  const decisionsRecord = raw.decisions === undefined || isRecord(raw.decisions);
  return {
    present: true,
    ok: offersRecord && decisionsRecord,
    offersRecord,
    decisionsRecord,
    offers: isRecord(raw.offers) ? raw.offers : {},
    decisions: isRecord(raw.decisions) ? raw.decisions : {}
  };
}

function fail(reason, expired = false) {
  return { ok: false, reason, ...(expired ? { expired: true } : {}) };
}

/** Recomputes the bounded summary strictly from the packed payload notes. */
export function summarizeDirectTransfer(transfer) {
  const notes = Array.isArray(transfer?.notes) ? transfer.notes : [];
  const selected = notes
    .map(entry => entry?.note?.id)
    .filter(id => typeof id === "string" && id);
  const noteMap = Object.fromEntries(notes
    .filter(entry => typeof entry?.note?.id === "string" && entry.note.id)
    .map(entry => [entry.note.id, entry.note]));
  const drops = countTransferDrops({ notes: noteMap }, selected);
  return {
    count: notes.length,
    titles: notes.map(entry => deriveNoteName(entry?.note).slice(0, MAX_TITLE_LENGTH)),
    droppedLinks: drops.droppedLinks,
    droppedWaypoints: drops.droppedWaypoints
  };
}

/**
 * Validates one stored offer against its trusted sender binding and optional expected recipient.
 * Returns a normalized clone only when the full envelope, payload, selection and recomputed
 * summary agree. Expired offers are returned with `expired: true` when `checkExpiry` is set.
 */
export function validateDirectOffer(raw, {
  senderId,
  recipientId = null,
  offerId = null,
  now = Date.now(),
  checkExpiry = false,
  sharedId = null,
  workspacePageId = null
} = {}) {
  if (!exactKeys(raw, OFFER_KEYS)) return fail("shape");
  if (raw.version !== DIRECT_TRANSFER_VERSION) return fail("version");
  if (!validSafeId(senderId) || raw.senderId !== senderId) return fail("sender");
  if (!validTransferId(raw.id) || (offerId !== null && raw.id !== offerId)) return fail("id");
  if (!validSafeId(raw.recipientId) || raw.recipientId === raw.senderId) return fail("recipient");
  if (recipientId !== null && raw.recipientId !== recipientId) return fail("recipient");
  if (!Number.isFinite(raw.createdAt) || raw.createdAt <= 0) return fail("createdAt");
  if (raw.sourceKind !== "shared" && raw.sourceKind !== "private") return fail("source");
  if (!validSafeId(raw.sourcePageId)) return fail("source");
  if (raw.sourceKind === "shared" && sharedId && raw.sourcePageId !== sharedId) {
    return fail("source");
  }
  if (raw.sourceKind === "private" && workspacePageId
      && raw.sourcePageId !== workspacePageId) return fail("source");
  if (!Array.isArray(raw.sourceIds) || !raw.sourceIds.length
      || raw.sourceIds.length > MAX_TRANSFER_NOTES) return fail("sourceIds");
  for (let index = 0; index < raw.sourceIds.length; index++) {
    const id = raw.sourceIds[index];
    if (!validSafeId(id, 64)) return fail("sourceIds");
    if (index > 0 && sameScore(raw.sourceIds[index - 1], id) >= 0) return fail("sourceIds");
  }

  const transfer = raw.transfer;
  if (!exactKeys(transfer, TRANSFER_KEYS)) return fail("transfer");
  if (transfer.transferVersion !== 2) return fail("transfer");
  if (transfer.fromUserId !== senderId || transfer.toUserId !== raw.recipientId) {
    return fail("transfer");
  }
  if (!Number.isFinite(transfer.createdAt) || transfer.createdAt !== raw.createdAt) {
    return fail("transfer");
  }
  if (!Array.isArray(transfer.notes) || !transfer.notes.length
      || transfer.notes.length > MAX_TRANSFER_NOTES) return fail("notes");
  if (!isRecord(transfer.pinLinks)) return fail("pinLinks");
  for (const [id, link] of Object.entries(transfer.pinLinks)) {
    if (!validSafeId(id) || !isRecord(link)) return fail("pinLinks");
  }
  let notes;
  try {
    notes = validateTransferRecord({
      id: raw.id, fromUserId: senderId, toUserId: raw.recipientId,
      notes: transfer.notes, pinLinks: transfer.pinLinks
    });
  } catch {
    return fail("notes");
  }
  const seenNoteIds = [];
  for (const entry of notes) {
    if (!exactKeys(entry, ENTRY_KEYS)) return fail("notes");
    const note = entry.note;
    if (!isRecord(note) || !validSafeId(note.id, 64)) return fail("note");
    if (note.schemaVersion !== 2 || typeof note.body !== "string") return fail("note");
    if (note.body.length > MAX_TRANSFER_BODY || !isLayout(note.layout)) return fail("note");
    if (!Array.isArray(note.links)) return fail("note");
    if (entry.card !== null && !isRecord(entry.card)) return fail("card");
    if (!isRecord(entry.labels) || !isRecord(entry.pins)) return fail("attachments");
    for (const id of Object.keys(entry.labels)) {
      if (!validSafeId(id)) return fail("attachments");
    }
    for (const id of Object.keys(entry.pins)) {
      if (!validSafeId(id)) return fail("attachments");
    }
    seenNoteIds.push(note.id);
  }
  const sortedPayloadIds = sortTransferSourceIds(seenNoteIds);
  if (new Set(seenNoteIds).size !== seenNoteIds.length
      || sortedPayloadIds.length !== raw.sourceIds.length
      || sortedPayloadIds.some((id, index) => id !== raw.sourceIds[index])) {
    return fail("selection");
  }

  const summary = summarizeDirectTransfer(transfer);
  if (!exactKeys(transfer.summary, SUMMARY_KEYS)) return fail("summary");
  if (stableStringify(transfer.summary) !== stableStringify(summary)) return fail("summary");
  if (JSON.stringify(raw).length > MAX_TRANSFER_STORAGE) return fail("size");
  if (checkExpiry && directTimestampExpired(raw.createdAt, now)) return fail("expired", true);

  const clean = clone(raw);
  return { ok: true, offer: clean, summary: clone(summary), fingerprint: directOfferFingerprint(clean) };
}

export function directOfferFingerprint(offer) {
  return sha256Hex(stableStringify(offer));
}

/**
 * Shared per-record walk over one sender/outbox offer map. Cheap identity/recipient/handle
 * pre-filters isolate malformed siblings, an optional skip check avoids validating hidden
 * decided offers, and each surviving record is fully validated and fingerprinted at most once.
 */
export function forEachValidDirectOffer({
  senderId, offers, expectedRecipient = null, now = Date.now(),
  sharedId = null, workspacePageId = null, shouldSkip = null, onOffer
}) {
  if (!isRecord(offers)) return;
  for (const [offerId, raw] of Object.entries(offers)) {
    try {
      if (!validDirectTransferId(offerId)) continue;
      if (!isRecord(raw) || raw.senderId !== senderId) continue;
      if (expectedRecipient !== null && raw.recipientId !== expectedRecipient) continue;
      const handle = directOfferHandle(senderId, offerId);
      if (!handle) continue;
      if (shouldSkip && shouldSkip({ raw, senderId, offerId, handle })) continue;
      const validated = validateDirectOffer(raw, {
        senderId,
        recipientId: expectedRecipient,
        offerId,
        now,
        checkExpiry: true,
        sharedId,
        workspacePageId
      });
      if (!validated.ok || validated.expired) continue;
      if (onOffer({
        senderId, offerId, handle, offer: validated.offer,
        summary: validated.summary, fingerprint: validated.fingerprint
      }) === false) return false;
    } catch { /* Isolate one malformed record without hiding siblings. */ }
  }
}

export function sameDirectOfferBinding(left, right) {
  if (!isRecord(left) || !isRecord(right) || !isRecord(left.offer) || !isRecord(right.offer)) {
    return false;
  }
  const a = left.offer;
  const b = right.offer;
  if (a.version !== b.version || a.id !== b.id || a.senderId !== b.senderId
      || a.recipientId !== b.recipientId || a.sourceKind !== b.sourceKind
      || a.sourcePageId !== b.sourcePageId) return false;
  if (!Array.isArray(a.sourceIds) || !Array.isArray(b.sourceIds)
      || a.sourceIds.length !== b.sourceIds.length) return false;
  return a.sourceIds.every((id, index) => id === b.sourceIds[index]);
}

export function validDirectDecisionRecord(raw, key = null) {
  if (!exactKeys(raw, DECISION_KEYS)) return null;
  if (raw.version !== DIRECT_TRANSFER_VERSION) return null;
  if (!validSafeId(raw.senderId, 64) || !validTransferId(raw.offerId)) return null;
  if (typeof raw.fingerprint !== "string" || !FINGERPRINT_RE.test(raw.fingerprint)) return null;
  if (raw.decision !== "accepted" && raw.decision !== "declined") return null;
  if (!Number.isFinite(raw.at) || raw.at <= 0) return null;
  const handle = directOfferHandle(raw.senderId, raw.offerId);
  if (!handle || (key !== null && key !== handle)) return null;
  return clone(raw);
}

export function directDecisionFor(decisions, senderId, offerId) {
  const handle = directOfferHandle(senderId, offerId);
  if (!handle || !isRecord(decisions) || !Object.hasOwn(decisions, handle)) return null;
  const decision = validDirectDecisionRecord(decisions[handle], handle);
  if (!decision || decision.senderId !== senderId || decision.offerId !== offerId) return null;
  return decision;
}

function ownershipLevels() {
  const levels = globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS ?? {};
  const number = (value, fallback) => {
    const parsed = Number(value ?? fallback);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    none: number(levels.NONE, 0),
    owner: number(levels.OWNER, 3)
  };
}

/**
 * Exact active, owner-only provisioned workspace check. Presence of the workspace string is
 * enough; its contents are never parsed during transfer discovery or validation.
 */
export function activeProvisionedWorkspacePage(page, userId, descriptor = null) {
  if (!page || typeof page.id !== "string" || !page.id) return false;
  if (!validSafeId(userId, 64)) return false;
  if (descriptor && descriptor.workspacePageId !== page.id) return false;
  if (page.type !== PRIVATE_TYPE) return false;
  const moduleFlags = page.flags?.[MODULE_ID];
  if (!isRecord(moduleFlags) || Object.hasOwn(moduleFlags, OUTBOX_FLAG)) return false;
  const flags = moduleFlags[PRIVATE_FLAG];
  if (!isRecord(flags)) return false;
  if (flags.ownerUserId !== userId || flags.pendingOwnerUserId) return false;
  if (flags.state !== "active") return false;
  if (flags.provisioningState !== undefined && flags.provisioningState !== "ready") return false;
  if (typeof flags.workspace !== "string" || !flags.workspace) return false;
  const { none, owner } = ownershipLevels();
  return sameOwnershipMap(page.ownership, { default: none, [userId]: owner });
}
