import {
  applyAnchorEndpoint, applyEndpointFallback, planAnchorEndpoint
} from "../../board/link-endpoints.mjs";
import { MAIN_ANCHOR_ID } from "../../anchors.mjs";
import { assertUnlocked } from "../../edit-session.mjs";
import { linkAnchors, moveThreadPin } from "../../card-ports.mjs";
import { defaultLinkCosmetics, resolveAttachment } from "../../presentation.mjs";
import { validatedCreationAppearance } from "../../appearance/creation-defaults.mjs";
import { planAnchorPrune } from "../../board/link-anchors.mjs";
import { isTombstoned, readLinks } from "../../board/link-store.mjs";
import { planAddLink, planDeleteLink, planPatchLink } from "../../board/link-write.mjs";
import {
  allSharedNoteList, cardBox, deepClone, fireThreadCreated, isLiveSharedNotePage, layoutPage,
  pinsEnabled, sanitizeLinkFields, unlockedOrReject, updateOrThrow
} from "../core.mjs";

/**
 * Anchor registries are keyed maps. A create writes only the new anchor keys and a rollback deletes
 * only those keys; never replace a whole registry, which would erase a concurrent anchor.
 */
function anchorAddChanges(noteId, plan, changes) {
  if (!plan?.created) return changes;
  changes[`system.cards.${noteId}.anchors.${plan.anchorId}`] = plan.anchor;
  return changes;
}

function anchorRemoveChanges(noteId, plan, changes) {
  if (!plan?.created) return changes;
  changes[`system.cards.${noteId}.anchors.-=${plan.anchorId}`] = null;
  return changes;
}

/**
 * Minor-anchor cleanup after a link edit/delete. Reads every shared note (trashed included) through
 * the link adapter and writes only the unreferenced `anchors.-=<id>` keys. The legacy broad prune
 * rewrites whole link arrays/anchor maps and must not run on keyed pages.
 */
async function pruneOrphanAnchors(shared, layout) {
  if (!layout) return;
  const notes = allSharedNoteList(shared);
  const skipNoteIds = new Set(notes
    .map(note => note.id)
    .filter(noteId => !assertUnlocked([noteId]).ok));
  const changes = planAnchorPrune(notes, layout, { skipNoteIds });
  if (Object.keys(changes).length) await updateOrThrow(layout, changes, "anchor prune");
}

function pageTimestamp() {
  return Date.now();
}

export async function handleCreateLink(shared, message, senderUserId) {
      let appearance, pinAppearance;
      try {
        appearance = validatedCreationAppearance(message.appearance, { allowedCategories: ["link"] });
        pinAppearance = validatedCreationAppearance(message.pinAppearance, { allowedCategories: ["pin"] });
      } catch { return false; }
      const page = shared.pages.get(message.sourceId);
      const target = shared.pages.get(message.targetId);
      if (!isLiveSharedNotePage(page) || !isLiveSharedNotePage(target)) return false;
      if (page.id === target.id) return false;
      const layout = layoutPage(shared);
      const sourceCard = layout?.system.cards?.[page.id];
      const targetCard = layout?.system.cards?.[target.id];
      const allowCreate = pinsEnabled();
      const sourcePlan = planAnchorEndpoint({
        card: sourceCard, note: page, anchorId: message.sourceAnchorId, spec: message.sourceAnchor,
        senderUserId, allowCreate, randomId: () => foundry.utils.randomID()
      });
      const targetPlan = planAnchorEndpoint({
        card: targetCard, note: target, anchorId: message.targetAnchorId, spec: message.targetAnchor,
        senderUserId, allowCreate, randomId: () => foundry.utils.randomID()
      });
      if (pinAppearance) {
        if (sourcePlan?.created) sourcePlan.anchor.appearance = deepClone(pinAppearance);
        if (targetPlan?.created) targetPlan.anchor.appearance = deepClone(pinAppearance);
      }
      // Validate both endpoints and both cards before any write; a bad second endpoint must not
      // leave a newly generated anchor or a half-written link behind.
      if (sourcePlan === null || targetPlan === null) return false;
      if ((sourcePlan?.created || targetPlan?.created) && (!layout || !sourceCard || !targetCard)) return false;
      if (!unlockedOrReject([page.id, target.id], senderUserId)) return false;

      const fields = { ...linkAnchors(message) };
      applyAnchorEndpoint(fields, "source", sourcePlan, cardBox(page, sourceCard));
      applyAnchorEndpoint(fields, "target", targetPlan, cardBox(target, targetCard));

      const links = readLinks(page);
      const existing = links.find(link => link.targetId === message.targetId) ?? null;
      const sourceHasEndpoint = !!fields.sourcePoint || !!sourcePlan?.anchor;
      const targetHasEndpoint = !!fields.targetPoint || !!targetPlan?.anchor;
      const at = pageTimestamp();
      let createdLinkId = null;
      let linkPlan;
      if (existing) {
        if (!sourceHasEndpoint || !targetHasEndpoint) return false;
        // Merge-upsert stays field-level: only the fields this request supplies are written.
        linkPlan = planPatchLink(page, existing.id, { ...fields, origin: "drawn", edited: true },
          { at, by: senderUserId });
      } else {
        createdLinkId = foundry.utils.randomID();
        linkPlan = planAddLink(page, {
          id: createdLinkId,
          targetId: message.targetId,
          ...fields,
          // Always store explicit endpoint references. Empty means "use point/side fallback".
          sourceAnchorId: sourcePlan?.anchorId ?? "",
          targetAnchorId: targetPlan?.anchorId ?? "",
          ...defaultLinkCosmetics(),
          // Route authoring is a Phase 6 transactional operation; a client-created link never
          // carries route waypoints until then.
          routeAnchors: [],
          label: "",
          direction: "one",
          color: "",
          lineStyle: "solid",
          origin: "drawn",
          edited: false,
          createdBy: senderUserId,
          ...(appearance ? { appearance } : {})
        }, { at, by: senderUserId });
      }
      if (!linkPlan.ok) return false;

      const layoutChanges = anchorAddChanges(page.id, sourcePlan, {});
      anchorAddChanges(target.id, targetPlan, layoutChanges);
      const anchorCleanup = anchorRemoveChanges(page.id, sourcePlan, {});
      anchorRemoveChanges(target.id, targetPlan, anchorCleanup);

      let anchorsWritten = false;
      if (Object.keys(layoutChanges).length) {
        try {
          await updateOrThrow(layout, layoutChanges, "link anchor write");
          anchorsWritten = true;
        } catch (err) {
          console.error("Journalinator: link anchor write failed", err);
          return false;
        }
      }
      try {
        await updateOrThrow(page, linkPlan.changes, "link write");
      } catch (err) {
        // Only the newly added anchor keys are removed. Existing anchors on either card are never
        // restored from a stale snapshot.
        if (anchorsWritten && Object.keys(anchorCleanup).length) {
          await layout.update(anchorCleanup).catch(() => {});
        }
        console.error("Journalinator: link write failed", err);
        return false;
      }
      if (existing) await pruneOrphanAnchors(shared, layout);
      else if (createdLinkId) {
        fireThreadCreated({
          noteId: page.id,
          linkId: createdLinkId,
          targetId: target.id,
          authorId: senderUserId,
          kind: "note-link",
          board: false
        });
      }
      return true;
}

