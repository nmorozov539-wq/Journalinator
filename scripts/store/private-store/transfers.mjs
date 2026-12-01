/**
 * Pending private-transfer record rules.
 *
 * Owns the stored transfer record shape: key/ID safety, TTL expiry partition,
 * per-recipient/per-sender caps, body-size limits and the derived inbox summary.
 * Delivery, acceptance receipts and the container-flag writes stay in
 * `../private-store.mjs`, where they share the private workspace CAS.
 */

import { t } from "../../i18n.mjs";
import { MAX_TRANSFER_NOTES, MAX_TRANSFER_TEXT } from "../../private-transfer.mjs";
import { MAX_TITLE_LENGTH } from "./workspace.mjs";
import { deriveNoteName } from "./notes.mjs";

export const MAX_PENDING_TRANSFERS = 20;
export const MAX_PENDING_PER_SENDER = 5;
export const TRANSFER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_TRANSFER_STORAGE = 4000000;
export const MAX_ACCEPTED_TRANSFERS = 50;
export const TRANSFER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const RESERVED_TRANSFER_IDS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Pure expiry partition for pending transfers. Records older than the TTL are returned separately
 * so a read can hide them immediately and a later write can delete their flag keys. Invalid or
 * future timestamps stay until a valid clock catches up; the sender handler always stamps `now`.
 */
export function partitionExpiredTransfers(transfers, now = Date.now(), ttl = TRANSFER_TTL_MS) {
  const fresh = {};
  const expired = [];
  for (const [id, record] of Object.entries(transfers ?? {})) {
    if (record && typeof record === "object"
        && Number.isFinite(record.createdAt) && now - record.createdAt > ttl) {
      expired.push(id);
    } else {
      fresh[id] = record;
    }
  }
  return { fresh, expired };
}

/** Safe IDs from a raw container flag value; non-records and reserved keys are dropped. */
export function cleanTransferRecords(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const clean = {};
  for (const [id, record] of Object.entries(value)) {
    if (TRANSFER_ID_RE.test(id) && !RESERVED_TRANSFER_IDS.has(id)
        && record && typeof record === "object") {
      clean[id] = record;
    }
  }
  return clean;
}

/**
 * Validates one already-built transfer against the ID, participant, note and size
 * limits. Returns the note entries so the caller can enforce live inbox caps and
 * build the summary. Messages and order match the historical `addTransfer`.
 */
export function validateTransferRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error(t("JN.Transfer.Stale"));
  }
  if (typeof record.id !== "string" || !TRANSFER_ID_RE.test(record.id)
      || RESERVED_TRANSFER_IDS.has(record.id)) {
    throw new Error(t("JN.Transfer.Stale"));
  }
  if (typeof record.fromUserId !== "string" || !record.fromUserId
      || typeof record.toUserId !== "string" || !record.toUserId) {
    throw new Error(t("JN.Transfer.UserMissing"));
  }
  if (record.fromUserId === record.toUserId) throw new Error(t("JN.Transfer.Self"));
  const notes = Array.isArray(record.notes) ? record.notes : null;
  if (!notes || !notes.length) throw new Error(t("JN.Transfer.None"));
  if (notes.length > MAX_TRANSFER_NOTES) {
    throw new Error(t("JN.Transfer.TooMany", { max: MAX_TRANSFER_NOTES }));
  }
  let totalText = 0;
  for (const entry of notes) {
    if (!entry || typeof entry !== "object" || !entry.note || typeof entry.note !== "object") {
      throw new Error(t("JN.Transfer.Stale"));
    }
    totalText += typeof entry.note.body === "string"
      ? entry.note.body.length
      : (Array.isArray(entry.note.blocks) ? entry.note.blocks : [])
        .reduce((sum, block) => sum + (typeof block?.text === "string" ? block.text.length : 0), 0);
  }
  if (totalText > MAX_TRANSFER_TEXT) {
    throw new Error(t("JN.Transfer.TooLarge", { max: MAX_TRANSFER_TEXT }));
  }
  let serialized;
  try {
    serialized = JSON.stringify(record);
  } catch {
    throw new Error(t("JN.Transfer.TooLarge", { max: MAX_TRANSFER_TEXT }));
  }
  if (serialized.length > MAX_TRANSFER_STORAGE) {
    throw new Error(t("JN.Transfer.TooLarge", { max: MAX_TRANSFER_TEXT }));
  }
  return notes;
}

/** Deep-cloned record with the bounded inbox summary used by the transfer UI. */
export function applyTransferSummary(record, notes) {
  const clean = foundry.utils.deepClone(record);
  clean.summary = {
    count: notes.length,
    titles: notes.map(entry => deriveNoteName(entry.note).slice(0, MAX_TITLE_LENGTH)),
    droppedLinks: Number.isFinite(record.summary?.droppedLinks)
      ? Math.max(0, Math.trunc(record.summary.droppedLinks)) : 0,
    droppedWaypoints: Number.isFinite(record.summary?.droppedWaypoints)
      ? Math.max(0, Math.trunc(record.summary.droppedWaypoints)) : 0
  };
  if (!Number.isFinite(clean.createdAt)) clean.createdAt = Date.now();
  return clean;
}
