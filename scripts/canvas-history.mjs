/** Session-local canvas history. Text, editor receipts and viewport never enter this model. */
export const cloneHistory = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
export function sameHistory(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameHistory(v, b[i]));
  if (!object(a) || !object(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameHistory(a[key], b[key]));
}
export function historyDelta(before, after, path = [], changes = []) {
  if (sameHistory(before, after)) return changes;
  if (object(before) && object(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      historyDelta(before[key], after[key], [...path, key], changes);
    }
  } else changes.push({ path, before: cloneHistory(before), after: cloneHistory(after) });
  return changes;
}
export const historyValue = (value, path) => path.reduce((v, key) => v?.[key], value);
export function matchesHistory(value, changes, forward) {
  return changes.every(change => sameHistory(historyValue(value, change.path), forward ? change.before : change.after));
}
export function patchHistory(value, changes, forward) {
  const result = cloneHistory(value);
  for (const change of changes) {
    const path = [...change.path], key = path.pop();
    let owner = result;
    for (const part of path) owner = owner[part] ??= {};
    const next = forward ? change.after : change.before;
    if (next === undefined) delete owner[key];
    else owner[key] = cloneHistory(next);
  }
  return result;
}

export function createCanvasHistory({ limit = 100, changed = () => {} } = {}) {
  const past = [], future = [], pending = [];
  let busy = false, tail = Promise.resolve();
  const state = () => ({ canUndo: !busy && past.length > 0, canRedo: !busy && future.length > 0, busy });
  const api = {
    state,
    clear() {
      if (busy) { pending.push(() => api.clear()); return; }
      past.length = future.length = 0; changed(state());
    },
    discardWhere(predicate) {
      if (busy) { pending.push(() => api.discardWhere(predicate)); return; }
      for (const stack of [past, future]) {
        for (let i = stack.length - 1; i >= 0; i--) if (predicate(stack[i].changes)) stack.splice(i, 1);
      }
      changed(state());
    },
    record(before, after, group = null) {
      if (busy) {
        const old = cloneHistory(before), next = cloneHistory(after);
        pending.push(() => api.record(old, next, group)); return true;
      }
      const changes = historyDelta(before, after);
      if (!changes.length) return false;
      const previous = past.at(-1);
      if (group && previous?.group === group && !future.length && matchesHistory(before, previous.changes, false)) {
        previous.changes = historyDelta(patchHistory(before, previous.changes, false), after);
        if (!previous.changes.length) past.pop();
      } else {
        past.push({ changes, group });
        if (past.length > limit) past.shift();
      }
      future.length = 0;
      changed(state());
      return true;
    },
    replay(direction, apply) {
      const run = async () => {
        const source = direction === "redo" ? future : past;
        const destination = direction === "redo" ? past : future;
        const entry = source.at(-1);
        if (!entry) return false;
        busy = true; changed(state());
        try {
          if (await apply(entry.changes, direction === "redo", entry) !== true) return false;
          source.pop(); destination.push(entry);
          return true;
        } finally {
          busy = false;
          while (pending.length) pending.shift()();
          changed(state());
        }
      };
      const result = tail.then(run, run);
      tail = result.catch(() => false);
      return result;
    }
  };
  return api;
}

/** Permanently deleted notes invalidate only steps that could bring back their graph. */
export function historyTouchesNotes(changes, ids) {
  const touches = value => {
    if (typeof value === "string") return ids.has(value) || (value.startsWith("n:") && ids.has(value.split(":")[1]));
    if (!value || typeof value !== "object") return false;
    return Object.entries(value).some(([key, child]) => ids.has(key) || touches(child));
  };
  return changes.some(({ path, before, after }) => path.some(key => ids.has(key)) || touches(before) || touches(after));
}

