/**
 * Derived search, quick-switcher and trash labels.
 *
 * Everything here reads only the v2 note body plus its public author. The Foundry page name,
 * legacy label/blocks/kind/style/location and any hidden/secret metadata never participate:
 * labels are derived with the same T1 parser the canvas renders, so a note without a title is
 * labelled by its visible text (`Image note` / `Empty note` when there is none).
 */
import {
  deriveExcerpt,
  deriveTitle,
  parseDocument,
  plainVisibleText
} from "../document/index.mjs";
import { t } from "../i18n.mjs";

// Bounded derived-document cache. Foundry mutates documents in place, so identity alone is not
// a key: body, stored layout and template are compared exactly on every read. Entries are LRU-
// touched and capped; no parsed object is shared across a different note/source state.
const MAX_SEARCH_ENTRIES = 500;
const parseCache = new Map(); // key -> { id, body, layout, templateKey, parsed }
const derivedCache = new WeakMap(); // parsed -> locale-specific title/excerpt/search text

function noteBody(note) {
  if (typeof note?.system?.body === "string") return note.system.body;
  return typeof note?.body === "string" ? note.body : "";
}

function noteLayout(note) {
  const layout = note?.system?.layout ?? note?.layout;
  return layout === "profile" ? "profile" : "plain";
}

function noteTemplate(note) {
  return note?.system?.template ?? note?.template ?? null;
}

function touch(key, value) {
  parseCache.delete(key);
  parseCache.set(key, value);
  while (parseCache.size > MAX_SEARCH_ENTRIES) parseCache.delete(parseCache.keys().next().value);
}

/** Parsed v2 document for a page or note-view object. Never throws on odd body values. */
function parseNoteDocument(note) {
  const body = noteBody(note);
  const layout = noteLayout(note);
  const template = noteTemplate(note);
  const templateKey = JSON.stringify(template ?? null);
  const id = typeof note?._id === "string" ? note._id : (typeof note?.id === "string" ? note.id : "");
  const key = `${id}\u0000${layout}\u0000${templateKey}`;
  const cached = parseCache.get(key);
  if (cached && cached.body === body && cached.templateKey === templateKey) {
    touch(key, cached);
    return cached.parsed;
  }
  let parsed = null;
  try {
    parsed = parseDocument(body, { selectedLayout: layout, template });
  } catch {
    parsed = null;
  }
  touch(key, { body, layout, templateKey, parsed });
  return parsed;
}

function derivedFor(parsed) {
  if (!parsed) return null;
  const locale = globalThis.game?.i18n?.lang ?? "";
  const cached = derivedCache.get(parsed);
  if (cached?.locale === locale) return cached;
  const labels = noteFallbackLabels();
  const entry = {
    locale,
    title: deriveTitle(parsed, labels),
    visible: plainVisibleText(parsed),
    excerpts: new Map(),
    searchText: null
  };
  derivedCache.set(parsed, entry);
  return entry;
}

function excerptFor(parsed, maxLength) {
  const derived = derivedFor(parsed);
  if (!derived) return "";
  if (!derived.excerpts.has(maxLength)) {
    derived.excerpts.set(maxLength, deriveExcerpt(parsed, maxLength));
  }
  return derived.excerpts.get(maxLength);
}

/** Localized fallback labels for notes without a derived title. */
function noteFallbackLabels() {
  return {
    emptyLabel: t("JN.Search.EmptyNote"),
    imageLabel: t("JN.Search.ImageNote")
  };
}

/** Primary human label: derived title, visible text excerpt, then Image/Empty note. */
export function noteSearchLabel(note) {
  const derived = derivedFor(parseNoteDocument(note));
  return derived ? derived.title : deriveTitle(null, noteFallbackLabels());
}

/** Visible body excerpt (title line excluded). */
export function noteSearchExcerpt(note, maxLength = 70) {
  return excerptFor(parseNoteDocument(note), maxLength);
}

/** Secondary line only when it adds information beyond the primary label. */
export function noteSecondaryExcerpt(note, maxLength = 70) {
  const excerpt = noteSearchExcerpt(note, maxLength);
  if (!excerpt) return "";
  return excerpt === noteSearchLabel(note) ? "" : excerpt;
}

/**
 * Visible body snippet around the first query match. Title-only and author-only matches fall
 * back to the start of the visible body. Length is counted in code points.
 */
export function noteSearchSnippet(note, query, maxLength = 70) {
  const derived = derivedFor(parseNoteDocument(note));
  if (!derived || !derived.visible) return "";
  const chars = Array.from(derived.visible);
  const queryChars = Array.from(String(query ?? "").trim().toLowerCase());
  let matchStart = -1;
  if (queryChars.length) {
    for (let index = 0; index + queryChars.length <= chars.length; index += 1) {
      let matches = true;
      for (let offset = 0; offset < queryChars.length; offset += 1) {
        if (chars[index + offset].toLowerCase() !== queryChars[offset]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        matchStart = index;
        break;
      }
    }
  }
  const limit = Math.max(0, Number(maxLength) || 0);
  if (!limit) return "";
  if (matchStart < 0) return chars.slice(0, limit).join("").trim();
  const before = Math.max(0, Math.floor((limit - queryChars.length) / 2));
  let start = Math.max(0, matchStart - before);
  let end = Math.min(chars.length, start + limit);
  if (end - start < limit) start = Math.max(0, end - limit);
  end = Math.min(chars.length, start + limit);
  const body = chars.slice(start, end).join("").trim();
  return `${start > 0 ? "…" : ""}${body}${end < chars.length ? "…" : ""}`;
}

/** Search matches the derived title, visible body text and the public author name. */
export function noteMatchesQuery(note, query, authorName = "") {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return true;
  const derived = derivedFor(parseNoteDocument(note));
  if (!derived) return String(authorName ?? "").toLowerCase().includes(q);
  if (!derived.searchText) {
    derived.searchText = [derived.title, derived.visible, ""].join("\n").toLowerCase();
  }
  const text = `${derived.searchText}\n${String(authorName ?? "").toLowerCase()}`;
  return text.includes(q);
}

/** Stored layout filter key (never the effective Profile fallback). */
export function noteFilterKey(note) {
  return noteLayout(note);
}

/** Localization key for a note's stored layout. */
export function noteLayoutLabelKey(note) {
  return noteFilterKey(note) === "profile" ? "JN.Layout.Profile" : "JN.Layout.Plain";
}

/**
 * Layout (All = `null`) plus optional author allow-list filter. Uses the stored layout, never
 * the effective Profile fallback.
 */
export function noteMatchesFilters(note, { layout = null, authorIds = null } = {}) {
  if (layout && noteFilterKey(note) !== layout) return false;
  if (authorIds && authorIds.size > 0 && !authorIds.has(note?.system?.authorId)) return false;
  return true;
}

/** Public author display name; never an internal user id. */
export function noteAuthorName(note, users = globalThis.game?.users) {
  const authorId = note?.system?.authorId ?? note?.authorId;
  return users?.get?.(authorId)?.name ?? "";
}

/** Public note date used in duplicate/trash metadata. */
export function noteDateText(note, dateStyle = "created") {
  const value = dateStyle === "updated"
    ? note?.system?.updatedAt ?? note?.updatedAt
    : note?.system?.createdAt ?? note?.createdAt;
  return Number.isFinite(value) && value > 0
    ? new Date(value).toLocaleString(globalThis.game?.i18n?.lang || undefined)
    : "";
}
