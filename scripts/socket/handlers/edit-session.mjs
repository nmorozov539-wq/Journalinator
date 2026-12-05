import {
  authorityEpoch, authoritySnapshot, bodySequenceHighWater, broadcastLeaseChanged,
  broadcastPreview, broadcastRevoked, checkBodySequence, consumeLease, getAuthorityPreview, grantLease,
  heartbeat as heartbeatLease, initializeAuthority, leaseFor, noteBodyHash,
  recordBodySequence, releaseLease, seedBodySequence, setAuthorityRevision, setPreview
} from "../../edit-session.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { templateMetaForBody } from "../../editor/session.mjs";
import { noteSchemaProblem } from "../../store/schema-guard.mjs";
import {
  MAX_EVENT_IDS, MAX_NOTE_BODY_LENGTH, allSharedNoteList, applyGeometryPatch,
  cleanGeometry, deepClone, layoutPage, leaseOwnsTarget, notePageIn, replyBase,
  requestIdOf, senderIsGM, senderOwnsLease, sessionIdOf, sharedWorldWritable
} from "../core.mjs";
import { createV2NotePage } from "./notes.mjs";

function publicLeaseFor(noteId) {
  return authoritySnapshot(noteId)[0]?.lease ?? null;
}

function rejectedBody(requestId, senderUserId, noteId, reason, revision, receipt) {
  return {
    type: "noteSaveRejected",
    ...replyBase(requestId, senderUserId, noteId),
    reason,
    revision: Number.isInteger(revision) ? revision : 0,
    ...(receipt ? { receipt } : {})
  };
}

function cleanEventIds(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_EVENT_IDS) return null;
  if (value.some(id => typeof id !== "string" || !id || id.length > 100)) return null;
  return [...new Set(value)];
}

export async function handleCreateNote(shared, message, senderUserId) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  if (!sharedWorldWritable(shared)) {
    return {
      type: "noteCreateRejected",
      ...replyBase(requestId, senderUserId, null),
      reason: "incompatible"
    };
  }
  const created = await createV2NotePage(shared, message, senderUserId);
  if (created.error) {
    return {
      type: "noteCreateRejected",
      ...replyBase(requestId, senderUserId, null),
      reason: created.error
    };
  }

  const { page, card, skin } = created;
  const reply = {
    type: "noteCreated",
    ...replyBase(requestId, senderUserId, page.id),
    revision: 0,
    body: page.system.body,
    layout: page.system.layout,
    skin,
    template: normalizeTemplateMeta(page.system.template),
    ...(created.creationTypeId ? { creationTypeId: created.creationTypeId } : {}),
    ...(page.system.appearance && typeof page.system.appearance === "object"
      ? { appearance: deepClone(page.system.appearance) } : {}),
    card,
    authorId: page.system.authorId,
    createdAt: page.system.createdAt,
    updatedAt: page.system.updatedAt,
    attachment: deepClone(page.system.attachment ?? null),
    links: deepClone(page.system.links ?? []),
    deleted: page.system.deleted ?? false,
    lastSave: page.system.lastSave ? deepClone(page.system.lastSave) : null
  };

  if (message.requestEdit === true) {
    const session = sessionIdOf(message.clientSessionId) ?? requestId;
    const user = game.users.get(senderUserId);
    const grant = grantLease({
      noteId: page.id,
      userId: senderUserId,
      userName: user?.name ?? "",
      userColor: user?.color ?? "",
      clientSessionId: session,
      requestId,
      revision: 0
    });
    if (grant.lease) {
      reply.lease = grant.lease;
      reply.lastSequence = bodySequenceHighWater(page.id, session);
      reply.expiresAt = grant.expiresAt;
      broadcastLeaseChanged(page.id, publicLeaseFor(page.id), null, authorityEpoch());
      Hooks.callAll("journalinatorNoteEditBegan", {
        noteId: page.id,
        authorId: senderUserId,
        revision: 0,
        body: page.system.body
      });
    }
  }
  return reply;
}

