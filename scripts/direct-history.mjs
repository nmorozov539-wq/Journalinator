/**
 * Per-client canvas history for direct-mode (GM-free) shared writes.
 *
 * Direct mode has no authoritative GM queue, so a shared canvas history cannot be stored on an
 * authority. Each client keeps its own in-memory stack for the writes *it* confirmed. The stack
 * is keyed by world, user and shared container, so two users (or a user with two separate
 * clients) never see or spend each other's steps. The private workspace keeps its existing
 * owner-local history and is deliberately not touched by this module.
 *
 * ## Recording boundary
 *
 * `beginDirectHistory(message, …)` captures the narrow values a command may change. The caller
 * runs the normal direct dispatcher and then calls `finishDirectHistory(token, result, …)`. Only
 * a confirmed write records an entry:
 *
 * - `false`/`null`, a `*Rejected`/`*Denied`/`*Partial` typed result and a thrown handler all
 *   discard the token, so a refused or half-durable write creates no undo step;
 * - an untyped `undefined`/`true` result (the existing card/label handlers) is confirmed by the
 *   captured values actually changing.
 *
 * The captured values are the exact keyed paths the direct command writes: card fields, one
 * label key, one card key, `deleted`, or keyed link/tombstone/anchor keys. No whole array/map or
 * snapshot is ever recorded or written back.
 *
 * ## Replay safety
 *
 * Before an Undo/Redo applies anything, every affected key must still equal the recorded
 * after-state (Undo) or before-state (Redo). One mismatch refuses the *whole* step with the
 * existing stale notice and keeps it on the stack. Writes then use the same narrow keyed paths;
 * a later, unrelated peer change is never overwritten.
 */

import { canvasWriteGroup, sameHistory } from "./canvas-history.mjs";
import { isSafeObjectKey } from "./board/keys.mjs";
import { readLinks } from "./board/link-store.mjs";
import { endpointPinRef, routePinRef } from "./board/pin-merge.mjs";
import { getContainerIds } from "./store/containers.mjs";
import { t } from "./i18n.mjs";

/** Commands whose confirmed direct write is reversible through this module. */
export const DIRECT_HISTORY_TYPES = Object.freeze([
  "moveCard", "moveCards", "setCardSizing", "setCardLayers",
  "addLabel", "updateLabel", "removeLabel",
  "deleteNote", "deleteNotes", "restoreNote",
  "createLink", "updateLink", "deleteLink",
  "addCardAnchor", "moveCardAnchor", "removeCardAnchor", "boardPinAction",
  "setMainPinEnabled", "setNoteAttachment"
]);

const TRACKED = new Set(DIRECT_HISTORY_TYPES);
const HISTORY_LIMIT = 100;
/** Same bound as the shared write handlers; a refused oversized batch captures nothing. */
const MAX_HISTORY_MEMBERS = 50;

const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const safeId = value => isSafeObjectKey(value);
const plainObject = value => !!value && typeof value === "object" && !Array.isArray(value);

function layoutPage(shared) {
  const id = getContainerIds()?.layoutPage;
  return id ? shared?.pages?.get(id) ?? null : null;
}

function systemOf(shared, target, noteId) {
  if (target === "layout") return layoutPage(shared)?.system ?? null;
  const page = shared?.pages?.get(noteId);
  return page?.type?.endsWith(".note") ? page.system : null;
}

