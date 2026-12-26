import { cardAnchor, endpointWorld } from "../../board/link-endpoints.mjs";
import { MAIN_ANCHOR_ID, anchorSide, projectToEdge, validAnchorId } from "../../anchors.mjs";
import { resolveAttachment } from "../../presentation.mjs";
import {
  ROUTE_UNDO_LIMIT, hasBoardPins, hasRouteWaypoints, insertRouteWaypoint,
  removeRouteWaypointsFor, splitLinkPair
} from "../../route-notes.mjs";
import {
  applyFoundryChanges, isTombstoned, linkResolveTombstoneChanges, readLinks, readTombstones
} from "../../board/link-store.mjs";
import { keyedBase, planAddLink, planDeleteLink, planPatchLink } from "../../board/link-write.mjs";
import { planAnchorPrune } from "../../board/link-anchors.mjs";
import { LINK_MUTABLE_FIELDS, stableStringify } from "../../board/graph-ops.mjs";
import {
  DOCUMENT_ID_RE, MAX_ANCHOR_ID_LENGTH, allSharedNoteList, cardBox, deepClone, editLocked,
  fireThreadCreated, isLiveSharedNotePage, layoutPage, pinsEnabled, sanitizeRouteAnchors,
  sanitizeSharedRouteAnchors, unlockedOrReject
} from "../core.mjs";
import { notifyUser } from "../transport.mjs";
import { t } from "../../i18n.mjs";

/**
 * Direct route undo entries live on this client, are capped, and are lost on reload. Each
 * entry stores the keyed before/after state of only the link ids the operation wrote (plus
 * their tombstones), so an undo compares and restores exactly those ids and never rewrites
 * another client's unrelated link.
 */
const routeUndoEntries = new Map();

/** Client-supplied undo ids are opaque; generate one when absent so every route ack is undoable. */
function routeUndoId(value) {
  return typeof value === "string" && value && value.length <= MAX_ANCHOR_ID_LENGTH
    ? value : foundry.utils.randomID();
}

function rememberRouteUndo(undoId, entry) {
  routeUndoEntries.delete(undoId);
  routeUndoEntries.set(undoId, entry);
  while (routeUndoEntries.size > ROUTE_UNDO_LIMIT) {
    routeUndoEntries.delete(routeUndoEntries.keys().next().value);
  }
}

/**
 * Read-only link targets for local direct-history capture. Only the requester that owns the
 * route undo entry may inspect it; the entry itself stays private to this module.
 */