export async function handleBeginNoteEdit(shared, message, senderUserId) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  const deny = (reason, extra = {}) => ({
    type: "noteEditDenied",
    ...replyBase(requestId, senderUserId, message.noteId),
    reason,
    ...extra
  });

  if (!sharedWorldWritable(shared)) return deny("incompatible");
  if (typeof message.noteId !== "string") return deny("missing");
  const page = notePageIn(shared, message.noteId);
  if (!page) return deny("missing");
  const problem = noteSchemaProblem(page);
  if (problem) return deny("incompatible");
  if (page.system.deleted) return deny("trashed");

  const session = sessionIdOf(message.clientSessionId);
  if (!session) return deny("invalid");
  const user = game.users.get(senderUserId);
  if (!user) return deny("invalid");

  const grant = grantLease({
    noteId: page.id,
    userId: senderUserId,
    userName: user.name ?? "",
    userColor: user.color ?? "",
    clientSessionId: session,
    requestId,
    revision: page.system.revision
  });
  if (!grant.lease) {
    return deny(grant.reason ?? "locked", grant.holder ? { holder: grant.holder } : {});
  }

  setAuthorityRevision(page.id, page.system.revision);
  if (!grant.existing) {
    broadcastLeaseChanged(page.id, publicLeaseFor(page.id), null, authorityEpoch());
    Hooks.callAll("journalinatorNoteEditBegan", {
      noteId: page.id,
      authorId: senderUserId,
      revision: page.system.revision,
      body: page.system.body
    });
  }

  return {
    type: "noteEditGranted",
    ...replyBase(requestId, senderUserId, page.id),
    lease: grant.lease,
    revision: page.system.revision,
    body: page.system.body,
    layout: page.system.layout,
    skin: page.system.skin,
    template: normalizeTemplateMeta(page.system.template),
    deleted: false,
    lastSave: page.system.lastSave ?? null,
    lastSequence: bodySequenceHighWater(page.id, session),
    expiresAt: grant.expiresAt
  };
}

export function handleNoteHeartbeat(shared, message, senderUserId) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  const lease = message.lease;
  const result = senderOwnsLease(lease, senderUserId)
    ? heartbeatLease(lease)
    : { ok: false, reason: "leaseLost" };
  if (!result.ok) {
    if (lease && typeof lease.noteId === "string") {
      // A stale heartbeat (same user's old tab, or a token superseded by force/re-grant)
      // must not clear a newer authoritative lease from every client mirror. Only revoke
      // when authority has no lease left or still holds exactly this lease.
      const current = leaseFor(lease.noteId);
      const authorityGone = !current
        || (current.leaseToken === lease.leaseToken
          && current.clientSessionId === lease.clientSessionId
          && current.userId === lease.userId);
      if (authorityGone) {
        const page = notePageIn(shared, lease.noteId);
        broadcastRevoked({
          noteId: lease.noteId,
          leaseToken: lease.leaseToken,
          gmEpoch: lease.gmEpoch,
          reason: result.reason === "failover" ? "failover" : "expired",
          revision: page?.system?.revision ?? 0
        });
        broadcastLeaseChanged(lease.noteId, null, null, authorityEpoch());
      }
    }
    return null;
  }

  const page = notePageIn(shared, lease.noteId);
  if (!page || page.system.deleted) {
    broadcastRevoked({
      noteId: lease.noteId,
      leaseToken: lease.leaseToken,
      gmEpoch: lease.gmEpoch,
      reason: "ended",
      revision: page?.system?.revision ?? 0
    });
    return null;
  }
  setAuthorityRevision(page.id, page.system.revision);
  return {
    type: "noteEditHeartbeatAck",
    ...replyBase(requestId, senderUserId, page.id),
    leaseToken: lease.leaseToken,
    gmEpoch: authorityEpoch(),
    revision: page.system.revision,
    expiresAt: result.expiresAt
  };
}

export function handlePreview(shared, message, senderUserId) {
  const lease = message.lease;
  if (!senderOwnsLease(lease, senderUserId)) return null;
  const result = setPreview(lease, message.sequence, message.body);
  if (!result.ok) return null;
  const page = notePageIn(shared, lease.noteId);
  if (!page || page.system.deleted) return null;
  broadcastPreview(result.preview, senderUserId);
  return null;
}