function readPath(system, path) {
  let value = system;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

const fieldProbe = (target, noteId, path) => ({ kind: "value", target, noteId, path });
const anchorsProbe = (noteId, anchorId = null) => ({ kind: "anchors", noteId, anchorId });
const mapProbe = (map, ids = null) => ({ kind: "map", map, ids });
const labelsProbe = filter => ({ kind: "labels", filter });
const linkProbe = (noteId, mode, linkId = null, targetId = null) =>
  ({ kind: "link", noteId, mode, linkId, targetId });

function cardFields(noteId, ...fields) {
  return fields.map(field => fieldProbe("layout", null, `cards.${noteId}.${field}`));
}

/**
 * Link writes may create or prune anchors on the endpoints and on route-waypoint cards. Those
 * anchor registries are separate keyed maps, so record each affected card at key granularity.
 */
function linkAnchorProbes(sourceId, link) {
  const probes = [];
  const seen = new Set();
  const add = noteId => {
    if (!safeId(noteId) || seen.has(noteId) || probes.length >= 25) return;
    seen.add(noteId);
    probes.push(anchorsProbe(noteId));
  };
  add(sourceId);
  add(link?.targetId);
  for (const entry of Array.isArray(link?.routeAnchors) ? link.routeAnchors : []) {
    add(entry?.noteId);
  }
  return probes;
}

/**
 * Narrow probe list for one command. Returning `null` means the command is either untracked or
 * already invalid before the dispatcher sees it; no token is captured in that case.
 */
function probesFor(message, shared, userId) {
  if (!message || !TRACKED.has(message.type)) return null;
  // The sender id is part of the link/anchor identity but not needed for capture; keep the
  // parameter so callers cannot accidentally record another user's command in this stack.
  if (!userId) return null;
  switch (message.type) {
    case "moveCard": {
      if (!safeId(message.noteId)) return null;
      return cardFields(message.noteId, "x", "y", "autoSizeOrigin");
    }
    case "moveCards": {
      if (!Array.isArray(message.moves) || !message.moves.length
          || message.moves.length > MAX_HISTORY_MEMBERS) return null;
      const probes = [];
      for (const move of message.moves) {
        if (!safeId(move?.noteId)) return null;
        probes.push(...cardFields(move.noteId, "x", "y", "autoSizeOrigin"));
      }
      return probes;
    }
    case "setCardSizing": {
      if (!safeId(message.noteId)) return null;
      return cardFields(message.noteId, "sizing", "autoSizeOrigin", "x", "y");
    }
    case "setCardLayers": {
      if (!Array.isArray(message.entries) || !message.entries.length
          || message.entries.length > MAX_HISTORY_MEMBERS) return null;
      const probes = [];
      for (const entry of message.entries) {
        if (!safeId(entry?.noteId)) return null;
        probes.push(...cardFields(entry.noteId, "layer"));
      }
      return probes;
    }
    case "addLabel": {
      const noteId = typeof message.noteId === "string" ? message.noteId : "";
      if (noteId && !safeId(noteId)) return null;
      if (!noteId) return [labelsProbe({ newOnly: true })];
      return [labelsProbe({ noteId, stamp: message.stamp ?? "" })];
    }
    case "updateLabel": {
      if (!safeId(message.labelId)) return null;
      return [labelsProbe({ labelId: message.labelId })];
    }
    case "removeLabel": {
      if (!safeId(message.labelId)) return null;
      const label = layoutPage(shared)?.system?.labels?.[message.labelId];
      if (!label) return null;
      return [labelsProbe({
        labelId: message.labelId,
        noteId: label.noteId ?? "",
        stamp: label.stamp ?? ""
      })];
    }
    case "deleteNote":
    case "restoreNote": {
      if (!safeId(message.noteId)) return null;
      return [
        fieldProbe("note", message.noteId, "deleted"),
        fieldProbe("layout", null, `cards.${message.noteId}`)
      ];
    }
    case "deleteNotes": {
      if (!Array.isArray(message.noteIds) || !message.noteIds.length
          || message.noteIds.length > MAX_HISTORY_MEMBERS) return null;
      const probes = [];
      const seen = new Set();
      for (const noteId of message.noteIds) {
        if (!safeId(noteId) || seen.has(noteId)) return null;
        seen.add(noteId);
        probes.push(fieldProbe("note", noteId, "deleted"));
        probes.push(fieldProbe("layout", null, `cards.${noteId}`));
      }
      return probes;
    }
    case "addCardAnchor":
    case "moveCardAnchor":
    case "removeCardAnchor": {
      if (!safeId(message.noteId)) return null;
      const probes = [anchorsProbe(message.noteId, message.anchorId ?? null)];
      if (message.type === "removeCardAnchor") probes.push(mapProbe("pinLinks"));
      return probes;
    }
    case "boardPinAction": {
      const action = message.action;
      if (!action || typeof action !== "object") return null;
      if (action.type === "move" && action.ref?.startsWith("n:")) {
        const parts = action.ref.split(":");
        if (parts.length === 3 && safeId(parts[1]) && safeId(parts[2])
            && action.noteId === parts[1]) return [anchorsProbe(parts[1], parts[2])];
      }
      if (["add", "move", "delete"].includes(action.type)) {
        return [mapProbe("pins"), ...(action.type === "delete" ? [mapProbe("pinLinks")] : [])];
      }
      if (["connect", "updateLink", "deleteLink"].includes(action.type)) {
        return [mapProbe("pinLinks")];
      }
      return null;
    }
    case "setMainPinEnabled": {
      if (!safeId(message.noteId)) return null;
      return [fieldProbe("note", message.noteId, "attachment.mainPinEnabled"),
        anchorsProbe(message.noteId, "main")];
    }
    case "setNoteAttachment": {
      const fields = message.fields;
      if (!fields || fields.mainPinEnabled !== false
          || !Array.isArray(message.noteIds) || !message.noteIds.length
          || message.noteIds.length > MAX_HISTORY_MEMBERS) return null;
      const probes = [];
      for (const noteId of message.noteIds) {
        if (!safeId(noteId)) return null;
        for (const field of Object.keys(fields)) {
          if (!["mainPinEnabled", "mainSnapRadius", "minorSnapRadius", "pinStyle"].includes(field)) {
            return null;
          }
          probes.push(fieldProbe("note", noteId, `attachment.${field}`));
        }
      }
      return probes;
    }
    case "createLink": {
      if (!safeId(message.sourceId) || !safeId(message.targetId)) return null;
      const sourcePage = shared.pages.get(message.sourceId);
      const existing = readLinks(sourcePage).find(link => link.targetId === message.targetId);
      return [
        linkProbe(message.sourceId, existing ? "existing" : "new", existing?.id ?? null,
          message.targetId),
        ...linkAnchorProbes(message.sourceId,
          existing ?? { targetId: message.targetId, routeAnchors: [] })
      ];
    }
    case "updateLink": {
      if (!safeId(message.noteId) || !safeId(message.linkId)) return null;
      const page = shared.pages.get(message.noteId);
      const existing = readLinks(page).find(link => link.id === message.linkId);
      if (!existing) return null;
      return [
        linkProbe(message.noteId, "existing", existing.id),
        ...linkAnchorProbes(message.noteId, existing)
      ];
    }
    case "deleteLink": {
      if (!safeId(message.noteId) || !safeId(message.linkId)) return null;
      const page = shared.pages.get(message.noteId);
      const existing = readLinks(page).find(link => link.id === message.linkId);
      if (!existing) return null;
      return [
        linkProbe(message.noteId, "delete", existing.id),
        ...linkAnchorProbes(message.noteId, existing)
      ];
    }
    default:
      return null;
  }
}

function readProbe(shared, probe) {
  if (probe.kind === "value") {
    return clone(readPath(systemOf(shared, probe.target, probe.noteId), probe.path));
  }
  if (probe.kind === "anchors") {
    return clone(layoutPage(shared)?.system?.cards?.[probe.noteId]?.anchors ?? {});
  }
  if (probe.kind === "map") {
    return clone(layoutPage(shared)?.system?.[probe.map] ?? {});
  }
  if (probe.kind === "labels") {
    return { map: clone(layoutPage(shared)?.system?.labels ?? {}) };
  }
  if (probe.kind === "link") {
    const page = shared.pages.get(probe.noteId);
    const links = readLinks(page);
    const ids = links.map(link => link.id);
    const link = probe.mode === "new" ? undefined : links.find(item => item.id === probe.linkId);
    return {
      ids,
      link: clone(link),
      tombstone: probe.linkId
        ? clone(readPath(systemOf(shared, "note", probe.noteId),
          `linkTombstones.${probe.linkId}`))
        : undefined
    };
  }
  return undefined;
}

function change(target, noteId, path, before, after) {
  return { target, noteId, path, before, after };
}

function diffWholeMap(target, noteId, basePath, before, after) {
  const changes = [];
  const ids = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  for (const id of ids) {
    if (!safeId(id)) continue;
    const previous = before?.[id];
    const next = after?.[id];
    if (sameHistory(previous, next)) continue;
    changes.push(change(target, noteId, `${basePath}.${id}`, clone(previous), clone(next)));
  }
  return changes;
}

function diffLinkFields(noteId, linkId, before, after) {
  if (sameHistory(before, after)) return [];
  if (!plainObject(before) || !plainObject(after)) {
    return [change("note", noteId, `linkMap.${linkId}`, clone(before), clone(after))];
  }
  const changes = [];
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const field of fields) {
    if (!safeId(field)) continue;
    if (sameHistory(before[field], after[field])) continue;
    changes.push(change("note", noteId, `linkMap.${linkId}.${field}`,
      clone(before[field]), clone(after[field])));
  }
  return changes;
}

