import {
  applyAnchorEndpoint, applyEndpointFallback, planAnchorEndpoint
} from "../../board/link-endpoints.mjs";
import { MAIN_ANCHOR_ID } from "../../anchors.mjs";
import { linkAnchors, moveThreadPin } from "../../card-ports.mjs";
import { defaultLinkCosmetics, resolveAttachment } from "../../presentation.mjs";
import { validatedCreationAppearance } from "../../appearance/creation-defaults.mjs";
import {
  cardBox, deepClone, fireThreadCreated, isLiveSharedNotePage, layoutPage, pinsEnabled,
  pruneSharedAnchors, sanitizeLinkFields, unlockedOrReject
} from "../core.mjs";

export async function handleCreateLink(shared, message, senderUserId) {
      let appearance, pinAppearance;
      try {
        appearance = validatedCreationAppearance(message.appearance, { allowedCategories: ["link"] });
        pinAppearance = validatedCreationAppearance(message.pinAppearance, { allowedCategories: ["pin"] });
      } catch { return; }
      const page = shared.pages.get(message.sourceId);
      const target = shared.pages.get(message.targetId);
      if (!isLiveSharedNotePage(page) || !isLiveSharedNotePage(target)) return;
      if (page.id === target.id) return;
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
      if (sourcePlan === null || targetPlan === null) return;
      if ((sourcePlan?.created || targetPlan?.created) && (!layout || !sourceCard || !targetCard)) return;
      if (!unlockedOrReject([page.id, target.id], senderUserId)) return;

      const fields = { ...linkAnchors(message) };
      applyAnchorEndpoint(fields, "source", sourcePlan, cardBox(page, sourceCard));
      applyAnchorEndpoint(fields, "target", targetPlan, cardBox(target, targetCard));

      const links = [...(page.system.links ?? [])];
      const existing = links.findIndex(link => link.targetId === message.targetId);
      const sourceHasEndpoint = !!fields.sourcePoint || !!sourcePlan?.anchor;
      const targetHasEndpoint = !!fields.targetPoint || !!targetPlan?.anchor;
      let createdLinkId = null;
      if (existing !== -1) {
        if (!sourceHasEndpoint || !targetHasEndpoint) return;
        links[existing] = { ...links[existing], ...fields, origin: "drawn", edited: true };
      } else {
        createdLinkId = foundry.utils.randomID();
        links.push({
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
        });
      }

      const layoutChanges = {};
      const originalSourceAnchors = sourceCard?.anchors ?? {};
      const originalTargetAnchors = targetCard?.anchors ?? {};
      if (sourcePlan?.created) {
        layoutChanges[`system.cards.${page.id}.anchors`] = {
          ...originalSourceAnchors, [sourcePlan.anchorId]: sourcePlan.anchor
        };
      }
      if (targetPlan?.created) {
        layoutChanges[`system.cards.${target.id}.anchors`] = {
          ...originalTargetAnchors, [targetPlan.anchorId]: targetPlan.anchor
        };
      }
      try {
        if (Object.keys(layoutChanges).length) await layout.update(layoutChanges);
        await page.update({ "system.links": links });
      } catch (err) {
        // Roll the anchor registry back if the link write (or the layout write) failed.
        const restore = {};
        if (sourcePlan?.created) restore[`system.cards.${page.id}.anchors`] = originalSourceAnchors;
        if (targetPlan?.created) restore[`system.cards.${target.id}.anchors`] = originalTargetAnchors;
        if (Object.keys(restore).length) await layout.update(restore).catch(() => {});
        console.error("Journalinator: link anchor write failed", err);
        return;
      }
      if (existing !== -1) await pruneSharedAnchors(shared, layout, { noteId: page.id, links });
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
      return;
}

export async function handleUpdateLink(shared, message, senderUserId) {
      const page = shared.pages.get(message.noteId);
      if (!isLiveSharedNotePage(page)) return;
      const links = page.system.links ?? [];
      const existing = links.find(link => link.id === message.linkId);
      if (!existing) return;
      const layout = layoutPage(shared);
      const targetPage = shared.pages.get(existing.targetId);
      const waypointIds = (Array.isArray(existing.routeAnchors) ? existing.routeAnchors : [])
        .map(entry => entry?.noteId).filter(noteId => typeof noteId === "string" && noteId);
      if (!unlockedOrReject([page.id, existing.targetId, ...waypointIds], senderUserId)) return;
      const anchorContext = {
        source: layout?.system.cards?.[page.id]?.anchors ?? {},
        target: isLiveSharedNotePage(targetPage)
          ? layout?.system.cards?.[targetPage.id]?.anchors ?? null : null
      };
      const pins = moveThreadPin(existing.pins, message.fields?.pinMove);
      const fields = pins ? { pins } : sanitizeLinkFields(message.fields, anchorContext);
      if (!fields) return;
      // New endpoint choices may not select a main pin that the owning note has disabled.
      // Existing links that already point there keep rendering; only changing to it is refused.
      if (fields.sourceAnchorId === MAIN_ANCHOR_ID
          && resolveAttachment(page).mainPinEnabled === false) return;
      if (fields.targetAnchorId === MAIN_ANCHOR_ID
          && targetPage && resolveAttachment(targetPage).mainPinEnabled === false) return;
      const nextLinks = links.map(link => {
        if (link.id !== message.linkId) return link;
        const next = { ...link, ...fields, edited: true };
        // Keep the hidden/declassify/legacy fallback in sync with a changed endpoint anchor.
        // Without this, clearing an anchor leaves the old point/side and a later hide/restore
        // would draw the thread at the wrong place.
        if ("sourceAnchorId" in fields) {
          applyEndpointFallback(next, "source", page, layout?.system.cards?.[page.id]);
        }
        if ("targetAnchorId" in fields) {
          applyEndpointFallback(next, "target", targetPage, layout?.system.cards?.[targetPage?.id]);
        }
        return next;
      });
      await page.update({ "system.links": nextLinks });
      // Clearing or moving an endpoint may orphan a minor pin; never remove a main pin here.
      if ("sourceAnchorId" in fields || "targetAnchorId" in fields) {
        await pruneSharedAnchors(shared, layout);
      }
      return;
}

export async function handleDeleteLink(shared, message, senderUserId) {
      const page = shared.pages.get(message.noteId);
      if (!isLiveSharedNotePage(page)) return;
      const existing = (page.system.links ?? []).find(link => link.id === message.linkId);
      if (!existing) return;
      if (!unlockedOrReject([page.id, existing.targetId], senderUserId)) return;
      const links = (page.system.links ?? []).filter(link => link.id !== message.linkId);
      await page.update({ "system.links": links });
      await pruneSharedAnchors(shared, layoutPage(shared), { noteId: page.id, links });
      return;
}
