/**
 * Direct-mode attachment updates.
 *
 * Attachment settings are per-note presentation fields:
 *
 *   system.attachment.mainSnapRadius
 *   system.attachment.minorSnapRadius
 *   system.attachment.pinStyle
 *   system.attachment.mainPinEnabled
 *
 * The relay handler applies them through `commitSharedGraph`, which snapshots every page (and,
 * for main-pin changes, layout anchors/links) and restores the whole snapshot on failure. Direct
 * mode has no serialized GM, so that rollback could erase an unrelated concurrent write. This
 * module therefore writes only the keys the request names:
 *
 * - radii/style: one `system.attachment.<field>` write per requested field, per note;
 * - `mainPinEnabled: true`: one narrow `system.cards.<noteId>.anchors.main` write plus explicit
 *   deletion markers for only the minor anchors `addMainAnchor` drops to stay within
 *   `MAX_CARD_ANCHORS`. The card's registry is never replaced, so a concurrent minor-anchor add
 *   survives. Cards that are already over the anchor cap are refused for this field instead of
 *   being broadly rewritten. The attachment flag is a separate write.
 * - `mainPinEnabled: false`: unreferenced notes use one narrow flag write. Referenced notes
 *   redistribute endpoints through a durable direct pin operation before disabling the flag.
 *
 * Every note is independent: a locked, trashed, missing or failing note does not roll back notes
 * or fields that already landed. There is deliberately no snapshot, no restore and no call to
 * `commitSharedGraph` here.
 */

import { assertUnlocked } from "../edit-session.mjs";
import { MAX_CARD_ANCHORS, sanitizeCardAnchors } from "../presentation.mjs";
import {
  DOCUMENT_ID_RE, MAX_NOTE_BATCH, MODULE_ID, addMainAnchor, layoutPage,
  sanitizeAttachmentFields, sharedWorldWritable
} from "./core.mjs";
import { commitDirectWrite } from "./direct-persistence.mjs";
import { handleDirectSetMainPinEnabled, DIRECT_MAIN_PIN_UNSUPPORTED } from "./direct-pins.mjs";

/** Command this module owns once the controller wires the direct dispatcher. */
export const DIRECT_ATTACHMENT_TYPES = Object.freeze(["setNoteAttachment"]);

/** Fields accepted by the narrow direct attachment command. */
export const DIRECT_ATTACHMENT_FIELDS = Object.freeze([
  "mainPinEnabled", "mainSnapRadius", "minorSnapRadius", "pinStyle"
]);

/**
 * Reason for the referenced-pin case, whose endpoint redistribution is still gated.
 */
export const MAIN_PIN_DISABLE_REASON = DIRECT_MAIN_PIN_UNSUPPORTED;

const ALLOWED_FIELDS = new Set(DIRECT_ATTACHMENT_FIELDS);
const NOTE_TYPE = `${MODULE_ID}.note`;

function makeResult(ok, fields = {}) {
  const partial = fields.partial === true;
  return {
    type: ok ? "noteAttachmentApplied" : partial ? "noteAttachmentPartial" : "noteAttachmentRejected",
    ok,
    partial,
    ...fields
  };
}

function emptyFailure(noteIds, reason, extra = {}) {
  return makeResult(false, {
    noteIds,
    applied: [],
    failed: noteIds.map(noteId => ({ noteId, reason, failedFields: [] })),
    partialNotes: [],
    results: [],
    refusedFields: [],
    partial: false,
    reason,
    ...extra
  });
}

/**
 * Reuses `sanitizeAttachmentFields` for radii/pin-style validation, so bounds and value rules
 * cannot drift from the relay path. `mainPinEnabled` is validated here because the relay generic
 * sanitizer deliberately omits it.
 *
 * Unknown keys, malformed payloads and any invalid value reject the whole request before a write;
 * this mirrors the relay's "reject unknown fields" rule. Accepted radii are clamped by the shared
 * sanitizer.
 */
export function sanitizeDirectAttachmentFields(fields) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    return { ok: false, reason: "invalidFields" };
  }
  const keys = Object.keys(fields);
  const unknown = keys.filter(key => !ALLOWED_FIELDS.has(key));
  if (unknown.length) return { ok: false, reason: "unknownField", unknownFields: unknown };
  if (!keys.length) return { ok: false, reason: "invalidFields" };

  if (fields.mainPinEnabled === false) return { ok:false, reason:"mainPinPermanent", field:"mainPinEnabled" };
  const hasMainPin = Object.hasOwn(fields, "mainPinEnabled");
  if (hasMainPin && typeof fields.mainPinEnabled !== "boolean") {
    return { ok: false, reason: "invalidFieldValue", field: "mainPinEnabled" };
  }

  const rest = {};
  for (const key of keys) {
    if (key !== "mainPinEnabled") rest[key] = fields[key];
  }
  let clean = {};
  if (Object.keys(rest).length) {
    const validated = sanitizeAttachmentFields(rest);
    if (!validated) return { ok: false, reason: "invalidFieldValue", field: Object.keys(rest).join(",") };
    clean = validated;
  }
  if (hasMainPin) clean.mainPinEnabled = fields.mainPinEnabled;
  return { ok: true, fields: clean };
}

