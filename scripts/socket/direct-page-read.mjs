/**
 * Shared authoritative embedded-page reads for direct shared validation.
 *
 * Foundry v14.367 accepts `index: true` for the embedded-parent query and returns every sibling
 * of that parent as raw plain source records keyed by `_id`, without hydrating any of them. A
 * normal read would hydrate every sibling. Hydrating only a requested raw source locally with
 * `JournalEntryPage.fromSource(source, { pack: undefined })` produces the same normalized detached
 * document layout as the normal read, including schema defaults.
 *
 * Environments that ignore the index flag return hydrated documents; those results are preserved
 * as-is. Readers without a callable `fromSource` conservatively use the original normal GET. Each
 * call performs the same single request, with the same shared parent and current user, and the
 * returned per-read raw map is never populated by eagerly cloning or hydrating siblings.
 * Genuine read failures, missing targets and malformed or mismatched targets fail closed.
 */

function pageIdOf(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.id === "string" && entry.id) return entry.id;
  if (typeof entry._id === "string" && entry._id) return entry._id;
  return null;
}

function isRawPageSource(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const proto = Object.getPrototypeOf(entry);
  if (proto !== Object.prototype && proto !== null) return false;
  if (typeof entry._id !== "string" || !entry._id) return false;
  if (typeof entry.id === "string" && entry.id) return false;
  if (typeof entry.update === "function" || typeof entry.toObject === "function") return false;
  return true;
}

function pageIdentityMatches(page, id) {
  if (!page || typeof page !== "object") return false;
  const idValue = typeof page.id === "string" ? page.id : null;
  const underscore = typeof page._id === "string" ? page._id : null;
  if (idValue && underscore && idValue !== underscore) return false;
  return (idValue ?? underscore) === id;
}

/**
 * Perform one authoritative embedded-parent read for the requested page id.
 *
 * The returned record keeps every returned raw source or hydrated backend document in per-read
 * maps without cloning or hydrating siblings. `resolveDirectPageFromRead` hydrates only the target
 * requested from those maps.
 */
export async function readDirectSharedPages(shared, id) {
  const DocumentClass = globalThis.JournalEntryPage;
  const database = DocumentClass?.database;
  const available = typeof database?.get === "function";
  const indexed = available && typeof DocumentClass?.fromSource === "function";
  const empty = { raw: new Map(), pages: new Map(), ids: [], count: 0 };
  if (!available) {
    return { ok: true, database: false, indexed: false, ...empty };
  }
  const request = { parent: shared, query: { _id: id } };
  if (indexed) request.index = true;
  let result;
  try {
    result = await database.get(DocumentClass, request, globalThis.game?.user);
  } catch (error) {
    return { ok: false, database: true, indexed, reason: "readFailed", error, ...empty };
  }
  let entries;
  try {
    entries = Array.from(result ?? []);
  } catch (error) {
    return { ok: false, database: true, indexed, reason: "readFailed", error, ...empty };
  }
  const raw = new Map();
  const pages = new Map();
  const ids = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (indexed && isRawPageSource(entry)) {
      const entryId = entry._id;
      if (typeof entryId !== "string" || !entryId) continue;
      if (!raw.has(entryId) && !pages.has(entryId)) {
        raw.set(entryId, entry);
        ids.push(entryId);
      }
      continue;
    }
    const entryId = pageIdOf(entry);
    if (!entryId) continue;
    if (!raw.has(entryId) && !pages.has(entryId)) {
      pages.set(entryId, entry);
      ids.push(entryId);
    }
  }
  return { ok: true, database: true, indexed, raw, pages, ids, count: entries.length };
}

/**
 * Resolve one requested detached page from a per-read result. Raw sources are hydrated one at a
 * time through the Foundry defaulting path; hydrated backend results are returned unchanged.
 */
export function resolveDirectPageFromRead(read, id, { expectedType = null } = {}) {
  if (!read || read.ok !== true || !(read.raw instanceof Map) || !(read.pages instanceof Map)) {
    return {
      ok: false,
      reason: read?.reason ?? "readFailed",
      ...(read?.error !== undefined ? { error: read.error } : {}),
      missing: false
    };
  }
  if (typeof id !== "string" || !id) return { ok: false, reason: "missing", missing: true };
  if (read.raw.has(id)) {
    const DocumentClass = globalThis.JournalEntryPage;
    if (typeof DocumentClass?.fromSource !== "function") {
      return {
        ok: false,
        reason: "readFailed",
        error: new Error("JournalEntryPage.fromSource is unavailable"),
        missing: false
      };
    }
    let page;
    try {
      page = DocumentClass.fromSource(read.raw.get(id), { pack: undefined });
    } catch (error) {
      return { ok: false, reason: "malformed", error, missing: false };
    }
    if (!pageIdentityMatches(page, id)) {
      return { ok: false, reason: "malformed", missing: false };
    }
    if (expectedType && page.type !== expectedType) {
      return { ok: false, reason: "malformed", missing: false };
    }
    return { ok: true, page, missing: false, indexed: true };
  }
  if (read.pages.has(id)) {
    const page = read.pages.get(id);
    if (!pageIdentityMatches(page, id)) {
      return { ok: false, reason: "malformed", missing: false };
    }
    if (expectedType && page.type !== expectedType) {
      return { ok: false, reason: "malformed", missing: false };
    }
    return { ok: true, page, missing: false, indexed: false };
  }
  return { ok: false, reason: "missing", missing: true };
}
