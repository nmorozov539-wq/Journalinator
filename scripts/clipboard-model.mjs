/**
 * Pure clipboard identifiers, source expectations and chat-reference tokens.
 *
 * The OS clipboard carries only an opaque operation marker plus public chat tokens. The graph
 * snapshot itself lives in the in-memory clipboard service and is resolved by marker nonce.
 *
 * Source expectations hash the *adapter-resolved* links (`readLinks`), not the raw
 * `system.links` array. A version-1 page keeps its links in `system.linkMap`, so reading the
 * legacy array would miss every edit made after migration and let a stale Cut through.
 */
import { readLinks } from "./board/link-store.mjs";

export const CLIPBOARD_VERSION = 1;
export const CLIPBOARD_MARKER_MIME = "application/x-journalinator-clipboard";
export const CLIPBOARD_MARKER_PREFIX = "v1";
export const CHAT_REFERENCE_PREFIX = "@Journalinator";
export const CHAT_REFERENCE_RE = /@Journalinator\[([A-Za-z0-9_-]{1,64})\]/g;

const MAX_REFERENCE_LENGTH = 100;

export function clipboardMarker(nonce, origin = "shared") {
  const safe = typeof nonce === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(nonce)
    ? nonce : "";
  if (!safe) return "";
  const kind = origin === "private" ? "private" : "shared";
  return `${CLIPBOARD_MARKER_PREFIX}:${kind}:${safe}`;
}

export function parseClipboardMarker(value) {
  if (typeof value !== "string") return null;
  const parts = value.split(":");
  if (parts.length !== 3 || parts[0] !== CLIPBOARD_MARKER_PREFIX) return null;
  if (parts[1] !== "shared" && parts[1] !== "private") return null;
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(parts[2])) return null;
  return { version: CLIPBOARD_VERSION, origin: parts[1], nonce: parts[2] };
}

export function chatReferenceToken(noteId) {
  if (typeof noteId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(noteId)) return "";
  return `${CHAT_REFERENCE_PREFIX}[${noteId}]`;
}

export function chatReferenceText(noteIds) {
  return [...new Set((Array.isArray(noteIds) ? noteIds : []).filter(id => chatReferenceToken(id)))]
    .map(chatReferenceToken).join(" ");
}

