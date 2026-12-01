import { validateTarget } from "../../appearance/schema.mjs";
import {
  nextEnvelopeFromPlan, planAppearancePatch, recentRequestReplay
} from "../../appearance/storage.mjs";
import { assertUnlocked, isLeaseValid } from "../../edit-session.mjs";
import { noteSchemaProblem } from "../../store/schema-guard.mjs";
import { isLayout } from "../../layouts/registry.mjs";
import { own } from "../../board/keys.mjs";
import {
  cleanNoteSkin, deepClone, layoutPage, leaseOwnsTarget, notePageIn, pinRefNoteIds,
  replyBase, requestIdOf, senderIsGM, senderOwnsLease, sharedWorldWritable
} from "../core.mjs";

/** Note ids whose locks/authority an appearance target touches. */
function appearanceTargetNoteIds(shared, target) {
  const layout = layoutPage(shared);
  switch (target.kind) {
    case "note":
    case "anchor-pin":
      return [target.noteId];
    case "note-link": {
      const page = notePageIn(shared, target.noteId);
      const link = (Array.isArray(page?.system?.links) ? page.system.links : [])
        .find(entry => entry?.id === target.linkId);
      return [...new Set([
        target.noteId,
        link?.targetId ?? null,
        ...(link?.routeAnchors ?? []).map(route => route?.noteId ?? null)
      ].filter(Boolean))];
    }
    case "board-pin": {
      const pin = own(layout?.system?.pins, target.pinId);
      return pin?.noteId ? [pin.noteId] : [];
    }
    case "pin-link": {
      const link = own(layout?.system?.pinLinks, target.linkId);
      if (!link) return [];
      return [...new Set([
        ...pinRefNoteIds(link.source, layout?.system?.pins),
        ...pinRefNoteIds(link.target, layout?.system?.pins)
      ])];
    }
    default:
      return [];
  }
}

function appearanceSource(shared, target) {
  if (target.kind === "shared-background") {
    const page = layoutPage(shared);
    return { page, raw: page?.system?.appearance ?? null, noteId: null };
  }
  if (target.kind === "note") {
    const page = notePageIn(shared, target.noteId);
    return { page, raw: page?.system?.appearance ?? null, noteId: target.noteId };
  }
  if (target.kind === "note-link") {
    const page = notePageIn(shared, target.noteId);
    const link = (Array.isArray(page?.system?.links) ? page.system.links : [])
      .find(entry => entry?.id === target.linkId) ?? null;
    return { page, link, raw: link?.appearance ?? null, noteId: target.noteId };
  }
  if (target.kind === "pin-link") {
    const page = layoutPage(shared);
    const link = own(page?.system?.pinLinks, target.linkId);
    return { page, link, raw: link?.appearance ?? null, noteId: null };
  }
  if (target.kind === "anchor-pin") {
    const page = layoutPage(shared);
    const anchor = own(own(page?.system?.cards, target.noteId)?.anchors, target.anchorId);
    return { page, anchor, raw: anchor?.appearance ?? null, noteId: target.noteId };
  }
  if (target.kind === "board-pin") {
    const page = layoutPage(shared);
    const pin = own(page?.system?.pins, target.pinId);
    return { page, pin, raw: pin?.appearance ?? null, noteId: pin?.noteId ?? null };
  }
  return { page: null, raw: null, noteId: null };
}