const NOTE_KEYS = [
  "layout", "skin", "attachment", "links", "linkStorageVersion", "linkMap",
  "linkTombstones", "linkMigration", "appearance", "deleted"
];
/** Ignore appearance protocol receipts while retaining every stored visual value. */
export function canvasVisual(value) {
  if (Array.isArray(value)) return value.map(canvasVisual);
  if (!object(value)) return cloneHistory(value);
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "appearance" && object(child) && child.version === 1) {
      result[key] = { version: child.version, values: cloneHistory(child.values ?? {}) };
    } else result[key] = canvasVisual(child);
  }
  return result;
}
const emptyAppearance = () => ({ version: 1, values: {} });
function appearanceOwner(value) {
  const result = canvasVisual(value);
  if (!result.appearance) result.appearance = emptyAppearance();
  return result;
}
export function canvasNote(note) {
  const result = appearanceOwner(Object.fromEntries(NOTE_KEYS.filter(key => Object.hasOwn(note, key)).map(key => [key, note[key]])));
  if (Object.hasOwn(note, "deleted")) result.deleted = cloneHistory(note.deleted);
  if (result.links) result.links = result.links.map(appearanceOwner);
  if (object(result.linkMap)) {
    for (const [id, link] of Object.entries(result.linkMap)) {
      if (object(link)) result.linkMap[id] = appearanceOwner(link);
    }
  }
  return result;
}
export function canvasLayout(layout = {}) {
  const result = appearanceOwner(Object.fromEntries(Object.entries(layout).filter(([key]) => !["schemaVersion", "viewport"].includes(key))));
  for (const card of Object.values(result.cards ?? {})) {
    for (const [id, anchor] of Object.entries(card.anchors ?? {})) card.anchors[id] = appearanceOwner(anchor);
  }
  for (const bucket of ["pins", "pinLinks"]) {
    for (const [id, owner] of Object.entries(result[bucket] ?? {})) result[bucket][id] = appearanceOwner(owner);
  }
  return result;
}
/** Restore visual values but keep appearance revisions monotonic and discard replay receipts. */
export function restoreVisual(current, next) {
  if (Array.isArray(next)) return next.map((value, i) => restoreVisual(
    value?.id && Array.isArray(current) ? current.find(item => item?.id === value.id) : current?.[i], value));
  if (!object(next)) return cloneHistory(next);
  const result = {};
  for (const [key, value] of Object.entries(next)) {
    if (key === "appearance" && object(value) && value.version === 1) {
      const original = current?.[key];
      const projected = original ? canvasVisual({ appearance: original }).appearance : emptyAppearance();
      if (sameHistory(projected, value)) {
        if (current && Object.hasOwn(current, key)) result[key] = cloneHistory(original);
      } else result[key] = { ...cloneHistory(value), revision: (original?.revision ?? 0) + 1, lastWrite: null };
    } else result[key] = key === "deleted" ? cloneHistory(value) : restoreVisual(current?.[key], value);
  }
  return result;
}

const groups = new WeakMap(), requests = new Map();
export function canvasHistoryGroup(group) {
  if (!group || typeof group !== "object") return null;
  if (!groups.has(group)) groups.set(group, globalThis.foundry?.utils?.randomID?.()
    ?? globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
  return groups.get(group);
}
export function registerCanvasHistoryRequest(requestId, group) {
  if (!requestId || !group) return;
  requests.set(requestId, group);
  if (requests.size > 1000) requests.delete(requests.keys().next().value);
}
export function historyRequestGroup(value, previous) {
  if (!value || typeof value !== "object") return null;
  const requestId = value.lastWrite?.requestId;
  if (requestId && requestId !== previous?.lastWrite?.requestId && requests.has(requestId)) return requests.get(requestId);
  for (const [key, child] of Object.entries(value)) {
    const group = historyRequestGroup(child, previous?.[key]);
    if (group) return group;
  }
  return null;
}

export function canvasAffectedNotes(changes, snapshot) {
  const ids = new Set();
  for (const { path, before, after } of changes) {
    if (path[0] === "notes") ids.add(path[1]);
    if (path[0] === "layout" && path[1] === "cards") ids.add(path[2]);
    // Pins, labels and link endpoints may lease notes even when only layout data changes.
    const visit = value => {
      if (typeof value === "string" && value.startsWith("n:")) ids.add(value.split(":")[1]);
      if (typeof value === "string" && value.startsWith("p:")) {
        const noteId = snapshot.layout.pins?.[value.slice(2)]?.noteId;
        if (noteId) ids.add(noteId);
      }
      if (!value || typeof value !== "object") return;
      if (value.noteId) ids.add(value.noteId);
      if (value.targetId) ids.add(value.targetId);
      for (const child of Object.values(value)) visit(child);
    };
    visit(before); visit(after);
    if (path[0] === "layout" && ["pins", "labels", "pinLinks"].includes(path[1])) {
      visit(snapshot.layout[path[1]]?.[path[2]]);
    }
  }
  return [...ids];
}

// A gesture may enqueue several domain writes. Capture its id synchronously at each write
// boundary, before any await, so later gestures and unrelated asynchronous writes stay separate.
let writeGroup = null;
export const canvasWriteGroup = () => writeGroup;
export function withCanvasHistoryGroup(action) {
  const previous = writeGroup;
  writeGroup ??= canvasHistoryGroup({});
  try { return action(); }
  finally { writeGroup = previous; }
}

/** Run one deferred task under an already captured group id (direct mode serializes group writes). */
export function withCanvasHistoryGroupId(group, action) {
  const previous = writeGroup;
  writeGroup = group ?? previous;
  try { return action(); }
  finally { writeGroup = previous; }
}
