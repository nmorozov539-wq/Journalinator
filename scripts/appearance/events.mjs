/**
 * Coalescing appearance subscriptions.
 *
 * Invalidations raised in one microtask are merged into a single event per
 * listener set. Listener exceptions never stop other listeners. The hub owns no
 * DOM, document or game state and performs no writes.
 */
import { canonicalTarget, validateTarget } from "./schema.mjs";

function targetKey(target) {
  try {
    return canonicalTarget(target);
  } catch {
    return null;
  }
}

export function createEventHub({
  getRegistryRevision = () => 0,
  getPaletteRevision = () => 0,
  schedule = fn => queueMicrotask(fn),
  logger = console
} = {}) {
  /** @type {Set<{targetKey:string|null,listener:(event:Object)=>void}>} */
  const listeners = new Set();
  let pending = null;
  let scheduled = false;
  let disposed = false;

  const deliver = event => {
    for (const entry of [...listeners]) {
      if (entry.targetKey !== null && event.targets.length) {
        const matches = event.targets.some(target => targetKey(target) === entry.targetKey);
        if (!matches) continue;
      }
      try {
        entry.listener(event);
      } catch (err) {
        logger?.error?.("Journalinator: appearance subscriber failed", err);
      }
    }
  };

  const flush = () => {
    scheduled = false;
    const batch = pending;
    pending = null;
    if (!batch || disposed) return;
    const targets = [];
    const seen = new Set();
    for (const target of batch.targets) {
      const key = targetKey(target);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      targets.push(target);
    }
    const types = [...batch.types].sort();
    deliver({
      type: types.includes("settings") ? "settings" : types[0],
      types,
      targets,
      registryRevision: getRegistryRevision(),
      paletteRevision: getPaletteRevision()
    });
  };

  return Object.freeze({
    /**
     * @param {{target?:Object}} [options]
     * @param {(event:Object)=>void} listener
     * @returns {() => void}
     */
    subscribe(options, listener) {
      const target = options?.target ?? null;
      const callback = typeof options === "function" ? options : listener;
      if (typeof callback !== "function") throw new TypeError("Journalinator: appearance listener must be a function");
      const entry = { targetKey: target ? targetKey(target) : null, listener: callback };
      if (target && entry.targetKey === null) throw new TypeError("Journalinator: invalid subscription target");
      if (target) {
        // Validate eagerly so a malformed target never silently receives every event.
        const checked = validateTarget(target);
        if (!checked.ok) throw new TypeError("Journalinator: invalid subscription target");
      }
      listeners.add(entry);
      return () => { listeners.delete(entry); };
    },

    /** Queues one coalesced invalidation. Unknown types are ignored. */
    emit(type, targets = []) {
      if (disposed) return;
      if (!["settings", "definition", "palette", "asset", "change"].includes(type)) return;
      const batchTargets = Array.isArray(targets) ? targets.filter(Boolean) : [];
      if (!pending) pending = { types: new Set(), targets: [] };
      pending.types.add(type);
      for (const target of batchTargets) pending.targets.push(target);
      if (!scheduled) {
        scheduled = true;
        schedule(flush);
      }
    },

    /** Number of active listeners; used by disposal tests. */
    get size() { return listeners.size; },

    dispose() {
      disposed = true;
      listeners.clear();
      pending = null;
    }
  });
}