async function persistAppearanceEnvelope(source, target, envelope) {
  const updatedAt = Date.now();
  if (target.kind === "shared-background") {
    await source.page.update({ "system.appearance": envelope });
    return;
  }
  if (target.kind === "note") {
    await source.page.update({
      "system.appearance": envelope,
      "system.updatedAt": updatedAt
    });
    return;
  }
  if (target.kind === "note-link") {
    const links = deepClone(source.page.system.links ?? []);
    const index = links.findIndex(entry => entry?.id === target.linkId);
    if (index < 0) throw new Error("appearance link missing");
    links[index] = { ...links[index], appearance: envelope };
    await source.page.update({ "system.links": links, "system.updatedAt": updatedAt });
    return;
  }
  if (target.kind === "pin-link") {
    const pinLinks = deepClone(source.page.system.pinLinks ?? {});
    if (!own(pinLinks, target.linkId)) throw new Error("appearance pin link missing");
    pinLinks[target.linkId] = { ...pinLinks[target.linkId], appearance: envelope };
    await source.page.update({ "system.pinLinks": pinLinks });
    return;
  }
  if (target.kind === "anchor-pin") {
    const cards = deepClone(source.page.system.cards ?? {});
    const card = own(cards, target.noteId);
    if (!own(card?.anchors, target.anchorId)) throw new Error("appearance anchor missing");
    card.anchors[target.anchorId] = { ...card.anchors[target.anchorId], appearance: envelope };
    await source.page.update({ "system.cards": cards });
    return;
  }
  if (target.kind === "board-pin") {
    const pins = deepClone(source.page.system.pins ?? {});
    if (!own(pins, target.pinId)) throw new Error("appearance pin missing");
    pins[target.pinId] = { ...pins[target.pinId], appearance: envelope };
    await source.page.update({ "system.pins": pins });
  }
}

/**
 * Authoritative appearance mutation. Revalidates transport identity, GM
 * authority, lease/lock state and revisions inside the serialized GM queue.
 */
