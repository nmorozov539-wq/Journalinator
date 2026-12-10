/**
 * Non-UI persistence seam for a confirmed private workspace snapshot.
 *
 * Clones the current workspace, applies one caller mutator, runs the historical
 * anchor/link normalization and writes through `privateStore.save` with an
 * explicit workspace revision. Callers own UI notifications and rendered output.
 */

import { mergeNearbyMinorAnchors, promoteLegacyLinkAnchors } from "../../anchors.mjs";

function deepClone(value) {
  const clone = globalThis.foundry?.utils?.deepClone;
  if (typeof clone === "function") return clone(value);
  return structuredClone(value);
}

/**
 * Reusable non-UI private workspace mutation primitive.
 *
 * It mirrors the historical `PrivateWorkspace#save` seam: clone the confirmed
 * workspace, apply the caller's mutator, run the same anchor/link normalization,
 * then persist through `privateStore.save(page, data, expectedRev, { historyGroup })`. Callers own
 * UI notifications, selection refresh and rendered output; this helper never
 * touches the DOM.
 *
 * `expectedRev` is mandatory. Passing the workspace revision explicitly is the
 * only supported path: an unguarded null would let a stale writer overwrite a
 * concurrent private save.
 */
export async function persistPrivateWorkspace({
  page, workspace, privateStore, expectedRev, mutator, pinsEnabled = true,
  historyGroup = null, history = true, inspected = null
} = {}) {
  if (!privateStore || typeof privateStore.save !== "function") {
    throw new TypeError("persistPrivateWorkspace requires privateStore.save");
  }
  if (!Number.isInteger(expectedRev) || expectedRev < 0) {
    throw new TypeError("persistPrivateWorkspace requires a non-negative integer expectedRev");
  }
  if (typeof mutator !== "function") {
    throw new TypeError("persistPrivateWorkspace requires a mutator");
  }

  const data = deepClone(workspace);
  const signal = mutator(data);
  if (signal === false) return { aborted: true };

  const owners = [
    ...Object.values(data.notes ?? {}),
    ...(data.trash ?? []).map(entry => entry?.note).filter(Boolean)
  ];
  const promoted = pinsEnabled
    ? promoteLegacyLinkAnchors(data.layout?.cards ?? {}, owners)
    : { cards: data.layout?.cards ?? {}, changed: [], links: [] };
  if (promoted.changed.length) data.layout.cards = promoted.cards;
  const byId = new Map(owners.filter(note => note?.id).map(note => [note.id, note]));
  for (const { noteId, links } of promoted.links) {
    const owner = byId.get(noteId);
    if (owner) owner.links = links;
  }
  const merged = mergeNearbyMinorAnchors(data.layout?.cards ?? {}, owners, {
    pinLinks: data.layout?.pinLinks ?? {}
  });
  if (merged.changed.length) data.layout.cards = merged.cards;
  if (merged.links.length || merged.pinLinks.length) {
    for (const { noteId, links } of merged.links) {
      const owner = byId.get(noteId);
      if (owner) owner.links = links;
    }
    for (const { id, source, target } of merged.pinLinks) {
      const pinLink = data.layout?.pinLinks?.[id];
      if (pinLink) Object.assign(pinLink, { source, target });
    }
  }

  const saved = await privateStore.save(page, data, expectedRev, {
    historyGroup, history, origin: "client",
    ...(inspected?.ok && Number(inspected.rev) === expectedRev ? { inspected } : {})
  });
  return { workspace: saved.workspace, rev: saved.rev };
}