function labelMatches(id, value, beforeMap, afterMap, filter) {
  if (filter.labelId) {
    if (id === filter.labelId) return true;
    // A stamp removal also deletes duplicate stamp rows for the same note; a plain label
    // removal touches only its own id.
    if (!filter.stamp) return false;
  }
  if (filter.newOnly) {
    return !Object.hasOwn(beforeMap, id) && Object.hasOwn(afterMap, id);
  }
  const noteId = value?.noteId ?? "";
  const stamp = value?.stamp ?? "";
  return noteId === (filter.noteId ?? "") && stamp === (filter.stamp ?? "");
}

function diffProbe(shared, probe, before, result = null, message = null) {
  if (probe.kind === "value") {
    const after = readPath(systemOf(shared, probe.target, probe.noteId), probe.path);
    return sameHistory(before, after) ? []
      : [change(probe.target, probe.noteId, probe.path, clone(before), clone(after))];
  }
  if (probe.kind === "anchors") {
    const after = layoutPage(shared)?.system?.cards?.[probe.noteId]?.anchors ?? {};
    const changed = diffWholeMap("layout", null, `cards.${probe.noteId}.anchors`, before, after);
    const anchorId = probe.anchorId ?? result?.anchorId;
    return anchorId ? changed.filter(item => item.path.endsWith(`.${anchorId}`)) : changed;
  }
  if (probe.kind === "map") {
    const after = layoutPage(shared)?.system?.[probe.map] ?? {};
    const changed = diffWholeMap("layout", null, probe.map, before, after);
    const action = message?.action;
    const ids = new Set();
    if (probe.map === "pins") {
      if (result?.pinId) ids.add(result.pinId);
      if (action?.ref?.startsWith("p:")) ids.add(action.ref.slice(2));
    } else {
      if (result?.linkId) ids.add(result.linkId);
      if (action?.linkId) ids.add(action.linkId);
      for (const id of result?.removedPinLinkIds ?? []) ids.add(id);
    }
    return changed.filter(item => ids.has(item.path.slice(probe.map.length + 1)));
  }
  if (probe.kind === "labels") {
    const after = layoutPage(shared)?.system?.labels ?? {};
    const changes = [];
    const ids = new Set([...Object.keys(before.map), ...Object.keys(after)]);
    for (const id of ids) {
      if (!safeId(id)) continue;
      const previous = before.map[id];
      const next = after[id];
      if (sameHistory(previous, next)) continue;
      if (!labelMatches(id, previous ?? next, before.map, after, probe.filter)) continue;
      changes.push(change("layout", null, `labels.${id}`, clone(previous), clone(next)));
    }
    return changes;
  }
  if (probe.kind === "link") {
    const page = shared.pages.get(probe.noteId);
    const links = readLinks(page);
    if (probe.mode === "new") {
      const created = links.find(link => !before.ids.includes(link.id)
        && (!probe.targetId || link.targetId === probe.targetId));
      return created
        ? [change("note", probe.noteId, `linkMap.${created.id}`, undefined, clone(created))]
        : [];
    }
    const after = links.find(link => link.id === probe.linkId);
    if (probe.mode === "existing") {
      return after ? diffLinkFields(probe.noteId, probe.linkId, before.link, after) : [];
    }
    // deleteLink: remove the exact map key and write the tombstone that made the delete durable.
    const changes = [];
    if (before.link !== undefined && !after) {
      changes.push(change("note", probe.noteId, `linkMap.${probe.linkId}`,
        clone(before.link), undefined));
    }
    const tombstone = readPath(systemOf(shared, "note", probe.noteId),
      `linkTombstones.${probe.linkId}`);
    if (!sameHistory(before.tombstone, tombstone)) {
      changes.push(change("note", probe.noteId, `linkTombstones.${probe.linkId}`,
        clone(before.tombstone), clone(tombstone)));
    }
    return changes;
  }
  return [];
}