export async function handleApplyAppearance(shared, message, senderUserId) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  const targetResult = validateTarget(message.target);
  const target = targetResult.ok ? targetResult.value : null;
  const noteId = target?.noteId ?? null;
  const reject = (reason, diagnostics = []) => ({
    type: "appearanceRejected",
    ...replyBase(requestId, senderUserId, noteId),
    target: target ?? message.target ?? null,
    reason,
    diagnostics
  });
  if (!targetResult.ok) return reject("invalid");
  if (!["shared-background", "note", "note-link", "pin-link", "anchor-pin", "board-pin"].includes(target.kind)) {
    return reject("invalid");
  }
  if (target.board === "private") return reject("forbidden");
  if (!sharedWorldWritable(shared)) return reject("incompatible");
  if (!Number.isInteger(message.expectedRevision) && message.expectedRevision !== null) {
    return reject("invalid");
  }
  if (message.expectedRevision !== null && message.expectedRevision < 0) return reject("invalid");

  if (target.kind === "shared-background") {
    if (!senderIsGM(senderUserId)) return reject("forbidden");
    if (!layoutPage(shared)) return reject("missing");
  }

  if (target.kind === "note") {
    const page = notePageIn(shared, target.noteId);
    if (!page) return reject("missing");
    if (noteSchemaProblem(page)) return reject("incompatible");
    if (page.system.deleted) return reject("trashed");
    if (!isLeaseValid(message.lease) || !senderOwnsLease(message.lease, senderUserId)
        || message.lease.noteId !== target.noteId) {
      return reject("leaseLost");
    }
  } else if (["note-link", "pin-link", "anchor-pin", "board-pin"].includes(target.kind)) {
    const affected = appearanceTargetNoteIds(shared, target);
    // Only note-owned targets require an attached note. A free board pin
    // (noteId: "") is a valid appearance target; its own existence is checked
    // separately below.
    if ((target.kind === "note-link" || target.kind === "anchor-pin") && !affected.length) {
      return reject("missing");
    }
    if (target.kind === "board-pin"
        && !own(layoutPage(shared)?.system?.pins, target.pinId)) {
      return reject("missing");
    }
    for (const id of affected) {
      const page = notePageIn(shared, id);
      if (!page) return reject("missing");
      if (noteSchemaProblem(page)) return reject("incompatible");
      if (page.system.deleted && target.kind !== "board-pin") return reject("trashed");
    }
    if (affected.length) {
      const unlocked = assertUnlocked(affected);
      if (!unlocked.ok) return reject("locked");
    }
  }

  const source = appearanceSource(shared, target);
  if (!source.page) return reject("missing");
  if (target.kind === "note-link" && !source.link) return reject("missing");
  if (target.kind === "pin-link" && !source.link) return reject("missing");
  if (target.kind === "anchor-pin" && !source.anchor) return reject("missing");
  if (target.kind === "board-pin" && !source.pin) return reject("missing");

  const replay = recentRequestReplay(source.raw, requestId);
  if (replay) {
    return {
      type: "appearanceApplied",
      ...replyBase(requestId, senderUserId, noteId),
      target,
      revision: replay.revision,
      changed: false,
      replayed: true,
      diagnostics: []
    };
  }

  const plan = planAppearancePatch({
    target,
    rawEnvelope: source.raw,
    patch: message.patch,
    expectedRevision: message.expectedRevision,
    leasePresent: Boolean(message.lease),
    actorId: senderUserId,
    aggregateKey: target.kind
  });
  if (!plan.ok) {
    const code = plan.error?.code;
    const reason = code === "missing-target" ? "missing"
      : code === "unsupported-version" ? "unsupported-version"
        : code === "incompatible" ? "incompatible"
          : code === "staleRevision" ? "staleRevision"
            : code === "forbidden" ? "forbidden"
              : code === "no-active-gm" ? "noActiveGM"
                : code === "invalid" ? "invalid" : "storage-failed";
    return reject(reason, plan.error ? [plan.error] : []);
  }

  if (!plan.changed) {
    return {
      type: "appearanceApplied",
      ...replyBase(requestId, senderUserId, noteId),
      target,
      revision: plan.revision,
      changed: false,
      diagnostics: plan.diagnostics
    };
  }

  const envelope = nextEnvelopeFromPlan(plan, { requestId, actorId: senderUserId });
  // GM epoch/authority can change while the queued job runs; never persist under a former GM.
  if (game.users.activeGM?.id !== game.user.id) return reject("noActiveGM");
  try {
    await persistAppearanceEnvelope(source, target, envelope);
  } catch (err) {
    console.error("Journalinator: appearance write failed", err);
    return reject("storage-failed");
  }
  try {
    Hooks.callAll("journalinatorAppearanceChanged", {
      type: "settings",
      targets: [target],
      requestId,
      actorId: senderUserId
    });
  } catch (err) {
    console.error("Journalinator: appearance change hook failed", err);
  }
  return {
    type: "appearanceApplied",
    ...replyBase(requestId, senderUserId, noteId),
    target,
    revision: envelope.revision,
    changed: true,
    diagnostics: plan.diagnostics
  };
}

export async function handleAppearanceSave(shared, message, senderUserId) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  const noteId = message.noteId;
  const reject = reason => ({
    type: "noteAppearanceRejected",
    ...replyBase(requestId, senderUserId, noteId),
    reason
  });
  if (!sharedWorldWritable(shared)) return reject("incompatible");
  const page = notePageIn(shared, noteId);
  if (!page) return reject("missing");
  if (noteSchemaProblem(page)) return reject("incompatible");
  if (page.system.deleted) return reject("trashed");
  if (!leaseOwnsTarget(message.lease, noteId, senderUserId)) {
    return reject("leaseLost");
  }
  if (!isLayout(message.layout)) return reject("invalid");
  const skin = cleanNoteSkin(message.skin);
  if (!skin) return reject("invalid");

  const updatedAt = Date.now();
  try {
    await page.update({
      "system.layout": message.layout,
      "system.skin": skin,
      "system.updatedAt": updatedAt
    });
  } catch (err) {
    console.error("Journalinator: note appearance save failed", err);
    return reject("invalid");
  }
  return {
    type: "noteAppearanceAck",
    ...replyBase(requestId, senderUserId, noteId),
    layout: message.layout,
    skin,
    updatedAt
  };
}