export function routeUndoLinkTargets(undoId, senderUserId) {
  if (typeof undoId !== "string" || !undoId) return null;
  const entry = routeUndoEntries.get(undoId);
  if (!entry || entry.requesterId !== senderUserId) return null;
  const targets = [];
  const seen = new Set();
  for (const state of entry.pages) {
    if (typeof state?.noteId !== "string" || !state.noteId) return null;
    for (const id of state.ids ?? []) {
      if (typeof id !== "string" || !id) return null;
      const key = `${state.noteId}:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ noteId: state.noteId, linkId: id });
    }
  }
  return targets;
}

function sameValue(left, right) {
  return stableStringify(left) === stableStringify(right);
}

/** Authoritative links for a page/system, keyed by id. Never throws on legacy/corrupt data. */
function linkMapById(pageOrSystem) {
  const map = new Map();
  for (const link of readLinks(pageOrSystem)) {
    if (typeof link?.id === "string" && link.id) map.set(link.id, link);
  }
  return map;
}

function snapshotLinks(links, ids) {
  const snapshot = {};
  for (const id of ids) {
    const link = links.get(id);
    snapshot[id] = link ? deepClone(link) : null;
  }
  return snapshot;
}

function snapshotTombstones(pageOrSystem, ids) {
  const tombstones = readTombstones(pageOrSystem);
  const snapshot = {};
  for (const id of ids) {
    snapshot[id] = tombstones[id] ? deepClone(tombstones[id]) : null;
  }
  return snapshot;
}

/**
 * Plans one page's keyed changes in a single update object.
 *
 * Uses `keyedBase` once so a legacy page is migrated in the same update as the operation, then
 * feeds the projected v1 system to the shared per-link planners. Every add is one `linkMap.<id>`
 * key, every patch is one dotted field, and every delete is a tombstone followed by key removal.
 * A whole `system.links` or `system.linkMap` value is never produced.
 */
function keyedOpsPlan(page, ops, options = {}) {
  const base = keyedBase(page, options);
  if (!base.ok) return base;
  let current = base.system;
  const changes = { ...base.changes };
  const before = linkMapById(page);
  const ids = [];
  const commit = plan => {
    Object.assign(changes, plan.changes);
    current = applyFoundryChanges(current, plan.changes);
  };

  for (const op of ops) {
    if (!ids.includes(op.id)) ids.push(op.id);
    if (op.kind === "add" || op.kind === "restore") {
      if (op.kind === "restore" && isTombstoned(current, op.id)) {
        // Undo of a delete-then-add split must clear the tombstone in the same update as the
        // restored key, otherwise the upsert planner correctly refuses it.
        const clear = linkResolveTombstoneChanges(op.id);
        if (clear) {
          Object.assign(changes, clear);
          current = applyFoundryChanges(current, clear);
        }
      }
      const plan = planAddLink({ system: current }, deepClone(op.link), options);
      if (!plan.ok) return { ok: false, reason: plan.reason };
      commit(plan);
      continue;
    }
    if (op.kind === "delete") {
      const plan = planDeleteLink({ system: current }, op.id, {
        at: options.at, by: options.by, reason: op.reason ?? "route"
      }, options);
      if (!plan.ok) return { ok: false, reason: plan.reason };
      commit(plan);
      continue;
    }
    if (op.kind === "patch") {
      const plan = planPatchLink({ system: current }, op.id, op.fields, options);
      if (!plan.ok) return { ok: false, reason: plan.reason };
      commit(plan);
      continue;
    }
    return { ok: false, reason: "unknown-route-op" };
  }

  return {
    ok: true,
    page,
    noteId: page.id,
    ids,
    changes,
    before: snapshotLinks(before, ids),
    after: snapshotLinks(linkMapById(current), ids),
    tombstones: snapshotTombstones(current, ids),
    by: typeof options.by === "string" ? options.by : "",
    reason: typeof options.reason === "string" ? options.reason : ""
  };
}

/** Fields needed to turn the current (post-operation) link back into the stored before link. */
function inverseLinkFields(before, after) {
  const fields = {};
  for (const field of LINK_MUTABLE_FIELDS) {
    const from = before?.[field];
    const current = after?.[field];
    if (sameValue(from, current)) continue;
    fields[field] = from === undefined ? undefined : deepClone(from);
  }
  return fields;
}

/** True when the stored page no longer matches the exact ids/fields the operation wrote. */
function routeUndoStale(page, state) {
  const links = linkMapById(page);
  const tombstones = readTombstones(page);
  for (const id of state.ids) {
    if (!sameValue(links.get(id) ?? null, state.after[id] ?? null)) return true;
    if (!sameValue(tombstones[id] ?? null, state.tombstones[id] ?? null)) return true;
  }
  return false;
}

/**
 * Plans the inverse of a completed keyed operation for only the ids it recorded.
 *
 * Refuses (`stale`) when a same-id link or tombstone changed since the operation, so unrelated
 * edits to another link never block or get overwritten. The plan is also reused for failure
 * repair: if a page write did not land, the staleness check simply refuses instead of restoring a
 * stale snapshot over an unrelated key.
 */
function keyedRestorePlan(page, state, options = {}) {
  if (routeUndoStale(page, state)) return { ok: false, reason: "stale" };
  const ops = [];
  for (const id of state.ids) {
    const before = state.before[id] ?? null;
    const after = state.after[id] ?? null;
    if (before && !after) {
      ops.push({ kind: "restore", id, link: before });
      continue;
    }
    if (!before && after) {
      ops.push({ kind: "delete", id, reason: options.reason ?? "route-undo" });
      continue;
    }
    if (before && after) {
      const fields = inverseLinkFields(before, after);
      if (Object.keys(fields).length) ops.push({ kind: "patch", id, fields });
    }
  }
  return keyedOpsPlan(page, ops, options);
}

/**
 * Writes one or two page plans. Cross-page Route B uses `JournalEntryPage.updateDocuments` when
 * the runtime exposes it, so both pages commit atomically. The fallback is the documented
 * non-atomic two-write sequence; on failure it repairs only the ids/fields each already-written
 * page recorded, never a whole link array or map.
 */
async function writeRoutePlans(shared, plans) {
  const active = plans.filter(plan => plan.ok && Object.keys(plan.changes).length);
  if (!active.length) return;
  const repair = async () => {
    for (const plan of active) {
      const inverse = keyedRestorePlan(plan.page, plan, {
        at: Date.now(), by: plan.by, reason: "route-repair"
      });
      if (inverse.ok && Object.keys(inverse.changes).length) {
        await plan.page.update(inverse.changes).catch(() => {});
      }
    }
  };
  const documents = typeof JournalEntryPage !== "undefined" ? JournalEntryPage : null;
  if (active.length > 1 && documents && typeof documents.updateDocuments === "function") {
    try {
      await documents.updateDocuments(
        active.map(plan => ({ _id: plan.page.id, ...plan.changes })),
        { parent: shared }
      );
    } catch (err) {
      // updateDocuments is atomic in Foundry v14; the guarded inverse is a no-op when nothing
      // landed and repairs only the recorded ids if a partial implementation applied one page.
      await repair();
      throw err;
    }
    return;
  }
  try {
    for (const plan of active) await plan.page.update(plan.changes);
  } catch (err) {
    await repair();
    throw err;
  }
}

/**
 * Keyed minor-anchor cleanup after a structural route change. The legacy prune rewrites whole
 * link arrays and anchor registries; this writes only unreferenced `anchors.-=<id>` keys.
 */
async function pruneOrphanAnchors(shared) {
  const layout = layoutPage(shared);
  if (!layout) return;
  const notes = allSharedNoteList(shared);
  const skipNoteIds = new Set(notes
    .map(note => note.id)
    .filter(noteId => editLocked([noteId])));
  const changes = planAnchorPrune(notes, layout, { skipNoteIds });
  if (Object.keys(changes).length) await layout.update(changes);
}

/**
 * Removes route waypoints whose owner note is no longer a live shared note (trashed, missing, or
 * still secret) plus malformed/self entries. Route A calls this before inserting so one stale
 * waypoint cannot silently block every later routing attempt on that thread.
 */
function pruneStaleRouteAnchors(shared, value, selfId) {
  const current = Array.isArray(value) ? value : [];
  const routeAnchors = [];
  let dropped = false;
  for (const entry of current) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
        || typeof entry.noteId !== "string" || !DOCUMENT_ID_RE.test(entry.noteId)
        || !validAnchorId(entry.anchorId) || entry.noteId === selfId) {
      dropped = true;
      continue;
    }
    const page = shared.pages.get(entry.noteId);
    if (!isLiveSharedNotePage(page)) {
      dropped = true;
      continue;
    }
    routeAnchors.push({
      noteId: entry.noteId, anchorId: entry.anchorId,
      ...(entry.pinRef ? { pinRef: entry.pinRef } : {})
    });
  }
  return { routeAnchors, dropped };
}

/** True when a live shared note already owns a drawn/typed link to `targetId`. */
function hasSharedRelationship(page, targetId) {
  return readLinks(page).some(link => link?.targetId === targetId && !link.hidden);
}

/** A shared link id no other shared page owns. Two calls in one operation share `used`. */
function freshLinkId(shared, used = new Set()) {
  const all = () => allSharedNoteList(shared)
    .flatMap(page => readLinks(page));
  for (let attempt = 0; attempt < 100; attempt++) {
    const id = foundry.utils.randomID();
    if (!used.has(id) && !all().some(link => link.id === id)) {
      used.add(id);
      return id;
    }
  }
  let id = foundry.utils.randomID();
  while (used.has(id) || all().some(link => link.id === id)) id += "x";
  used.add(id);
  return id.slice(0, MAX_ANCHOR_ID_LENGTH);
}

/**
 * One C-side split endpoint. A canonical main anchor is used only when pins are enabled both
 * globally and for the note; otherwise the thread meets the card boundary facing the far end.
 * Returns the endpoint fields or null when no card/edge exists.
 */
function splitNoteEndpoint(prefix, { note, card, toward }) {
  if (!card) return null;
  const box = cardBox(note, card);
  const main = pinsEnabled() && resolveAttachment(note).mainPinEnabled !== false
    ? cardAnchor(card, MAIN_ANCHOR_ID) : null;
  if (main?.kind === "main") {
    return {
      [`${prefix}AnchorId`]: MAIN_ANCHOR_ID,
      [`${prefix}Point`]: { x: main.x, y: main.y },
      [`${prefix}Side`]: anchorSide(main, box)
    };
  }
  const edge = projectToEdge(box, toward);
  if (!edge) return null;
  return {
    [`${prefix}AnchorId`]: "",
    [`${prefix}Point`]: { x: edge.point.x, y: edge.point.y },
    [`${prefix}Side`]: edge.side
  };
}

/** Clears a copied endpoint anchor id that no longer exists, keeping its point/side fallback. */
function clearMissingEndpointAnchor(link, prefix, card) {
  const key = `${prefix}AnchorId`;
  if (link[key] && !cardAnchor(card, link[key])) link[key] = "";
}

/** Post-write conflict check for a whole-field route patch on one link. */
function routeFieldMatches(page, linkId, field, value) {
  return sameValue(linkMapById(page).get(linkId)?.[field], value);
}

export async function handleRouteNoteOnLink(shared, message, senderUserId) {
      // Shared-only operation. A secret source note or a vault-hidden link is simply absent from
      // the shared journal, so it can never be routed: secret/hidden routing stays out of scope.
      const sourcePage = shared.pages.get(message.sourceId);
      const notePage = shared.pages.get(message.noteId);
      if (!isLiveSharedNotePage(sourcePage) || !isLiveSharedNotePage(notePage)) {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }
      if (sourcePage.id === notePage.id) {
        notifyUser(senderUserId, t("JN.Route.Self"));
        return;
      }
      const links = readLinks(sourcePage);
      const link = links.find(item => item.id === message.linkId);
      if (!link) {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }
      const targetPage = shared.pages.get(link.targetId);
      if (!isLiveSharedNotePage(targetPage)) {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }
      // The inserted note must be neither endpoint of the original relationship.
      if (notePage.id === link.targetId) {
        notifyUser(senderUserId, t("JN.Route.Endpoint"));
        return;
      }
      if (message.mode !== "route" && message.mode !== "split") {
        notifyUser(senderUserId, t("JN.Route.Failed"));
        return;
      }
      const waypointIds = (Array.isArray(link.routeAnchors) ? link.routeAnchors : [])
        .map(entry => entry?.noteId)
        .filter(noteId => typeof noteId === "string" && noteId);
      // A route touches the source, the target, the inserted note and every existing waypoint.
      // Reject the whole operation before any write if any of them is being edited.
      if (!unlockedOrReject([
        sourcePage.id, targetPage.id, notePage.id, ...waypointIds
      ], senderUserId)) return;

      if (message.mode === "route") {
        // Route A is a visual waypoint through the note's MAIN pin. It requires the experiment to
        // be on, this note's pin enabled, and a real canonical main anchor on the layout card.
        if (!pinsEnabled()) {
          notifyUser(senderUserId, t("JN.Route.PinsDisabled"));
          return;
        }
        if (resolveAttachment(notePage).mainPinEnabled === false) {
          notifyUser(senderUserId, t("JN.Route.PinOff"));
          return;
        }
        const layout = layoutPage(shared);
        const noteCard = layout?.system.cards?.[notePage.id];
        if (!noteCard || cardAnchor(noteCard, MAIN_ANCHOR_ID)?.kind !== "main") {
          notifyUser(senderUserId, t("JN.Route.PinOff"));
          return;
        }
        const pruned = pruneStaleRouteAnchors(shared, link.routeAnchors, sourcePage.id);
        const insertion = insertRouteWaypoint(pruned.routeAnchors, notePage.id, MAIN_ANCHOR_ID, message.index);
        if (!insertion.ok) {
          notifyUser(senderUserId, t(insertion.reason === "limit"
            ? "JN.Route.Limit" : "JN.Route.Duplicate"));
          return;
        }
        // Server-side validation: only main anchors of live shared notes may enter route data, and
        // a still-secret id can never be published. Keep no route changes on any failure.
        const validated = sanitizeRouteAnchors(insertion.routeAnchors);
        const scoped = validated && sanitizeSharedRouteAnchors(shared, validated, sourcePage.id);
        if (!scoped || scoped.length !== validated.length) {
          notifyUser(senderUserId, t("JN.Route.Stale"));
          return;
        }

        // The new waypoint is server generated. Carry forward only pin overrides already on
        // this thread, after validating and scoping its logical route notes.
        const existingPins = new Map(pruned.routeAnchors.map(entry => [entry.noteId, entry.pinRef]));
        const routeAnchors = scoped.map(entry => {
          const pinRef = existingPins.get(entry.noteId);
          return pinRef ? { ...entry, pinRef } : entry;
        });
        const plan = keyedOpsPlan(sourcePage,
          [{ kind: "patch", id: link.id, fields: { routeAnchors } }],
          { at: Date.now(), by: senderUserId, reason: "route-insert" });
        if (!plan.ok) {
          notifyUser(senderUserId, t("JN.Route.Failed"));
          return;
        }
        try {
          await writeRoutePlans(shared, [plan]);
        } catch (err) {
          console.error("Journalinator: route insertion failed", err);
          notifyUser(senderUserId, t("JN.Route.Failed"));
          return;
        }
        // Same-field writes are last-write-wins; report the lost race explicitly instead of
        // acknowledging a route that a concurrent detach/insert already replaced.
        if (!routeFieldMatches(sourcePage, link.id, "routeAnchors", routeAnchors)) {
          notifyUser(senderUserId, t("JN.Route.Stale"));
          return;
        }
        const undoId = routeUndoId(message.undoId);
        rememberRouteUndo(undoId, {
          requesterId: senderUserId,
          kind: "route",
          pages: [plan]
        });
        // The insertion still succeeded; tell the requester that stale waypoints were cleaned up.
        if (pruned.dropped) notifyUser(senderUserId, t("JN.Route.Stale"));
        return;
      }

      // Route B actually replaces the relationship. Typed links come from note text and must be
      // edited there; board pins/routes would be silently dropped by a split, so require detaching
      // those waypoints first.
      if (link.origin === "typed") {
        notifyUser(senderUserId, t("JN.Route.TypedBlocked"));
        return;
      }
      if (hasBoardPins(link) || hasRouteWaypoints(link)) {
        notifyUser(senderUserId, t("JN.Route.SplitHint"));
        return;
      }
      // A split must not create a relationship that already exists. Either A→C or C→B would be a
      // duplicate link, so the user has to remove the old relationship first instead of silently
      // producing two parallel threads.
      if (hasSharedRelationship(sourcePage, notePage.id) || hasSharedRelationship(notePage, targetPage.id)) {
        notifyUser(senderUserId, t("JN.Route.DuplicateRelationship"));
        return;
      }
      const layout = layoutPage(shared);
      const sourceCard = layout?.system.cards?.[sourcePage.id];
      const targetCard = layout?.system.cards?.[targetPage.id];
      const noteCard = layout?.system.cards?.[notePage.id];
      if (!sourceCard || !targetCard || !noteCard) {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }

      const noteTarget = splitNoteEndpoint("target", {
        note: notePage, card: noteCard, toward: endpointWorld(sourcePage, sourceCard, link, "source")
      });
      const noteSource = splitNoteEndpoint("source", {
        note: notePage, card: noteCard, toward: endpointWorld(targetPage, targetCard, link, "target")
      });
      if (!noteTarget || !noteSource) {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }

      const usedIds = new Set();
      const firstId = freshLinkId(shared, usedIds);
      const secondId = freshLinkId(shared, usedIds);
      const { first, second } = splitLinkPair({
        link, noteId: notePage.id, firstId, secondId, senderUserId,
        noteFirstEndpoint: noteTarget, noteSecondEndpoint: noteSource
      });
      // Preserve A/B endpoints, but never carry an anchor id whose registry entry vanished.
      clearMissingEndpointAnchor(first, "source", sourceCard);
      clearMissingEndpointAnchor(first, "target", noteCard);
      clearMissingEndpointAnchor(second, "source", noteCard);
      clearMissingEndpointAnchor(second, "target", targetCard);

      const at = Date.now();
      const sourcePlan = keyedOpsPlan(sourcePage, [
        { kind: "delete", id: link.id, reason: "route-split" },
        { kind: "add", id: first.id, link: first }
      ], { at, by: senderUserId, reason: "route-split" });
      const notePlan = keyedOpsPlan(notePage,
        [{ kind: "add", id: second.id, link: second }],
        { at, by: senderUserId, reason: "route-split" });
      if (!sourcePlan.ok || !notePlan.ok) {
        notifyUser(senderUserId, t("JN.Route.Failed"));
        return;
      }

      // Foundry v14 writes both pages atomically; the fake harness uses the documented fallback
      // that repairs only the ids the successful page write recorded.
      try {
        await writeRoutePlans(shared, [sourcePlan, notePlan]);
      } catch (err) {
        console.error("Journalinator: route split failed", err);
        notifyUser(senderUserId, t("JN.Route.Failed"));
        return;
      }
      // The split kept every endpoint anchor referenced by the old link, but stale minors are
      // still cleaned through keyed anchor deletions rather than a whole-registry rewrite.
      try {
        await pruneOrphanAnchors(shared);
      } catch (err) {
        console.error("Journalinator: route anchor cleanup failed", err);
      }

      const undoId = routeUndoId(message.undoId);
      rememberRouteUndo(undoId, {
        requesterId: senderUserId,
        kind: "split",
        pages: [sourcePlan, notePlan]
      });
      fireThreadCreated({
        noteId: sourcePage.id,
        linkId: first.id,
        targetId: notePage.id,
        authorId: first.createdBy || senderUserId,
        kind: "note-link",
        board: false,
        replacesLinkId: link.id
      });
      fireThreadCreated({
        noteId: notePage.id,
        linkId: second.id,
        targetId: targetPage.id,
        authorId: second.createdBy || senderUserId,
        kind: "note-link",
        board: false,
        replacesLinkId: link.id
      });
      return;
}

export async function handleUndoRouteSplit(shared, message, senderUserId) {
      if (typeof message.undoId !== "string" || !message.undoId) return;
      const entry = routeUndoEntries.get(message.undoId);
      // Missing/consumed ids are an idempotent no-op. Only the client that requested the operation
      // may spend its undo entry; another sender is ignored without a status leak.
      if (!entry) return;
      if (entry.requesterId !== senderUserId) return;
      const plans = [];
      for (const state of entry.pages) {
        const notePage = shared.pages.get(state.noteId);
        if (!isLiveSharedNotePage(notePage)) {
          notifyUser(senderUserId, t("JN.Route.UndoStale"));
          return;
        }
        // Refuse a stale undo: only the ids this operation wrote are compared/restored, so a later
        // edit to another link on the same note neither blocks nor gets erased by the undo.
        const plan = keyedRestorePlan(notePage, state, {
          at: Date.now(), by: senderUserId, reason: "route-undo"
        });
        if (!plan.ok) {
          notifyUser(senderUserId, t("JN.Route.UndoStale"));
          return;
        }
        plans.push(plan);
      }
      if (!unlockedOrReject(entry.pages.map(state => state.noteId), senderUserId)) return;
      try {
        await writeRoutePlans(shared, plans);
        routeUndoEntries.delete(message.undoId);
      } catch (err) {
        // Keep the entry so a transient failure can be retried; the write helper already repaired
        // any page it wrote back to its post-operation ids/fields.
        console.error("Journalinator: route undo failed", err);
      }
      return;
}

export async function handleDetachRouteNote(shared, message, senderUserId) {
      const page = shared.pages.get(message.sourceId);
      if (!isLiveSharedNotePage(page)) {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }
      if (typeof message.linkId !== "string"
          || typeof message.noteId !== "string" || !DOCUMENT_ID_RE.test(message.noteId)) {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }
      const link = readLinks(page).find(item => item.id === message.linkId);
      if (!link) {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }
      const routes = Array.isArray(link.routeAnchors) ? link.routeAnchors : [];
      if (!routes.some(entry => entry?.noteId === message.noteId)) {
        notifyUser(senderUserId, t("JN.Route.NotRouted"));
        return;
      }
      if (!unlockedOrReject(page.id, senderUserId)) return;
      // Only the waypoint goes away. Link id, endpoints, label, cosmetics and direction stay.
      const routeAnchors = removeRouteWaypointsFor(routes, message.noteId);
      const plan = keyedOpsPlan(page,
        [{ kind: "patch", id: link.id, fields: { routeAnchors } }],
        { at: Date.now(), by: senderUserId, reason: "route-detach" });
      if (!plan.ok) {
        notifyUser(senderUserId, t("JN.Route.Failed"));
        return;
      }
      try {
        await writeRoutePlans(shared, [plan]);
      } catch (err) {
        console.error("Journalinator: route detach failed", err);
        notifyUser(senderUserId, t("JN.Route.Failed"));
        return;
      }
      if (!routeFieldMatches(page, link.id, "routeAnchors", routeAnchors)) {
        notifyUser(senderUserId, t("JN.Route.Stale"));
        return;
      }
      const undoId = routeUndoId(message.undoId);
      rememberRouteUndo(undoId, {
        requesterId: senderUserId,
        kind: "detach",
        pages: [plan]
      });
      return;
}

export async function handleClearThreadPins(shared, message, senderUserId) {
      // Clears only the free board waypoints. Route waypoints, endpoints and cosmetics are
      // untouched; this is the escape hatch for the split policy that refuses pinned threads.
      const page = shared.pages.get(message.noteId);
      if (!isLiveSharedNotePage(page)) {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }
      if (typeof message.linkId !== "string") {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }
      const link = readLinks(page).find(item => item.id === message.linkId);
      if (!link) {
        notifyUser(senderUserId, t("JN.Route.Missing"));
        return;
      }
      if (!hasBoardPins(link)) {
        notifyUser(senderUserId, t("JN.Route.NoPins"));
        return;
      }
      if (!unlockedOrReject(page.id, senderUserId)) return;
      const plan = keyedOpsPlan(page,
        [{ kind: "patch", id: link.id, fields: { pins: [] } }],
        { at: Date.now(), by: senderUserId, reason: "route-clear-pins" });
      if (!plan.ok) {
        notifyUser(senderUserId, t("JN.Route.Failed"));
        return;
      }
      try {
        await writeRoutePlans(shared, [plan]);
      } catch (err) {
        console.error("Journalinator: clear thread pins failed", err);
        notifyUser(senderUserId, t("JN.Route.Failed"));
        return;
      }
      return;
}
