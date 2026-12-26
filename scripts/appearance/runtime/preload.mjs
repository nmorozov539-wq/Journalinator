/**
 * Appearance asset inventory and preload scheduling.
 *
 * Enumerates the persisted shared/private targets the current user may see, resolves their
 * asset dependencies through the facade and warms the asset service without blocking
 * resolution or appearance startup.
 */

import { getContainerIds } from "../../store/containers.mjs";
import { resolveLayoutPage } from "../../store/desk-binding.mjs";
import { privateStore, inspectWorkspace } from "../../store/private-store.mjs";
import { readLinks } from "../../board/link-store.mjs";
import {
  anchorPinTarget, boardPinTarget, noteLinkTarget, noteTarget, pinLinkTarget,
  privateBackgroundTarget, sharedBackgroundTarget, viewerTarget
} from "../target-builders.mjs";
import { currentUserId, isObject } from "./environment.mjs";

/** Every persisted note/link/pin appearance target the current user may preload. */
export function persistedAppearanceTargets(moduleId) {
  const targets = [sharedBackgroundTarget()];
  if (currentUserId()) targets.push(viewerTarget(currentUserId()));
  const ids = getContainerIds();
  const sharedPage = ids ? globalThis.game?.journal?.get(ids.shared) ?? null : null;
  const layout = ids ? resolveLayoutPage(sharedPage, { ids }) : null;
  for (const page of sharedPage?.pages ?? []) {
    if (page?.type !== `${moduleId}.note` || page.system?.deleted) continue;
    if (isObject(page.system?.appearance)) {
      targets.push(noteTarget(page.id, { board: "shared" }));
    }
    for (const link of readLinks(page)) {
      if (isObject(link?.appearance) && link?.id) {
        targets.push(noteLinkTarget({ board: "shared", noteId: page.id, linkId: link.id }));
      }
    }
  }
  for (const [noteId, card] of Object.entries(layout?.system?.cards ?? {})) {
    for (const [anchorId, anchor] of Object.entries(card?.anchors ?? {})) {
      if (isObject(anchor?.appearance)) {
        targets.push(anchorPinTarget({ board: "shared", noteId, anchorId }));
      }
    }
  }
  for (const [pinId, pin] of Object.entries(layout?.system?.pins ?? {})) {
    if (isObject(pin?.appearance)) targets.push(boardPinTarget({ board: "shared", pinId }));
  }
  for (const [linkId, link] of Object.entries(layout?.system?.pinLinks ?? {})) {
    if (isObject(link?.appearance)) targets.push(pinLinkTarget({ board: "shared", linkId }));
  }
  for (const page of privateStore.pages?.() ?? []) {
    const flags = privateStore.flags?.(page) ?? {};
    if (flags.ownerUserId !== currentUserId() || (flags.state ?? "orphaned") !== "active") continue;
    const status = inspectWorkspace(page);
    if (!status?.ok) continue;
    if (isObject(status.workspace.layout?.appearance)) {
      targets.push(privateBackgroundTarget(page.id));
    }
    for (const [noteId, note] of Object.entries(status.workspace.notes ?? {})) {
      if (note?.deleted) continue;
      if (isObject(note?.appearance)) {
        targets.push(noteTarget(noteId, { board: "private", workspaceId: page.id }));
      }
      for (const link of note?.links ?? []) {
        if (isObject(link?.appearance) && link?.id) {
          targets.push(noteLinkTarget({
            board: "private", workspaceId: page.id, noteId, linkId: link.id
          }));
        }
      }
    }
    for (const [noteId, card] of Object.entries(status.workspace.layout?.cards ?? {})) {
      for (const [anchorId, anchor] of Object.entries(card?.anchors ?? {})) {
        if (isObject(anchor?.appearance)) {
          targets.push(anchorPinTarget({
            board: "private", workspaceId: page.id, noteId, anchorId
          }));
        }
      }
    }
    for (const [pinId, pin] of Object.entries(status.workspace.layout?.pins ?? {})) {
      if (isObject(pin?.appearance)) {
        targets.push(boardPinTarget({ board: "private", workspaceId: page.id, pinId }));
      }
    }
    for (const [linkId, link] of Object.entries(status.workspace.layout?.pinLinks ?? {})) {
      if (isObject(link?.appearance)) {
        targets.push(pinLinkTarget({ board: "private", workspaceId: page.id, linkId }));
      }
    }
  }
  return targets;
}

/** Preload assets referenced by resolved targets without blocking resolution. */
export function preloadResolved({ api, assets, targets = [] }) {
  const refs = [];
  for (const target of targets) {
    try {
      const resolved = api.resolve({ target });
      for (const entry of resolved?.dependencies?.assets ?? []) {
        if (entry?.src) refs.push({ src: entry.src });
      }
    } catch {
      // Authorization failures and invalid targets simply have nothing to preload.
    }
  }
  const unique = [...new Map(refs.map(ref => [ref.src, ref])).values()];
  if (unique.length && typeof assets.preload === "function") void assets.preload(unique);
}

/**
 * Coalesces preload requests into one microtask while the runtime is ready and live.
 * Target enumeration is intentionally lazy so a disposed runtime does no document reads.
 */
export function createPreloadController({ getApi, assets, isReady, isDisposed, moduleId }) {
  let scheduled = false;

  function targetsNow() {
    return persistedAppearanceTargets(moduleId);
  }

  function preloadNow() {
    preloadResolved({ api: getApi(), assets, targets: targetsNow() });
  }

  function schedule() {
    if (scheduled || isDisposed() || !isReady()) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!isDisposed() && isReady()) preloadNow();
    });
  }

  return { schedule, preloadNow };
}
