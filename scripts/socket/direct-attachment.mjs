/** Direct-mode per-note attachment field writes. */

import { assertUnlocked } from "../edit-session.mjs";
import {
  DOCUMENT_ID_RE, MAX_NOTE_BATCH, MODULE_ID,
  sanitizeAttachmentFields, sharedWorldWritable
} from "./core.mjs";
import { commitDirectWrite } from "./direct-persistence.mjs";

/** Command this module owns once the controller wires the direct dispatcher. */
export const DIRECT_ATTACHMENT_TYPES = Object.freeze(["setNoteAttachment"]);

/** Fields accepted by the narrow direct attachment command. */
export const DIRECT_ATTACHMENT_FIELDS = Object.freeze([
  "mainSnapRadius", "minorSnapRadius", "pinStyle"
]);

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

/** Validate the same attachment fields as the relay path. */
export function sanitizeDirectAttachmentFields(fields) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    return { ok: false, reason: "invalidFields" };
  }
  const keys = Object.keys(fields);
  const unknown = keys.filter(key => !ALLOWED_FIELDS.has(key));
  if (unknown.length) return { ok: false, reason: "unknownField", unknownFields: unknown };
  if (!keys.length) return { ok: false, reason: "invalidFields" };
  const clean = sanitizeAttachmentFields(fields);
  if (!clean) return { ok: false, reason: "invalidFieldValue", field: keys.join(",") };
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

/** Apply accepted fields to one live note, independently. */
async function updateOne(page, fields) {
  const appliedFields = [];
  const failedFields = [];
  for (const [field, value] of Object.entries(fields)) {
    const write = await writeAttachmentField(page, field, value);
    if (write.ok) appliedFields.push(field);
    else failedFields.push({ field, reason: write.reason });
  }
  const ok = failedFields.length === 0;
  return {
    noteId: page.id,
    ok,
    partial: !ok && appliedFields.length > 0,
    appliedFields,
    failedFields,
    historyChanges: []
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
    results.push(await updateOne(page, fields));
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
