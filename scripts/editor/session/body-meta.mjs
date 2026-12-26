/**
 * Body-derived metadata shared by the editor session, the socket handlers and the
 * private session.
 *
 * This module owns the two pure answers a persisted body gives us: the structure-aware
 * template slot flags and the stable content hash. It has no session, timer, transport or
 * draft state; the edit-lease state machine stays in `editor/session.mjs`.
 */

import { normalizeTemplateMeta } from "../../templates.mjs";
import { parseDocument } from "../../document/parse.mjs";

/**
 * Structure-aware template metadata for a body. This is the single authority used when a
 * save persists `system.template`: line presence alone is not enough. `parseDocument`
 * only reports a slot as untouched when the seed source is at the parsed slot (a real
 * first-line title, a valid portrait, an immediate H2 caption), so seed-looking text in
 * code or a broken profile structure clears the marker instead of leaving it searchable.
 * Existing flags gate the result. Metadata is retained (with all-false slots) so read-side
 * search can still recognise seed-origin text after every placeholder was replaced; only a
 * note that never had template metadata returns `null`.
 */
export function templateMetaForBody(body, template, { selectedLayout } = {}) {
  const meta = normalizeTemplateMeta(template);
  if (!meta) return null;
  // Retained metadata with every slot already cleared can never regain a marker without a
  // matching placeholder, so avoid reparsing the body on every editor keystroke.
  if (!meta.slots.title && !meta.slots.image && !meta.slots.annotation) {
    return { id: meta.id, slots: { title: false, image: false, annotation: false } };
  }
  const parsed = parseDocument(body, { selectedLayout, template: meta });
  return {
    id: meta.id,
    slots: {
      title: meta.slots.title && parsed.placeholderSlots?.title === true,
      image: meta.slots.image && parsed.placeholderSlots?.image === true,
      annotation: meta.slots.annotation && parsed.placeholderSlots?.annotation === true
    }
  };
}

/** FNV-1a over UTF-16 code units, matching the persisted `lastSave.bodyHash`. */
export function noteBodyHash(body) {
  const text = typeof body === "string" ? body : "";
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