export async function performBodySave(shared, message, senderUserId) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  const noteId = message.noteId;
  const page = notePageIn(shared, noteId);
  if (!sharedWorldWritable(shared)) {
    return rejectedBody(requestId, senderUserId, noteId, "incompatible", page?.system.revision ?? 0);
  }
  if (!page) return rejectedBody(requestId, senderUserId, noteId, "missing", 0);
  const problem = noteSchemaProblem(page);
  if (problem) return rejectedBody(requestId, senderUserId, noteId, "incompatible", page.system.revision ?? 0);
  if (page.system.deleted) return rejectedBody(requestId, senderUserId, noteId, "trashed", page.system.revision ?? 0);

  const lease = message.lease;
  if (!leaseOwnsTarget(lease, noteId, senderUserId)) {
    return rejectedBody(requestId, senderUserId, noteId, "leaseLost", page.system.revision ?? 0,
      page.system.lastSave ?? undefined);
  }

  const sequence = message.sequence;
  const baseRevision = message.baseRevision;
  const body = message.body;
  if (!Number.isInteger(sequence) || sequence < 0) {
    return rejectedBody(requestId, senderUserId, noteId, "invalid", page.system.revision ?? 0);
  }
  if (!Number.isInteger(baseRevision) || baseRevision < 0) {
    return rejectedBody(requestId, senderUserId, noteId, "invalid", page.system.revision ?? 0);
  }
  if (typeof body !== "string") {
    return rejectedBody(requestId, senderUserId, noteId, "invalid", page.system.revision ?? 0);
  }
  if (body.length > MAX_NOTE_BODY_LENGTH) {
    return rejectedBody(requestId, senderUserId, noteId, "tooLarge", page.system.revision ?? 0);
  }
  const eventIds = cleanEventIds(message.eventIds);
  if (eventIds === null) {
    return rejectedBody(requestId, senderUserId, noteId, "invalid", page.system.revision ?? 0);
  }
  const geometry = cleanGeometry(message.geometry);
  if (geometry === null) {
    return rejectedBody(requestId, senderUserId, noteId, "invalid", page.system.revision ?? 0);
  }
  const layout = geometry ? layoutPage(shared) : null;
  if (geometry && (!layout || !layout.system.cards?.[noteId])) {
    return rejectedBody(requestId, senderUserId, noteId, "invalid", page.system.revision ?? 0);
  }

  // Metadata follows the parsed structure, never line presence alone. An existing note
  // without template metadata can never gain placeholders from a body/autosave payload.
  const nextTemplate = templateMetaForBody(body, normalizeTemplateMeta(page.system.template), {
    selectedLayout: page.system.layout === "profile" ? "profile" : "plain"
  });

  const bodyHash = noteBodyHash(body);
  const currentRevision = page.system.revision ?? 0;
  const previousBody = page.system.body ?? "";
  const last = page.system.lastSave;

  // The persisted receipt only remembers the last changed body. Seed the per-session high-water
  // mark so a no-op ack or an idempotent re-begin cannot hide a reused sequence after reload.
  if (last && last.clientSessionId === lease.clientSessionId) {
    seedBodySequence(noteId, lease.clientSessionId, last);
  }
  const sequenceCheck = checkBodySequence(
    noteId, lease.clientSessionId, sequence, bodyHash, requestId
  );
  if (!sequenceCheck.ok) {
    return rejectedBody(requestId, senderUserId, noteId, "sequenceOutOfOrder", currentRevision, last);
  }
  if (sequenceCheck.replay) {
    return {
      type: "noteSaveAck",
      ...replyBase(requestId, senderUserId, noteId),
      leaseToken: lease.leaseToken,
      gmEpoch: authorityEpoch(),
      revision: sequenceCheck.mark.revision,
      sequence: sequenceCheck.mark.sequence,
      bodyHash: sequenceCheck.mark.bodyHash,
      acceptedAt: Date.now(),
      ...(last && last.requestId === requestId ? { receipt: last } : {})
    };
  }

  if (body === previousBody) {
    recordBodySequence(noteId, lease.clientSessionId, {
      sequence, bodyHash, requestId, revision: currentRevision
    });
    return {
      type: "noteSaveAck",
      ...replyBase(requestId, senderUserId, noteId),
      leaseToken: lease.leaseToken,
      gmEpoch: authorityEpoch(),
      revision: currentRevision,
      sequence,
      bodyHash,
      acceptedAt: Date.now(),
      ...(last ? { receipt: last } : {})
    };
  }

  if (baseRevision !== currentRevision) {
    return rejectedBody(requestId, senderUserId, noteId, "staleRevision", currentRevision, last ?? undefined);
  }

  const revision = currentRevision + 1;
  const acceptedAt = Date.now();
  const saveIdentity = {
    requestId,
    clientSessionId: lease.clientSessionId,
    sequence,
    revision,
    bodyHash,
    at: acceptedAt,
    eventIds
  };
  try {
    if (geometry) await applyGeometryPatch(layout, noteId, geometry);
    await page.update({
      "system.body": body,
      "system.revision": revision,
      "system.updatedAt": acceptedAt,
      "system.template": nextTemplate,
      "system.lastSave": saveIdentity
    });
  } catch (err) {
    console.error("Journalinator: note body save failed", err);
    return rejectedBody(requestId, senderUserId, noteId, "invalid", page.system.revision ?? currentRevision);
  }

  setAuthorityRevision(noteId, revision);
  recordBodySequence(noteId, lease.clientSessionId, {
    sequence, bodyHash, requestId, revision
  });
  Hooks.callAll("journalinatorNoteSaved", {
    noteId,
    page,
    previousBody,
    body,
    previousRevision: currentRevision,
    revision,
    authorId: senderUserId,
    saveIdentity
  });
  return {
    type: "noteSaveAck",
    ...replyBase(requestId, senderUserId, noteId),
    leaseToken: lease.leaseToken,
    gmEpoch: authorityEpoch(),
    revision,
    sequence,
    bodyHash,
    acceptedAt,
    receipt: saveIdentity
  };
}

