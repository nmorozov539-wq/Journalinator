/** Version trail stored on the note itself, under the note's existing ownership. */
import { getContainerIds } from "./store/containers.mjs";

export const DIRECT_HISTORY_LIMIT = 20;
export const DIRECT_HISTORY_BYTES = 256_000;
const encoder = new TextEncoder();

function safeRecords(page) {
  const raw = page?.system?.directHistory;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

export function listDirectHistoryPage(page) {
  return Object.entries(safeRecords(page)).filter(([id, value]) =>
    /^[A-Za-z0-9_-]{1,100}$/.test(id) && typeof value?.body === "string"
  ).map(([id, value]) => ({ id, ...value }))
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || b.id.localeCompare(a.id));
}

export function planDirectHistory(page, { body, revision, authorId, at = Date.now() }) {
  if (typeof body !== "string") return null;
  const records = listDirectHistoryPage(page);
  if (records[0]?.body === body) return null;
  const id = globalThis.foundry?.utils?.randomID?.() ?? `h${Math.random().toString(36).slice(2)}`;
  const next = { id, body, revision, authorId, at };
  const retained = [next, ...records.filter(record => record.body !== body)];
  const kept = new Set();
  let bytes = 0;
  for (const record of retained) {
    const size = encoder.encode(record.body).length;
    if (kept.size >= DIRECT_HISTORY_LIMIT || bytes + size > DIRECT_HISTORY_BYTES) continue;
    kept.add(record.id);
    bytes += size;
  }
  // An oversized current body cannot be checkpointed; the caller must refuse a restore.
  if (!kept.has(id)) return null;
  const changes = { [`system.directHistory.${id}`]: next };
  for (const record of records) {
    if (!kept.has(record.id)) changes[`system.directHistory.-=${record.id}`] = null;
  }
  return changes;
}

function visiblePage(noteId) {
  if (typeof noteId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(noteId)) return null;
  const sharedId = getContainerIds()?.shared;
  return globalThis.game?.journal?.get?.(sharedId)?.pages?.get?.(noteId) ?? null;
}

export function listDirectHistory(noteId) {
  return listDirectHistoryPage(visiblePage(noteId));
}

export async function recordDirectPreRestore(noteId, body, revision, authorId) {
  const page = visiblePage(noteId);
  if (!page || page.system?.body !== body || page.system?.revision !== revision) return false;
  const changes = planDirectHistory(page, { body, revision, authorId });
  if (!changes) return listDirectHistoryPage(page)[0]?.body === body;
  try {
    const result = await page.update(changes);
    return result !== null && result !== false;
  } catch {
    return false;
  }
}