/** True only for a result the direct dispatcher considers durable/applied. */
function confirmedWrite(result) {
  if (result === false || result === null) return false;
  if (result === true || result === undefined) return true;
  if (typeof result === "string") return !/(Rejected|Denied|Partial|Unavailable)$/.test(result);
  if (result.ok === false) return false;
  if (result.type === "pinWrite") return result.ok === true;
  if (typeof result.type === "string") return /Applied$/.test(result.type);
  return result.ok === true;
}

/* ------------------------------------------------------------------------------------------------
 * History stacks
 * ---------------------------------------------------------------------------------------------- */

const stacks = new Map();
const subscribers = new Set();

function historyKey(userId, shared) {
  const world = globalThis.game?.world?.id ?? "";
  return `${world}:${userId ?? ""}:${shared?.id ?? ""}`;
}

function historyFor(userId, shared) {
  if (!userId || !shared?.id) return null;
  const key = historyKey(userId, shared);
  if (!stacks.has(key)) stacks.set(key, createDirectHistory());
  return stacks.get(key);
}

function notifyChanged() {
  for (const subscriber of [...subscribers]) {
    try { subscriber(); } catch (error) { console.error("Journalinator: direct history listener failed", error); }
  }
}

/** Subscribe to local stack changes so the canvas buttons can refresh their disabled state. */
export function subscribeDirectHistory(listener) {
  if (typeof listener !== "function") return () => {};
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

const changeKey = item => `${item.target}:${item.noteId ?? ""}:${item.path}`;

function createDirectHistory() {
  const past = [];
  const future = [];
  const pending = [];
  let busy = false;
  let tail = Promise.resolve();

  const state = () => ({ canUndo: !busy && past.length > 0, canRedo: !busy && future.length > 0, busy });

  const api = {
    state,
    clear() {
      if (busy) { pending.push(() => api.clear()); return; }
      past.length = future.length = 0;
      notifyChanged();
    },
    record(changes, group = null) {
      if (busy) {
        const copy = clone(changes);
        pending.push(() => api.record(copy, group));
        return true;
      }
      const incoming = (Array.isArray(changes) ? changes : [])
        .filter(item => item && typeof item.path === "string");
      if (!incoming.length) return false;
      const previous = past.at(-1);
      if (group && previous?.group === group && !future.length) {
        const byKey = new Map(previous.changes.map(item => [changeKey(item), item]));
        let compatible = true;
        for (const item of incoming) {
          const existing = byKey.get(changeKey(item));
          if (existing && !sameHistory(existing.after, item.before)) { compatible = false; break; }
        }
        if (compatible) {
          for (const item of incoming) {
            const key = changeKey(item);
            const existing = byKey.get(key);
            if (existing) existing.after = clone(item.after);
            else {
              const copy = clone(item);
              previous.changes.push(copy);
              byKey.set(key, copy);
            }
          }
          previous.changes = previous.changes.filter(item => !sameHistory(item.before, item.after));
          if (!previous.changes.length) past.pop();
          future.length = 0;
          notifyChanged();
          return true;
        }
      }
      past.push({ changes: clone(incoming), group });
      if (past.length > HISTORY_LIMIT) past.shift();
      future.length = 0;
      notifyChanged();
      return true;
    },
    replay(direction, apply) {
      const run = async () => {
        const source = direction === "redo" ? future : past;
        const destination = direction === "redo" ? past : future;
        const entry = source.at(-1);
        if (!entry) return false;
        busy = true;
        notifyChanged();
        try {
          if (await apply(clone(entry.changes), direction === "redo", entry) !== true) return false;
          source.pop();
          destination.push(entry);
          return true;
        } finally {
          busy = false;
          while (pending.length) pending.shift()();
          notifyChanged();
        }
      };
      const result = tail.then(run, run);
      tail = result.catch(() => false);
      return result;
    }
  };
  return api;
}

function applyKeys(path, value) {
  const parts = path.split(".");
  if (value === undefined) {
    const last = parts.pop();
    const parent = parts.length ? `system.${parts.join(".")}` : "system";
    return { [`${parent}.-=${last}`]: null };
  }
  return { [`system.${path}`]: clone(value) };
}

async function applyChanges(shared, changes, forward) {
  const layout = layoutPage(shared);
  if (!layout) throw new Error("missing layout");
  const layoutKeys = {};
  const noteWrites = new Map();
  let deletedTruthy = false;
  for (const item of changes) {
    const desired = forward ? item.after : item.before;
    if (item.target === "layout") {
      Object.assign(layoutKeys, applyKeys(item.path, desired));
      continue;
    }
    const page = shared.pages.get(item.noteId);
    if (!page) throw new Error("missing note");
    const keys = noteWrites.get(page) ?? {};
    Object.assign(keys, applyKeys(item.path, desired));
    noteWrites.set(page, keys);
    if (item.path === "deleted" && desired) deletedTruthy = true;
  }
  const writeNotes = async () => {
    for (const [page, keys] of noteWrites) {
      if (Object.keys(keys).length) {
        const result = await page.update(keys);
        if (result === null || result === false) throw new Error("uncertain note history write");
      }
    }
  };
  const writeLayout = async () => {
    if (Object.keys(layoutKeys).length) {
      const result = await layout.update(layoutKeys);
      if (result === null || result === false) throw new Error("uncertain layout history write");
    }
  };
  const hasDeleted = changes.some(item => item.target === "note" && item.path === "deleted");
  // Trash writes the marker before removing the card; restore writes the card before clearing the
  // marker. Other operations write their keyed note/link data before layout side effects.
  if (hasDeleted && !deletedTruthy) {
    await writeLayout();
    await writeNotes();
  } else if (hasDeleted) {
    await writeNotes();
    await writeLayout();
  } else {
    await writeNotes();
    await writeLayout();
  }
}

/**
 * Capture the narrow before-state of a direct command. Returns `null` for untracked commands.
 * The caller must pass the token to `finishDirectHistory` after the dispatcher resolves.
 */
export function beginDirectHistory(message, { shared, userId } = {}) {
  if (!shared || !userId) return null;
  if (message?.type === "boardPinAction" && (message.action?.type === "merge"
      || message.action?.type === "move" && (message.action?.noteId
        || message.action?.ref?.startsWith("n:"))
        && message.action?.noteId !== message.action?.ref?.split(":")?.[1])) {
    return { type: message.type, message: clone(message), userId,
      sharedId: shared.id, group: canvasWriteGroup(), probes: [], before: [] };
  }
  const probes = probesFor(message, shared, userId);
  if (!probes?.length) return null;
  return {
    type: message.type,
    message: clone(message),
    userId,
    sharedId: shared.id,
    group: canvasWriteGroup(),
    probes,
    before: probes.map(probe => readProbe(shared, probe))
  };
}

/** Record the confirmed delta. Refused/partial/unchanged writes never create an entry. */
export function finishDirectHistory(token, result, { shared, userId, notify } = {}) {
  if (!token || !shared || token.sharedId !== shared.id) return false;
  if (!confirmedWrite(result)) return false;
  const history = historyFor(token.userId, shared);
  if (!history) return false;
  const changes = [];
  for (let index = 0; index < token.probes.length; index += 1) {
    changes.push(...diffProbe(shared, token.probes[index], token.before[index], result,
      token.message));
  }
  if (Array.isArray(result?.historyChanges)) {
    const explicit = new Set(result.historyChanges.map(changeKey));
    const combined = changes.filter(item => !explicit.has(changeKey(item)))
      .concat(result.historyChanges);
    return history.record(combined, token.group);
  }
  if (!changes.length) return false;
  return history.record(changes, token.group);
}

/** Current button state for one user's shared direct stack. */
export function directHistoryState({ userId = globalThis.game?.user?.id, shared } = {}) {
  const history = historyFor(userId, shared);
  return history ? history.state() : { canUndo: false, canRedo: false, busy: false };
}

/** Drop a stack (tests, world/user teardown). */
export function clearDirectHistory({ userId = globalThis.game?.user?.id, shared } = {}) {
  const history = historyFor(userId, shared);
  history?.clear();
}

/**
 * Undo/redo the newest local step. Every affected key is compared with the recorded expected
 * state first; one mismatch refuses the whole step and leaves it available for retry.
 */
export function replayDirectHistory(direction, { userId = globalThis.game?.user?.id, shared,
  notify = message => globalThis.ui?.notifications?.warn?.(message) } = {}) {
  if (direction !== "undo" && direction !== "redo") return Promise.resolve(false);
  const history = historyFor(userId, shared);
  if (!history || !shared) return Promise.resolve(false);
  return history.replay(direction, async (changes, forward) => {
    const layout = layoutPage(shared);
    for (const item of changes) {
      if (item.target === "layout") {
        if (!layout) { notify(t("JN.History.Stale")); return false; }
        continue;
      }
      if (!shared.pages.get(item.noteId)) { notify(t("JN.History.Stale")); return false; }
    }
    const pendingChanges = [];
    for (const item of changes) {
      // `forward` is true for redo, so the current document must still hold the recorded
      // before-state; undo requires the recorded after-state.
      const expected = forward ? item.before : item.after;
      const desired = forward ? item.after : item.before;
      const current = readPath(systemOf(shared, item.target, item.noteId), item.path);
      if (sameHistory(current, desired)) continue; // An interrupted earlier replay landed this key.
      if (!sameHistory(current, expected)) {
        notify(t("JN.History.Stale"));
        return false;
      }
      pendingChanges.push(item);
    }
    const removingPinLinks = new Set(changes.filter(item => item.target === "layout"
      && item.path.startsWith("pinLinks.")
      && (forward ? item.after : item.before) === undefined)
      .map(item => item.path.split(".")[1]));
    const removedRefs = new Set();
    for (const item of changes) {
      const desired = forward ? item.after : item.before;
      if (item.target === "layout" && desired === undefined) {
        const pin = /^pins\.([A-Za-z0-9_-]+)$/.exec(item.path);
        const anchor = /^cards\.([A-Za-z0-9_-]+)\.anchors\.([A-Za-z0-9_-]+)$/.exec(item.path);
        if (pin) removedRefs.add(`p:${pin[1]}`);
        if (anchor) removedRefs.add(`n:${anchor[1]}:${anchor[2]}`);
      }
      if (item.target === "note" && item.path === "attachment.mainPinEnabled"
          && desired === false) removedRefs.add(`n:${item.noteId}:main`);
    }
    for (const ref of removedRefs) {
      const boardConflict = Object.entries(layout?.system?.pinLinks ?? {}).some(([id, link]) => {
        if (removingPinLinks.has(id)) return false;
        const projected = { ...link };
        for (const item of changes) {
          if (item.target !== "layout" || !item.path.startsWith(`pinLinks.${id}.`)) continue;
          const field = item.path.slice(`pinLinks.${id}.`.length);
          const desired = forward ? item.after : item.before;
          if (desired === undefined) delete projected[field];
          else projected[field] = desired;
        }
        return projected.source === ref || projected.target === ref;
      });
      const noteConflict = [...(shared.pages?.values?.() ?? [])].some(page =>
        page.type?.endsWith(".note") && readLinks(page).some(link => {
          let projected = { ...link };
          for (const item of changes) {
            if (item.target !== "note" || item.noteId !== page.id
                || !item.path.startsWith(`linkMap.${link.id}`)) continue;
            const desired = forward ? item.after : item.before;
            if (item.path === `linkMap.${link.id}`) projected = desired;
            else if (projected) {
              const field = item.path.slice(`linkMap.${link.id}.`.length);
              if (desired === undefined) delete projected[field];
              else projected[field] = desired;
            }
          }
          return projected && (endpointPinRef(projected, page.id, "source") === ref
            || endpointPinRef(projected, projected.targetId, "target") === ref
            || (projected.routeAnchors ?? []).some(entry => routePinRef(entry) === ref));
        }));
      if (boardConflict || noteConflict) {
        notify(t("JN.History.Stale"));
        return false;
      }
    }
    try {
      await applyChanges(shared, pendingChanges, forward);
      if (changes.some(item => !sameHistory(
        readPath(systemOf(shared, item.target, item.noteId), item.path),
        forward ? item.after : item.before))) {
        notify(t("JN.History.Failed"));
        return false;
      }
      return true;
    } catch (error) {
      console.error("Journalinator: direct canvas history write failed", error);
      notify(t("JN.History.Failed"));
      return false;
    }
  });
}
