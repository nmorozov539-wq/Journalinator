/**
 * Direct-mode shared appearance operations.
 *
 * These helpers own the narrow keyed writers used when the world is in direct write
 * mode: a shared note's single `system.appearance` key and a shared link/anchor/pin
 * target's own keyed appearance path. They never relay an `applyAppearance` message,
 * never replace whole layout/link maps, and never touch world background/interface
 * publication. Authority checks (direct mode, writable, schema state, locks, lease
 * preconditions and target visibility) stay with the caller/adapter; this module
 * validates the target/source and revision contract before and after the one write.
 *
 * `getNotePage` is injected so the module has no store dependency; pin-link endpoint
 * resolution only looks up the referenced note ids instead of scanning every note.
 */
import { isSafeObjectKey, own } from "../board/keys.mjs";
import { readLinks } from "../board/link-store.mjs";
import { planPatchLink } from "../board/link-write.mjs";
import { readBoardPin } from "../board/pin-merge.mjs";
import { nextEnvelopeFromPlan, planAppearancePatch } from "./storage.mjs";
import { recordDirectAppearanceWrite } from "../direct-history-appearance.mjs";

function cloneRaw(value) {
  if (value === undefined || value === null) return null;
  return JSON.parse(JSON.stringify(value));
}

function appearanceRequestId() {
  return globalThis.foundry?.utils?.randomID?.() ?? globalThis.crypto?.randomUUID?.()
    ?? `appearance-${Date.now()}`;
}

/** Stored appearance envelope revision, or 0 for an absent/unreadable envelope. */
function storedAppearanceRevision(rawEnvelope) {
  return Number.isInteger(rawEnvelope?.revision) ? rawEnvelope.revision : 0;
}

function expectedRevisionOf(value) {
  if (value === null) return null;
  return Number.isInteger(value) ? value : 0;
}

function directAppearanceFailure(error) {
  const message = String(error?.message ?? error ?? "").toLowerCase();
  return /not authorized|permission|forbidden|access denied|lacks permission/.test(message)
    ? "forbidden" : "storage-failed";
}

function lockedNote(ids, isNoteLocked) {
  return typeof isNoteLocked === "function"
    && (Array.isArray(ids) ? ids : [ids]).some(noteId =>
      typeof noteId === "string" && noteId && isNoteLocked(noteId) === true);
}

function directAppearancePlanReason(error) {
  const code = error?.code;
  return code === "staleRevision" ? "staleRevision"
    : code === "unsupported-version" ? "unsupported-version"
      : code === "forbidden" ? "forbidden"
        : code === "missing-target" ? "missing" : "invalid";
}

/**
 * Plan one direct-mode note appearance write.
 *
 * A note's canonical appearance lives under a single page key (`system.appearance`).
 * This validates the same target/patch/revision contract as the relay handler and
 * returns the exact next envelope without touching storage. It deliberately accepts
 * only a shared `note` target: world background/interface publication, links, pins
 * and sub-boards use their own paths.
 */
export function planDirectNoteAppearance({
  page, target, patch, expectedRevision = 0, actorId = null, requestId = "plan",
  isNoteLocked = null
} = {}) {
  if (!page || page.type !== "fvtt-journalinator.note"
      || target?.kind !== "note" || target?.board !== "shared"
      || target.noteId !== page.id) {
    return { ok: false, changed: false, reason: "invalid" };
  }
  if (page.system?.deleted != null) return { ok: false, changed: false, reason: "missing" };
  if (lockedNote(target.noteId, isNoteLocked)) {
    return { ok: false, changed: false, reason: "locked" };
  }
  const plan = planAppearancePatch({
    target,
    rawEnvelope: page.system?.appearance ?? null,
    patch,
    expectedRevision: expectedRevisionOf(expectedRevision),
    leasePresent: true,
    actorId,
    aggregateKey: "note"
  });
  if (!plan.ok) {
    const code = plan.error?.code;
    return {
      ok: false,
      changed: false,
      reason: code === "staleRevision" ? "staleRevision"
        : code === "unsupported-version" ? "unsupported-version"
          : code === "forbidden" ? "forbidden"
            : code === "missing-target" ? "missing" : "invalid"
    };
  }
  if (!plan.changed) {
    return { ok: true, changed: false, revision: plan.revision, envelope: null };
  }
  return {
    ok: true,
    changed: true,
    revision: plan.revision + 1,
    envelope: nextEnvelopeFromPlan(plan, { requestId, actorId })
  };
}

