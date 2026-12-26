/**
 * Narrow history deltas for direct handlers that already build keyed Foundry updates.
 *
 * Handlers such as bulk pin deletion and clipboard Cut describe their writes as dotted
 * `system.*` paths (including `-=key` deletion markers). This module turns exactly those paths
 * into keyed before/after history changes. It never snapshots or restores a whole document.
 */

import { sameHistory } from "../canvas-history.mjs";
import { applyFoundryChanges } from "../board/link-store.mjs";
import { isSafeObjectKey } from "../board/keys.mjs";

const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function readPath(system, path) {
  let value = system;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

function cleanPath(path) {
  if (typeof path !== "string" || !path) return null;
  const parts = path.split(".");
  if (parts.some(part => !part || part.startsWith("-=") || !isSafeObjectKey(part))) return null;
  return parts.join(".");
}

function change(target, noteId, path, before, after) {
  return { target, noteId, path, before, after };
}

/**
 * Derive keyed history changes from one `page.update`/`layout.update` changes object.
 * Object values use the same Foundry merge semantics as the actual write so the recorded
 * after-state matches what the document stores even for partial object patches.
 */
export function historyChangesFromUpdate(target, noteId, beforeSystem, changes) {
  if (!changes || typeof changes !== "object") return [];
  const keys = Object.keys(changes).filter(key =>
    typeof key === "string" && key.startsWith("system."));
  if (!keys.length) return [];
  const projected = applyFoundryChanges(beforeSystem ?? {}, changes);
  const result = [];
  for (const key of keys) {
    let path = key.slice("system.".length);
    let deletion = false;
    const parts = path.split(".");
    const last = parts[parts.length - 1] ?? "";
    if (last.startsWith("-=")) {
      deletion = true;
      parts[parts.length - 1] = last.slice(2);
      path = parts.join(".");
    }
    const safe = cleanPath(path);
    if (!safe) continue;
    const before = clone(readPath(beforeSystem, safe));
    const after = deletion ? undefined : clone(readPath(projected, safe));
    if (sameHistory(before, after)) continue;
    result.push(change(target, noteId, safe, before, after));
  }
  return result;
}

/**
 * Compare selected keyed paths between before/after system snapshots. Any path not named by the
 * handler's plan is left out so unrelated peer edits never enter the history entry.
 */
export function historyChangesForPaths(target, noteId, beforeSystem, afterSystem, paths) {
  const seen = new Set();
  const result = [];
  for (const raw of Array.isArray(paths) ? paths : []) {
    const stripped = typeof raw === "string" && raw.startsWith("system.")
      ? raw.slice("system.".length) : raw;
    const path = cleanPath(stripped);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const before = clone(readPath(beforeSystem, path));
    const after = clone(readPath(afterSystem, path));
    if (sameHistory(before, after)) continue;
    result.push(change(target, noteId, path, before, after));
  }
  return result;
}