export async function handleEndNoteEdit(shared, message, senderUserId) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  const lease = message.lease;
  // A lease is scoped to its own note. A mismatched target ends nothing, releases nothing and
  // broadcasts nothing; the reply reports the requested page's revision read-only.
  const targetPage = notePageIn(shared, message.noteId);
  const ended = (noteId, revision, saved, released) => ({
    type: "noteEditEnded",
    ...replyBase(requestId, senderUserId, noteId),
    revision,
    saved,
    released
  });
  if (!leaseOwnsTarget(lease, message.noteId, senderUserId)) {
    return ended(message.noteId, targetPage?.system?.revision ?? 0, false, false);
  }
  const noteId = lease.noteId;
  const page = notePageIn(shared, noteId);
  if (!page) return ended(noteId, 0, false, false);
  if (noteSchemaProblem(page)) {
    return ended(noteId, page.system.revision ?? 0, false, false);
  }

  const priorRevision = page.system.revision ?? 0;
  let saved = false;
  if (message.body !== undefined) {
    const flush = await performBodySave(shared, {
      ...message,
      noteId,
      requestId,
      sequence: message.sequence ?? 0,
      baseRevision: message.baseRevision ?? priorRevision
    }, senderUserId);
    if (flush.type === "noteSaveRejected") return flush;
    saved = flush.revision > priorRevision;
  }

  const revision = page.system.revision ?? priorRevision;
  const released = releaseLease(lease, "ended").ok;
  broadcastRevoked({
    noteId,
    leaseToken: lease.leaseToken,
    gmEpoch: authorityEpoch(),
    reason: "ended",
    revision
  });
  broadcastLeaseChanged(noteId, null, null, authorityEpoch());
  Hooks.callAll("journalinatorNoteEditEnded", {
    noteId,
    authorId: senderUserId,
    revision,
    saved
  });
  return ended(noteId, revision, saved, released);
}

export function handleForceUnlock(shared, message, senderUserId) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  if (!senderIsGM(senderUserId)) {
    return {
      type: "noteEditDenied",
      ...replyBase(requestId, senderUserId, message.noteId),
      reason: "invalid"
    };
  }
  const page = notePageIn(shared, message.noteId);
  const revision = page?.system.revision ?? 0;
  const previous = leaseFor(message.noteId);
  if (previous) {
    consumeLease(message.noteId);
    broadcastRevoked({
      noteId: message.noteId,
      leaseToken: previous.leaseToken,
      gmEpoch: authorityEpoch(),
      reason: "forced",
      revision,
      byUserId: senderUserId
    });
    broadcastLeaseChanged(message.noteId, null, null, authorityEpoch());
    Hooks.callAll("journalinatorNoteForceUnlocked", {
      noteId: message.noteId,
      previousUserId: previous.userId,
      byUserId: senderUserId
    });
  }
  return {
    type: "noteEditForced",
    ...replyBase(requestId, senderUserId, message.noteId),
    previousLease: previous,
    revision,
    byUserId: senderUserId
  };
}

export function handleEditState(shared, message, senderUserId) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  if (!authorityEpoch()) initializeAuthority();
  const singleNoteId = typeof message.noteId === "string" ? message.noteId : null;
  const pages = message.noteId === undefined
    ? allSharedNoteList(shared)
    : [notePageIn(shared, message.noteId)].filter(Boolean);
  const notes = pages.map(page => {
    const snapshot = authoritySnapshot(page.id)[0];
    return {
      noteId: page.id,
      revision: Number.isInteger(page.system.revision) ? page.system.revision : 0,
      deleted: !!page.system.deleted,
      template: normalizeTemplateMeta(page.system.template),
      lease: snapshot?.lease ?? null,
      preview: getAuthorityPreview(page.id),
      // A single requested note includes its body so timeout/conflict reconciliation sees
      // one authoritative snapshot. Bulk lease-state requests stay body-free.
      ...(singleNoteId === page.id ? {
        body: typeof page.system.body === "string" ? page.system.body : "",
        layout: page.system.layout === "profile" ? "profile" : "plain",
        skin: page.system.skin ?? null
      } : {})
    };
  });
  return {
    type: "noteEditState",
    requestId,
    forUserId: senderUserId,
    gmEpoch: authorityEpoch(),
    at: Date.now(),
    notes
  };
}