function requestedNoteIds(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_NOTE_BATCH) return null;
  const noteIds = [];
  for (const noteId of value) {
    if (typeof noteId !== "string" || !DOCUMENT_ID_RE.test(noteId)) return null;
    // The relay path tolerates a repeated id; direct mode de-duplicates so one note is never
    // written twice in one request and the outcome still names each note once.
    if (!noteIds.includes(noteId)) noteIds.push(noteId);
  }
  return noteIds;
}

function failedFieldsFor(fields, reason) {
  return Object.keys(fields).map(field => ({ field, reason }));
}

function notePage(shared, noteId) {
  const page = shared?.pages?.get?.(noteId) ?? null;
  return page?.type === NOTE_TYPE ? page : null;
}

/**
 * Write exactly one attachment field. A dotted key leaves every other attachment key in place, so
 * two clients changing different fields merge instead of replacing the whole object.
 */
async function writeAttachmentField(page, field, value) {
  const outcome = await commitDirectWrite({
    pages: [[page, { [`system.attachment.${field}`]: value }]]
  });
  return outcome.ok ? { ok: true } : { ok: false, reason: outcome.failed?.reason ?? "rejected" };
}

/**
 * Enabling the main pin is narrow: only this card's canonical main anchor key, the exact minor
 * keys the cap forces out, and this note's one attachment flag are written. Link arrays, other
 * cards, pins, labels and any concurrently added minor anchors are untouched.
 *
 * `addMainAnchor` sanitizes the registry in memory to decide which valid minors exceed the cap.
 * We use that decision only to emit per-key writes, never to replace `anchors`. If the stored
 * registry already holds more valid minors than the cap allows, the cleanup is no longer a single
 * overflow decision, so enabling is refused with `anchorCapacity`.
 *
 * Ordering is deliberate: the anchor is written first. If the attachment write then fails, the
 * note still reads as disabled, so projection hides the anchor. The reverse order could leave a
 * note claiming a main pin that has no anchor.
 */
function validMinorAnchorIds(anchors) {
  const ids = [];
  for (const id of Object.keys(anchors)) {
    if (id === "main") continue;
    // Reuse the canonical validator so ids/coordinates match `sanitizeCardAnchors` exactly.
    const single = sanitizeCardAnchors({ [id]: anchors[id] });
    if (single[id]?.kind === "minor") ids.push(id);
  }
  return ids;
}

async function enableMainPin(shared, page, senderUserId) {
  const layout = layoutPage(shared);
  const card = layout?.system?.cards?.[page.id];
  if (!layout || !card || typeof card !== "object" || Array.isArray(card)) {
    return { ok: false, reason: "missingCard" };
  }

  const before = card.anchors && typeof card.anchors === "object" && !Array.isArray(card.anchors)
    ? card.anchors : {};
  const minorIds = validMinorAnchorIds(before);
  // A card already beyond the cap cannot be repaired by adding a main pin without a broad choice
  // about which existing minors to discard. Refuse just this field instead of replacing the map.
  if (minorIds.length > MAX_CARD_ANCHORS) {
    return { ok: false, reason: "anchorCapacity" };
  }

  const next = addMainAnchor(before, page.system?.authorId ?? senderUserId);
  const nextMinorIds = new Set(
    Object.keys(next).filter(id => next[id]?.kind === "minor")
  );
  const removedMinorIds = minorIds.filter(id => !nextMinorIds.has(id));
  const mainChanged = JSON.stringify(before.main ?? null) !== JSON.stringify(next.main ?? null);

  const changes = {};
  if (mainChanged) changes[`system.cards.${page.id}.anchors.main`] = next.main;
  for (const id of removedMinorIds) {
    // Only ids observed before the read are deleted. A minor added concurrently keeps its key.
    changes[`system.cards.${page.id}.anchors.-=${id}`] = null;
  }

  let anchorApplied = false;
  if (Object.keys(changes).length) {
    const write = await commitDirectWrite({ layout, layoutChanges: changes });
    if (!write.ok) {
      return { ok: false, reason: write.failed?.reason ?? "rejected", anchorApplied: false };
    }
    anchorApplied = true;
  }

  // A stored `true` is already the requested state; an absent/false value still needs the flag.
  if (page.system?.attachment?.mainPinEnabled !== true) {
    const write = await commitDirectWrite({
      pages: [[page, { "system.attachment.mainPinEnabled": true }]]
    });
    if (!write.ok) {
      return {
        ok: false,
        reason: write.failed?.reason ?? "rejected",
        anchorApplied
      };
    }
  }
  return { ok: true, anchorApplied };
}