/**
 * Apply one narrow direct-mode note appearance write and verify the stored envelope.
 *
 * Only `system.appearance` and `system.updatedAt` are written, on the single note page.
 * A successful `Document.update` that is immediately replaced by another writer is
 * reported as uncertain rather than as success. A stale local revision is retried once
 * against the current envelope only when `retryStale` is enabled (internal quick
 * controls); public API writes disable that retry so stale revisions stay explicit.
 * Nothing is ever rolled back to a snapshot, and no unrelated document is touched.
 */
export async function applyDirectNoteAppearance(page, {
  target, patch, expectedRevision = 0, actorId = null,
  requestId = appearanceRequestId(), retryStale = true,
  isNoteLocked = null, historyGroup = null
} = {}) {
  const planFor = revision => planDirectNoteAppearance({
    page, target, patch, expectedRevision: revision, actorId, requestId, isNoteLocked
  });
  let plan = planFor(expectedRevision);
  if (!plan.ok && plan.reason === "staleRevision" && retryStale
      && expectedRevision !== null) {
    plan = planFor(storedAppearanceRevision(page.system?.appearance));
  }
  if (!plan.ok || !plan.changed) return plan;
  const envelope = plan.envelope;
  const beforeEnvelope = cloneRaw(page.system?.appearance);
  const updatedAt = Date.now();
  try {
    await page.update({
      "system.appearance": envelope,
      "system.updatedAt": updatedAt
    });
  } catch (error) {
    console.error("Journalinator: direct note appearance write failed", error);
    return { ok: false, changed: false, reason: directAppearanceFailure(error) };
  }
  // A resolved update is not proof: confirm this request's envelope is what the page now holds.
  const stored = page.system?.appearance;
  if (!stored || stored.revision !== envelope.revision
      || stored.lastWrite?.requestId !== requestId) {
    return {
      ok: false,
      changed: false,
      revision: storedAppearanceRevision(stored),
      reason: "uncertain"
    };
  }
  recordDirectAppearanceWrite({
    page, target: "note", noteId: page.id, path: "appearance",
    before: beforeEnvelope, after: cloneRaw(stored), actorId, group: historyGroup
  });
  return { ok: true, changed: true, revision: envelope.revision, updatedAt };
}

/** Target kinds whose shared appearance lives on one keyed note/layout path. */
export const DIRECT_SHARED_APPEARANCE_KINDS = Object.freeze([
  "note-link", "pin-link", "anchor-pin", "board-pin"
]);

/** Link-store rejection mapped onto the planner's small reason vocabulary. */
function directLinkWriteReason(reason) {
  if (reason === "missing-link" || reason === "tombstoned") return "missing";
  if (reason === "unsupported-version" || reason === "unsupported-graph-version") {
    return "unsupported-version";
  }
  return "invalid";
}

/**
 * Validate one direct pin-link target against the live shared graph. Both endpoint
 * references must resolve to a live note anchor (with its main pin enabled when
 * applicable) or a live board pin; a deleted/trashed note, removed pin/anchor or
 * removed pin-link is missing. The endpoint note ids are returned so callers can
 * refuse locked notes before writing.
 */
function directPinLinkSource(page, target, getNotePage) {
  if (!isSafeObjectKey(target.linkId)) return { ok: false, reason: "invalid" };
  const link = own(page.system?.pinLinks, target.linkId);
  if (!link || typeof link !== "object") return { ok: false, reason: "missing" };
  if (typeof link.source !== "string" || typeof link.target !== "string"
      || link.source === link.target) {
    return { ok: false, reason: "missing" };
  }
  // Resolve only the referenced endpoint notes on demand instead of scanning every note
  // for each pin-link control tick.
  const liveCache = new Map();
  const loadLive = noteId => {
    if (typeof noteId !== "string" || !noteId) return null;
    if (liveCache.has(noteId)) return liveCache.get(noteId);
    let note = null;
    try {
      const page = typeof getNotePage === "function" ? getNotePage(noteId) : null;
      note = page && page.system?.deleted == null
        && (page.type === undefined || page.type === "fvtt-journalinator.note")
        ? page : null;
    } catch {
      note = null;
    }
    liveCache.set(noteId, note);
    return note;
  };
  const live = {
    has: noteId => Boolean(loadLive(noteId)),
    get: noteId => loadLive(noteId) ?? undefined
  };
  const layout = {
    pins: page.system?.pins && typeof page.system.pins === "object" ? page.system.pins : {},
    cards: page.system?.cards && typeof page.system.cards === "object" ? page.system.cards : {}
  };
  const source = readBoardPin(link.source, layout, live);
  const targetPin = readBoardPin(link.target, layout, live);
  if (!source || !targetPin) return { ok: false, reason: "missing" };
  return {
    ok: true,
    raw: link.appearance ?? null,
    link,
    noteIds: [...new Set([source.noteId, targetPin.noteId].filter(Boolean))]
  };
}