export async function handleUpdateLink(shared, message, senderUserId) {
      const page = shared.pages.get(message.noteId);
      if (!isLiveSharedNotePage(page)) return false;
      // A missing key or an explicit tombstone is a stale/conflicting base. Refuse it instead of
      // reporting success; there is no server CAS, so same-field writes remain last-write-wins.
      if (isTombstoned(page, message.linkId)) return false;
      const existing = readLinks(page).find(link => link.id === message.linkId);
      if (!existing) return false;
      const layout = layoutPage(shared);
      const targetPage = shared.pages.get(existing.targetId);
      const waypointIds = (Array.isArray(existing.routeAnchors) ? existing.routeAnchors : [])
        .map(entry => entry?.noteId).filter(noteId => typeof noteId === "string" && noteId);
      if (!unlockedOrReject([page.id, existing.targetId, ...waypointIds], senderUserId)) return false;
      const anchorContext = {
        source: layout?.system.cards?.[page.id]?.anchors ?? {},
        target: isLiveSharedNotePage(targetPage)
          ? layout?.system.cards?.[targetPage.id]?.anchors ?? null : null
      };
      const pins = moveThreadPin(existing.pins, message.fields?.pinMove);
      const fields = pins ? { pins } : sanitizeLinkFields(message.fields, anchorContext);
      if (!fields) return false;
      // New endpoint choices may not select a main pin that the owning note has disabled.
      // Existing links that already point there keep rendering; only changing to it is refused.
      if (fields.sourceAnchorId === MAIN_ANCHOR_ID
          && resolveAttachment(page).mainPinEnabled === false) return false;
      if (fields.targetAnchorId === MAIN_ANCHOR_ID
          && targetPage && resolveAttachment(targetPage).mainPinEnabled === false) return false;
      // Compute the endpoint fallback on a projection, then write only the changed dotted fields.
      // Without this, clearing an anchor leaves the old point/side and a later hide/restore would
      // draw the thread at the wrong place.
      const next = { ...existing, ...fields, edited: true };
      const patch = { ...fields, edited: true };
      if ("sourceAnchorId" in fields) {
        applyEndpointFallback(next, "source", page, layout?.system.cards?.[page.id]);
        if (next.sourcePoint !== undefined) patch.sourcePoint = next.sourcePoint;
        if (next.sourceSide !== undefined) patch.sourceSide = next.sourceSide;
      }
      if ("targetAnchorId" in fields) {
        applyEndpointFallback(next, "target", targetPage, layout?.system.cards?.[targetPage?.id]);
        if (next.targetPoint !== undefined) patch.targetPoint = next.targetPoint;
        if (next.targetSide !== undefined) patch.targetSide = next.targetSide;
      }
      const plan = planPatchLink(page, message.linkId, patch, {
        at: pageTimestamp(), by: senderUserId
      });
      if (!plan.ok) return false;
      await updateOrThrow(page, plan.changes, "link update");
      // Clearing or moving an endpoint may orphan a minor pin; never remove a main pin here.
      if ("sourceAnchorId" in fields || "targetAnchorId" in fields) {
        await pruneOrphanAnchors(shared, layout);
      }
      return true;
}

export async function handleDeleteLink(shared, message, senderUserId) {
      const page = shared.pages.get(message.noteId);
      if (!isLiveSharedNotePage(page)) return false;
      if (isTombstoned(page, message.linkId)) return false;
      const existing = readLinks(page).find(link => link.id === message.linkId);
      if (!existing) return false;
      if (!unlockedOrReject([page.id, existing.targetId], senderUserId)) return false;
      const at = pageTimestamp();
      // Tombstone first, then remove the map key, in one page update. A late update is refused by
      // the tombstone check above, so a delete cannot be resurrected.
      const plan = planDeleteLink(page, message.linkId, {
        at, by: senderUserId, reason: "deleted"
      }, { at, by: senderUserId });
      if (!plan.ok) return false;
      await updateOrThrow(page, plan.changes, "link delete");
      await pruneOrphanAnchors(shared, layoutPage(shared));
      return true;
}