/** Apply the accepted fields to one live note, independently, and report field-level outcomes. */
async function updateOne(shared, page, fields, senderUserId) {
  const appliedFields = [];
  const failedFields = [];
  let historyChanges = [];

  for (const [field, value] of Object.entries(fields)) {
    if (field === "mainPinEnabled") continue;
    const write = await writeAttachmentField(page, field, value);
    if (write.ok) appliedFields.push(field);
    else failedFields.push({ field, reason: write.reason });
  }

  if (Object.hasOwn(fields, "mainPinEnabled")) {
    if (fields.mainPinEnabled === false) {
      const disabled = await handleDirectSetMainPinEnabled(shared,
        { noteId: page.id, enabled: false }, senderUserId);
      if (disabled.ok) {
        appliedFields.push("mainPinEnabled");
        historyChanges = disabled.historyChanges ?? [];
      }
      else failedFields.push({ field: "mainPinEnabled", reason: disabled.reason });
    } else {
      const enabled = await enableMainPin(shared, page, senderUserId);
      if (enabled.ok) appliedFields.push("mainPinEnabled");
      else failedFields.push({ field: "mainPinEnabled", reason: enabled.reason });
    }
  }

  const ok = failedFields.length === 0;
  return {
    noteId: page.id,
    ok,
    partial: !ok && appliedFields.length > 0,
    appliedFields,
    failedFields,
    historyChanges
  };
}

/**
 * Summarize per-note outcomes. `applied` names fully applied notes only; `partialNotes` names
 * notes with at least one durable field and at least one failed field; `failed` names notes where
 * nothing landed. Partial is true only when something actually progressed.
 */
function summarize(noteIds, results, refusedFields = []) {
  const applied = results.filter(result => result.ok).map(result => result.noteId);
  const partialNotes = results.filter(result => result.partial).map(result => ({
    noteId: result.noteId,
    appliedFields: result.appliedFields,
    failedFields: result.failedFields,
    reason: result.failedFields[0]?.reason ?? "partial"
  }));
  const failed = results.filter(result => !result.ok && !result.partial).map(result => ({
    noteId: result.noteId,
    reason: result.failedFields[0]?.reason ?? "rejected",
    failedFields: result.failedFields
  }));
  const allOk = results.every(result => result.ok) && refusedFields.length === 0;
  const partial = !allOk && (applied.length > 0 || partialNotes.length > 0);
  return makeResult(allOk, {
    noteIds,
    applied,
    failed,
    partialNotes,
    results,
    refusedFields,
    partial,
    historyChanges: results.flatMap(result => result.historyChanges ?? [])
  });
}

/**
 * Apply one narrow attachment patch to one or more live shared notes.
 *
 * Gates, in order:
 * 1. command payload (`noteIds`, `fields`), unknown fields and value bounds;
 * 2. the shared-world schema gate (any incompatible note/layout makes the journal read-only);
 * 3. per note: live shared note type, not trashed, local edit lease.
 */
export async function handleDirectSetNoteAttachment(shared, message, senderUserId) {
  const noteIds = requestedNoteIds(message?.noteIds);
  if (!noteIds) {
    return emptyFailure(
      Array.isArray(message?.noteIds) ? message.noteIds : [],
      "invalidNoteIds"
    );
  }

  const sanitized = sanitizeDirectAttachmentFields(message?.fields);
  if (!sanitized.ok) {
    return emptyFailure(noteIds, sanitized.reason, {
      ...(sanitized.unknownFields ? { unknownFields: sanitized.unknownFields } : {}),
      ...(sanitized.field ? { field: sanitized.field } : {})
    });
  }
  const fields = sanitized.fields;

  if (!sharedWorldWritable(shared)) return emptyFailure(noteIds, "incompatible");

  const results = [];
  for (const noteId of noteIds) {
    const page = notePage(shared, noteId);
    if (!page) {
      results.push({
        noteId, ok: false, partial: false, appliedFields: [],
        failedFields: failedFieldsFor(fields, "missing")
      });
      continue;
    }
    if (page.system?.deleted) {
      results.push({
        noteId, ok: false, partial: false, appliedFields: [],
        failedFields: failedFieldsFor(fields, "trashed")
      });
      continue;
    }
    if (!assertUnlocked([noteId]).ok) {
      results.push({
        noteId, ok: false, partial: false, appliedFields: [],
        failedFields: failedFieldsFor(fields, "locked")
      });
      continue;
    }
    results.push(await updateOne(shared, page, fields, senderUserId));
  }

  return summarize(noteIds, results, []);
}

/** Diagnostic summary for the direct capability list. */
export function directAttachmentCapabilities() {
  return {
    supported: [...DIRECT_ATTACHMENT_TYPES],
    fields: [...DIRECT_ATTACHMENT_FIELDS],
    refusedValues: [],
    gatedValues: []
  };
}