/**
 * Locate the stored appearance envelope for one direct shared graph target.
 *
 * Links are read through `readLinks`, so a legacy page and a keyed page resolve the
 * same link and its appearance. Pin links have their own explicit layout branch and
 * never fall through to board pins. Anchors and board pins are owned by the shared
 * layout card/pin maps. A mismatch between the target and the supplied page is an
 * invalid target, never a write against another page or object.
 */
function directSharedTargetSource(page, target, getNotePage = null) {
  if (!page || target?.board !== "shared") return { ok: false, reason: "invalid" };
  if (target.kind === "note-link") {
    if (page.type !== "fvtt-journalinator.note" || target.noteId !== page.id) {
      return { ok: false, reason: "invalid" };
    }
    if (!isSafeObjectKey(target.linkId)) return { ok: false, reason: "invalid" };
    if (page.system?.deleted != null) return { ok: false, reason: "missing" };
    const link = readLinks(page).find(entry => entry?.id === target.linkId) ?? null;
    if (!link || typeof link !== "object") return { ok: false, reason: "missing" };
    const noteIds = [
      target.noteId,
      link.targetId,
      ...(Array.isArray(link.routeAnchors)
        ? link.routeAnchors.map(anchor => anchor?.noteId) : [])
    ].filter(noteId => typeof noteId === "string" && noteId);
    return { ok: true, raw: link.appearance ?? null, link, noteIds: [...new Set(noteIds)] };
  }
  if (target.kind === "pin-link") {
    if (page.type !== "fvtt-journalinator.layout") return { ok: false, reason: "invalid" };
    return directPinLinkSource(page, target, getNotePage);
  }
  if (page.type !== "fvtt-journalinator.layout") return { ok: false, reason: "invalid" };
  if (target.kind === "anchor-pin") {
    if (!isSafeObjectKey(target.noteId) || !isSafeObjectKey(target.anchorId)) {
      return { ok: false, reason: "invalid" };
    }
    const anchor = own(own(page.system?.cards, target.noteId)?.anchors, target.anchorId);
    if (!anchor || typeof anchor !== "object") return { ok: false, reason: "missing" };
    return { ok: true, raw: anchor.appearance ?? null, anchor, noteIds: [target.noteId] };
  }
  if (target.kind === "board-pin") {
    if (!isSafeObjectKey(target.pinId)) return { ok: false, reason: "invalid" };
    const pin = own(page.system?.pins, target.pinId);
    if (!pin || typeof pin !== "object") return { ok: false, reason: "missing" };
    return {
      ok: true,
      raw: pin.appearance ?? null,
      pin,
      noteIds: typeof pin.noteId === "string" && pin.noteId ? [pin.noteId] : []
    };
  }
  return { ok: false, reason: "invalid" };
}

/**
 * Plan one direct-mode shared link/anchor/pin appearance write.
 *
 * The envelope contract is the relay's: `planAppearancePatch` validates the target,
 * patch and revision, and `nextEnvelopeFromPlan` produces the exact stored envelope.
 * Storage is always a single keyed path:
 *
 * - note-link: migration-aware `planPatchLink` changes, i.e. `system.linkMap.<linkId>.appearance`.
 *   A legacy page migrates in the same update; the legacy `system.links` array is never written.
 * - pin-link: `system.pinLinks.<linkId>.appearance`.
 * - anchor-pin: `system.cards.<noteId>.anchors.<anchorId>.appearance`.
 * - board-pin: `system.pins.<pinId>.appearance`.
 *
 * No whole `links`, `linkMap`, `cards`, `pins` or `pinLinks` map is ever assigned.
 */