export function parseChatReferenceTokens(text) {
  if (typeof text !== "string" || !text) return [];
  const ids = [];
  const seen = new Set();
  CHAT_REFERENCE_RE.lastIndex = 0;
  for (const match of text.matchAll(CHAT_REFERENCE_RE)) {
    const id = match[1];
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function opaqueClipboardText(nonce) {
  const safe = typeof nonce === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(nonce) ? nonce : "";
  return safe ? `Journalinator clipboard ${safe}` : "";
}

export function isOpaqueClipboardText(text) {
  return typeof text === "string" && /^Journalinator clipboard [A-Za-z0-9_-]{8,100}$/.test(text.trim());
}

/** Stable JSON for hashing/source comparison. Object keys are sorted recursively. */
export function stableStringify(value) {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

/** FNV-1a over a stable string. Used only for local stale-source comparisons. */
export function stableHash(value) {
  const text = typeof value === "string" ? value : stableStringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function liveNote(system) {
  return system && typeof system === "object" && system.deleted == null;
}

function labelEntriesForNote(labels, noteId) {
  return Object.fromEntries(Object.entries(labels ?? {})
    .filter(([id, label]) => typeof id === "string" && label && typeof label === "object"
      && label.noteId === noteId)
    .sort(([a], [b]) => a.localeCompare(b)));
}

function pinEntriesForNote(pins, noteId) {
  return Object.fromEntries(Object.entries(pins ?? {})
    .filter(([id, pin]) => typeof id === "string" && pin && typeof pin === "object" && pin.noteId === noteId)
    .sort(([a], [b]) => a.localeCompare(b)));
}

function refOwner(ref, pins) {
  if (typeof ref !== "string") return "";
  if (ref.startsWith("n:")) {
    const split = ref.indexOf(":", 2);
    return split > 0 ? ref.slice(2, split) : "";
  }
  if (ref.startsWith("p:")) {
    const id = ref.slice(2);
    return pins?.[id]?.noteId || id;
  }
  return "";
}

function incidentPinLinks(pinLinks, pins, owner) {
  return Object.fromEntries(Object.entries(pinLinks ?? {})
    .filter(([, link]) => link && (refOwner(link.source, pins) === owner
      || refOwner(link.target, pins) === owner))
    .sort(([a], [b]) => a.localeCompare(b)));
}

function noteExpectation(note, card, pins, pinLinks, labels) {
  return {
    id: note.id,
    revision: Number.isInteger(note.revision) ? note.revision : 0,
    bodyHash: stableHash(typeof note.body === "string" ? note.body : ""),
    linksHash: stableHash(readLinks(note)),
    appearanceHash: stableHash(note.appearance ?? null),
    attachmentHash: stableHash(note.attachment ?? null),
    cardHash: stableHash(card ?? null),
    pinsHash: stableHash(pinEntriesForNote(pins, note.id)),
    pinLinksHash: stableHash(incidentPinLinks(pinLinks, pins, note.id)),
    labelsHash: stableHash(labelEntriesForNote(labels, note.id))
  };
}

function freePinExpectation(id, pin, pinLinks, pins) {
  return {
    id,
    hash: stableHash(pin ?? null),
    pinLinksHash: stableHash(incidentPinLinks(pinLinks, pins, id))
  };
}

function pageMap(pages) {
  const map = new Map();
  if (Array.isArray(pages)) {
    for (const page of pages) if (page?.id) map.set(page.id, page);
  } else if (pages && typeof pages.entries === "function") {
    for (const [id, page] of pages.entries()) if (id && page) map.set(id, page);
  } else if (pages && typeof pages === "object") {
    for (const [id, page] of Object.entries(pages)) if (id && page) map.set(id, page);
  }
  return map;
}

export function sharedSourceExpectation(pages, layout, noteIds = [], freePinIds = []) {
  const byId = pageMap(pages);
  const pins = layout?.pins && typeof layout.pins === "object" ? layout.pins : {};
  const pinLinks = layout?.pinLinks && typeof layout.pinLinks === "object" ? layout.pinLinks : {};
  const labels = layout?.labels && typeof layout.labels === "object" ? layout.labels : {};
  const notes = [];
  for (const id of [...new Set(noteIds)]) {
    const page = byId.get(id);
    if (!page) return null;
    const system = page.system ?? {};
    if (!liveNote(system)) return null;
    notes.push(noteExpectation({ id, ...system }, layout?.cards?.[id] ?? null, pins, pinLinks, labels));
  }
  const freePins = [];
  for (const id of [...new Set(freePinIds)]) {
    const pin = pins[id];
    if (!pin || pin.noteId) return null;
    freePins.push(freePinExpectation(id, pin, pinLinks, pins));
  }
  return { notes, freePins };
}

export function privateSourceExpectation(workspace, noteIds = [], freePinIds = []) {
  const notesById = workspace?.notes && typeof workspace.notes === "object" ? workspace.notes : {};
  const layout = workspace?.layout && typeof workspace.layout === "object" ? workspace.layout : {};
  const pins = layout.pins && typeof layout.pins === "object" ? layout.pins : {};
  const pinLinks = layout.pinLinks && typeof layout.pinLinks === "object" ? layout.pinLinks : {};
  const labels = layout.labels && typeof layout.labels === "object" ? layout.labels : {};
  const notes = [];
  for (const id of [...new Set(noteIds)]) {
    const note = notesById[id];
    if (!note) return null;
    notes.push(noteExpectation({ id, ...note }, layout.cards?.[id] ?? null, pins, pinLinks, labels));
  }
  const freePins = [];
  for (const id of [...new Set(freePinIds)]) {
    const pin = pins[id];
    if (!pin || pin.noteId) return null;
    freePins.push(freePinExpectation(id, pin, pinLinks, pins));
  }
  return { notes, freePins };
}

export function sameExpectation(left, right) {
  return !!left && !!right && stableStringify(left) === stableStringify(right);
}

export function expectationIds(expectation) {
  return {
    noteIds: (expectation?.notes ?? []).map(note => note.id),
    freePinIds: (expectation?.freePins ?? []).map(pin => pin.id)
  };
}