export function planDirectSharedAppearance({
  page, target, patch, expectedRevision = 0, actorId = null, requestId = "plan",
  at = Date.now(), getNotePage = null, isNoteLocked = null
} = {}) {
  if (!DIRECT_SHARED_APPEARANCE_KINDS.includes(target?.kind)) {
    return { ok: false, changed: false, reason: "invalid" };
  }
  const source = directSharedTargetSource(page, target, getNotePage);
  if (!source.ok) return { ok: false, changed: false, reason: source.reason };
  if (lockedNote(source.noteIds ?? [], isNoteLocked)) {
    return { ok: false, changed: false, reason: "locked" };
  }
  const plan = planAppearancePatch({
    target,
    rawEnvelope: source.raw,
    patch,
    expectedRevision: expectedRevisionOf(expectedRevision),
    leasePresent: true,
    actorId,
    aggregateKey: target.kind
  });
  if (!plan.ok) {
    return { ok: false, changed: false, reason: directAppearancePlanReason(plan.error) };
  }
  if (!plan.changed) {
    return { ok: true, changed: false, revision: plan.revision, envelope: null, changes: {} };
  }
  const envelope = nextEnvelopeFromPlan(plan, { requestId, actorId });
  if (target.kind === "note-link") {
    const linkPlan = planPatchLink(
      page,
      target.linkId,
      { appearance: envelope },
      { at, by: actorId ?? "" }
    );
    if (!linkPlan.ok) {
      return { ok: false, changed: false, reason: directLinkWriteReason(linkPlan.reason) };
    }
    return {
      ok: true, changed: true, revision: envelope.revision, envelope, changes: linkPlan.changes
    };
  }
  const path = target.kind === "pin-link"
    ? `system.pinLinks.${target.linkId}.appearance`
    : target.kind === "anchor-pin"
      ? `system.cards.${target.noteId}.anchors.${target.anchorId}.appearance`
      : target.kind === "board-pin" ? `system.pins.${target.pinId}.appearance` : null;
  if (!path) return { ok: false, changed: false, reason: "invalid" };
  return {
    ok: true, changed: true, revision: envelope.revision, envelope, changes: { [path]: envelope }
  };
}

/**
 * Apply one direct-mode shared link/anchor/pin appearance write and verify the stored envelope.
 *
 * A stale local revision is retried exactly once against the current envelope when
 * `retryStale` is enabled (internal quick controls); public API writes disable that
 * retry so stale revisions stay explicit. A write that resolves but is replaced before
 * verification is `uncertain`, never success. Nothing is rolled back and no other key
 * is written.
 */
export async function applyDirectSharedAppearance(page, {
  target, patch, expectedRevision = 0, actorId = null,
  requestId = appearanceRequestId(), retryStale = true, at = Date.now(),
  isNoteLocked = null, getNotePage = null, historyGroup = null
} = {}) {
  const initialSource = directSharedTargetSource(page, target, getNotePage);
  if (!initialSource.ok) {
    return { ok: false, changed: false, reason: initialSource.reason };
  }
  if (lockedNote(initialSource.noteIds ?? [], isNoteLocked)) {
    return { ok: false, changed: false, reason: "locked" };
  }
  const planFor = revision => planDirectSharedAppearance({
    page, target, patch, expectedRevision: revision, actorId, requestId, at,
    getNotePage, isNoteLocked
  });
  let plan = planFor(expectedRevision);
  if (!plan.ok && plan.reason === "staleRevision" && retryStale
      && expectedRevision !== null) {
    const current = directSharedTargetSource(page, target, getNotePage);
    if (current.ok) plan = planFor(storedAppearanceRevision(current.raw));
  }
  if (!plan.ok || !plan.changed) return plan;
  const beforeSource = directSharedTargetSource(page, target, getNotePage);
  if (!beforeSource.ok) {
    return { ok: false, changed: false, reason: beforeSource.reason };
  }
  const beforeEnvelope = cloneRaw(beforeSource.raw);
  const updatedAt = Date.now();
  const changes = { ...plan.changes };
  if (target.kind === "note-link") changes["system.updatedAt"] = updatedAt;
  try {
    await page.update(changes);
  } catch (error) {
    console.error("Journalinator: direct shared appearance write failed", error);
    return { ok: false, changed: false, reason: directAppearanceFailure(error) };
  }
  // Confirm this request's envelope survived; a resolved update alone is not proof.
  const stored = directSharedTargetSource(page, target, getNotePage);
  const envelope = stored.ok ? stored.raw : null;
  if (!stored.ok || !envelope || envelope.revision !== plan.revision
      || envelope.lastWrite?.requestId !== requestId) {
    return {
      ok: false,
      changed: false,
      revision: storedAppearanceRevision(envelope),
      reason: "uncertain"
    };
  }
  const historyPath = target.kind === "note-link"
    ? `linkMap.${target.linkId}.appearance`
    : target.kind === "pin-link"
      ? `pinLinks.${target.linkId}.appearance`
      : target.kind === "anchor-pin"
        ? `cards.${target.noteId}.anchors.${target.anchorId}.appearance`
        : target.kind === "board-pin" ? `pins.${target.pinId}.appearance` : null;
  if (historyPath) {
    recordDirectAppearanceWrite({
      page,
      target: target.kind === "note-link" ? "note" : "layout",
      noteId: target.kind === "note-link" ? target.noteId : null,
      path: historyPath,
      before: beforeEnvelope,
      after: cloneRaw(envelope),
      actorId,
      group: historyGroup
    });
  }
  return { ok: true, changed: true, revision: envelope.revision, updatedAt };
}
