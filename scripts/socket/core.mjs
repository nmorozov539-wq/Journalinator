import { getContainerIds } from "../store/containers.mjs";
import {
  MAIN_ANCHOR_ID, canonicalizeMainAnchors, collectAnchorRefs, defaultMainAnchor,
  mergeNearbyMinorAnchors, promoteLegacyLinkAnchors, pruneAnchorRegistry, validAnchorId
} from "../anchors.mjs";
import { isLinkColor, normalizeLinkColor } from "../link-colors.mjs";
import { noteImagePath } from "../image-url.mjs";
import { isSafeObjectKey } from "../board/keys.mjs";
import { cardBox as sharedCardBox } from "../board/geometry.mjs";
import { readLinks } from "../board/link-store.mjs";
import { planAnchorPrune } from "../board/link-anchors.mjs";
import { isFont, isPaper } from "../skins/registry.mjs";
import { worldSchemaStatus } from "../store/schema-guard.mjs";
import { assertUnlocked, isLeaseValid } from "../edit-session.mjs";
import { t } from "../i18n.mjs";
import { MAX_ROUTE_ANCHORS, removeRouteWaypointsFor } from "../route-notes.mjs";
import {
  LINK_ENDS, LINK_MATERIALS, LINK_PATTERNS, LINK_SLACK, LINK_THICKNESS,
  MAX_CARD_ANCHORS, PIN_STYLES, sanitizeCardAnchors
} from "../presentation.mjs";
import { validateEnvelopeForWrite } from "../appearance/schema.mjs";

export const MODULE_ID = "fvtt-journalinator";
export const CHANNEL = `module.${MODULE_ID}`;
const MAX_LABEL_LENGTH = 200;
export const MAX_NOTE_BODY_LENGTH = 200000;
const MAX_COORDINATE = 1000000;
const LINK_DIRECTIONS = new Set(["none", "one", "two"]);
const LINK_LINE_STYLES = new Set(["solid", "dashed"]);
const LINK_MATERIAL_SET = new Set(LINK_MATERIALS);
const LINK_PATTERN_SET = new Set(LINK_PATTERNS);
const LINK_END_SET = new Set(LINK_ENDS);
const PIN_STYLE_SET = new Set(PIN_STYLES);
// `mainPinEnabled` is deliberately absent: the generic attachment batch path must never bypass
// destructive main-pin redistribution. Shared enabling/disabling goes through setMainPinEnabled.
const ATTACHMENT_KEYS = new Set(["mainSnapRadius", "minorSnapRadius", "pinStyle"]);
export const DOCUMENT_ID_RE = /^[a-zA-Z0-9]{16}$/;
export const MAX_NOTE_BATCH = 50;
export const MAX_ANCHOR_ID_LENGTH = 100;
const MAX_REQUEST_ID_LENGTH = 100;
const MAX_SESSION_ID_LENGTH = 100;
export const MAX_EVENT_IDS = 32;
const SIZING_WIDTH_MIN = 160;
const SIZING_WIDTH_MAX = 800;
const SIZING_MIN_HEIGHT_MIN = 80;
const SIZING_MIN_HEIGHT_MAX = 1600;
const SKIN_KEYS = new Set(["paper", "font", "torn", "backgroundImage", "tiltSeed"]);
const GEOMETRY_KEYS = new Set(["sizing", "autoSizeOrigin", "x", "y"]);
const SIZING_KEYS = new Set(["mode", "width", "minHeight"]);
const ORIGIN_KEYS = new Set(["x", "y"]);

/** Mutating whole-note protocol commands; all serialized through the GM write queue. */
export const EDIT_COMMAND_TYPES = new Set([
  "createNote", "beginNoteEdit", "noteEditHeartbeat", "previewNoteBody", "saveNoteBody",
  "saveNoteAppearance", "applyAppearance", "endNoteEdit", "forceUnlockNote",
  "requestNoteEditState", "resolveSaveClaim"
]);

/**
 * Legacy switch commands that belong to a private workspace, not the shared journal. They stay
 * available while incompatible shared data makes the shared board read-only.
 */
export const PRIVATE_WORKSPACE_TYPES = new Set(["privateCreate", "privateAccept", "privateDecline"]);

/** Targeted reply types resolved by `requestEditReply` before the GM-only gate. */
export const EDIT_REPLY_TYPES = new Set([
  "cardLayersApplied", "cardLayersRejected",
  "noteCreated", "noteCreateRejected", "noteEditGranted", "noteEditDenied",
  "noteEditHeartbeatAck", "noteEditHeartbeatRejected", "noteSaveAck", "noteSaveRejected", "noteAppearanceAck",
  "noteAppearanceRejected", "appearanceApplied", "appearanceRejected",
  "noteSaveClaimResolved", "saveClaimResolved",
  "noteEditEnded", "noteEditForced", "noteEditState",
  "clipboardPasteApplied", "clipboardMoveApplied", "clipboardSourceRemoved",
  "clipboardSourceValid", "clipboardStatusResult", "clipboardRejected",
  "privateSaveApplied", "privateSaveRejected"
]);

/** Clipboard commands that use the same targeted request/reply lifecycle as edit commands. */
export const CLIPBOARD_COMMAND_TYPES = new Set([
  "clipboardPasteShared", "clipboardMoveShared", "clipboardRemoveShared",
  "clipboardValidateSource", "clipboardStatus"
]);
/** Notification hook wired to the transport at module entry; core never emits sockets itself. */
let notifyHandler = null;

export function bindSocketNotifications(fn) {
  notifyHandler = typeof fn === "function" ? fn : null;
}

function notifyUser(userId, reason) {
  notifyHandler?.(userId, reason);
}

export function pinsEnabled() {
  return game.settings.get(MODULE_ID, "pinsEnabled") !== false;
}

export function deepClone(value) {
  return typeof foundry.utils.deepClone === "function"
    ? foundry.utils.deepClone(value)
    : structuredClone(value);
}

export function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function senderIsGM(senderUserId) {
  return !!game.users.get(senderUserId)?.isGM;
}
export function rawAttachmentState(notePage) {
  const system = notePage?._source?.system ?? notePage?.system ?? {};
  const present = Object.hasOwn(system, "attachment");
  return {
    attachment: present ? deepClone(system.attachment) : undefined,
    attachmentPresent: present
  };
}

/** Exact deletion-field presence/value, including an explicitly absent key. */
export function rawDeletedState(notePage) {
  const system = notePage?._source?.system ?? notePage?.system ?? {};
  const present = Object.hasOwn(system, "deleted");
  return {
    deleted: present ? deepClone(system.deleted) : undefined,
    deletedPresent: present
  };
}

export function deletedRestoreChanges(state, current) {
  if (!state?.deletedPresent) return { "system.-=deleted": null };
  return objectRestoreChanges("system.deleted", current, state.deleted);
}

/** Update payload that restores an attachment exactly, including removing an absent key. */
export function attachmentRestoreChanges(state, current) {
  if (!state.attachmentPresent) return { "system.-=attachment": null };
  return objectRestoreChanges("system.attachment", current, state.attachment);
}

/**
 * Restores a plain object exactly under Foundry's recursive-merge update semantics: keys added
 * since `current` are deleted explicitly before the captured value is merged back in.
 */
export function objectRestoreChanges(prefix, current, target) {
  const changes = {};
  const next = target && typeof target === "object" ? target : {};
  for (const key of Object.keys(current ?? {})) {
    // Delete every own key absent from the target, not only anchor-shaped ids. Unsafe keys
    // cannot be interpolated into a dotted path and are left to the whole-object restore.
    if (isSafeObjectKey(key) && !Object.hasOwn(next, key)) {
      changes[`${prefix}.-=${key}`] = null;
    }
  }
  changes[prefix] = deepClone(target);
  return changes;
}

/** Exact registry restore, with deletion markers for anchors created after the snapshot. */
export function anchorRestoreChanges(noteId, current, target) {
  return objectRestoreChanges(`system.cards.${noteId}.anchors`, current, target ?? {});
}
/**
 * Keeps only the cosmetic/endpoint fields a link editor is allowed to change, with validated
 * values. Colors accept "" (default), the three slot keys, or the three legacy hexes. In every
 * accepted case the stored value is a slot key, so newly written data never carries a hex.
 * Route waypoints are deliberately not here: `updateLink` must not accept client route changes
 * until the phase-6 transactional operation exists.
 *
 * `anchorContext` is optional: `{ source, target }` are the anchor registries of the source and
 * target cards. When supplied (as `updateLink` does), a non-empty anchor id must exist in the
 * matching registry; `""` clears a reference. An unknown id rejects the whole patch.
 */
export function sanitizeLinkFields(fields, anchorContext = null) {
  if (!fields || typeof fields !== "object") return null;
  const clean = {};
  if (typeof fields.label === "string") clean.label = fields.label.slice(0, MAX_LABEL_LENGTH);
  if (LINK_DIRECTIONS.has(fields.direction)) clean.direction = fields.direction;
  if (isLinkColor(fields.color)) clean.color = normalizeLinkColor(fields.color);
  if (LINK_LINE_STYLES.has(fields.lineStyle)) clean.lineStyle = fields.lineStyle;
  if (LINK_MATERIAL_SET.has(fields.material)) clean.material = fields.material;
  if (Number.isFinite(fields.thickness)) {
    clean.thickness = Math.min(LINK_THICKNESS.max, Math.max(LINK_THICKNESS.min, fields.thickness));
  }
  if (Number.isFinite(fields.slack)) {
    clean.slack = Math.min(LINK_SLACK.max, Math.max(LINK_SLACK.min, fields.slack));
  }
  if (LINK_PATTERN_SET.has(fields.pattern)) clean.pattern = fields.pattern;
  if (LINK_END_SET.has(fields.ends)) clean.ends = fields.ends;
  if (typeof fields.secondaryColor === "string") {
    // A bad secondary color degrades to "no secondary dye", while a bad primary color is rejected.
    clean.secondaryColor = isLinkColor(fields.secondaryColor)
      ? normalizeLinkColor(fields.secondaryColor) : "";
  }
  for (const [key, registry] of [
    ["sourceAnchorId", anchorContext?.source],
    ["targetAnchorId", anchorContext?.target]
  ]) {
    if (!(key in fields)) continue;
    const value = fields[key];
    if (typeof value !== "string") return null;
    if (value !== "" && !validAnchorId(value)) return null;
    if (value !== "" && anchorContext && !(registry && Object.hasOwn(registry, value) && registry[value])) {
      return null;
    }
    clean[key] = value;
  }
  return Object.keys(clean).length ? clean : null;
}

/**
 * Attachment patches use the same reject-unknown rule; radii are clamped to their bounds.
 * `mainPinEnabled` is rejected here on purpose: it has a destructive, undoable operation of its
 * own and must not be toggled through the non-transactional generic path.
 */
export function sanitizeAttachmentFields(fields) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return null;
  if (Object.keys(fields).some(key => !ATTACHMENT_KEYS.has(key))) return null;
  const clean = {};
  if ("mainSnapRadius" in fields) {
    if (!Number.isFinite(fields.mainSnapRadius)) return null;
    clean.mainSnapRadius = Math.min(64, Math.max(0, fields.mainSnapRadius));
  }
  if ("minorSnapRadius" in fields) {
    if (!Number.isFinite(fields.minorSnapRadius)) return null;
    clean.minorSnapRadius = Math.min(32, Math.max(0, fields.minorSnapRadius));
  }
  if ("pinStyle" in fields) {
    if (!PIN_STYLE_SET.has(fields.pinStyle)) return null;
    clean.pinStyle = fields.pinStyle;
  }
  return Object.keys(clean).length ? clean : null;
}

/**
 * Validates the note-local anchor waypoints of a routed thread. Route changes are not accepted by
 * `updateLink` yet; phase 6 adds the dedicated transactional operation. Creation paths still
 * schema-validate the array so no unvalidated route data can enter a new link.
 */
export function sanitizeRouteAnchors(value) {
  if (!Array.isArray(value) || value.length > MAX_ROUTE_ANCHORS) return null;
  const anchors = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    if (typeof entry.noteId !== "string" || !DOCUMENT_ID_RE.test(entry.noteId)) return null;
    if (!validAnchorId(entry.anchorId)) return null;
    anchors.push({ noteId: entry.noteId, anchorId: entry.anchorId });
  }
  return anchors;
}

/** Returns `{ routeAnchors }` only when the field is present and valid. */
/**
 * Route waypoints are safe to publish only when they point at the note itself or another live
 * shared note. A waypoint that names a still-secret note is dropped: publishing its id would let
 * players learn that a hidden note exists even though the note's content stays in the vault.
 */
export function sanitizeSharedRouteAnchors(shared, value, selfId) {
  if (!Array.isArray(value)) return [];
  const anchors = [];
  for (const entry of value) {
    if (anchors.length >= MAX_ROUTE_ANCHORS) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.noteId !== "string" || !entry.noteId) continue;
    if (!validAnchorId(entry.anchorId)) continue;
    if (entry.noteId !== selfId) {
      const page = shared?.pages?.get?.(entry.noteId);
      if (!page || page.type !== `${MODULE_ID}.note` || page.system.deleted) continue;
    }
    anchors.push({ noteId: entry.noteId, anchorId: entry.anchorId });
  }
  return anchors;
}

/**
 * Canonicalizes a copied registry and stamps the main anchor's creator from the trusted note
 * author/sender. Copied minor anchors may keep their original creator; only the main pin is
 * derived from the destination context, so a client cannot spoof its colour/identity.
 */
export function addMainAnchor(anchors, authorId) {
  const clean = sanitizeCardAnchors(anchors);
  const previousMain = Object.values(clean).find(anchor => anchor?.kind === "main") ?? null;
  clean.main = {
    ...defaultMainAnchor(typeof authorId === "string" ? authorId : ""),
    ...(previousMain?.appearance ? { appearance: previousMain.appearance } : {})
  };
  if (Object.keys(clean).length > MAX_CARD_ANCHORS) {
    const overflow = Object.keys(clean).length - MAX_CARD_ANCHORS;
    for (const id of Object.keys(clean).filter(id => id !== MAIN_ANCHOR_ID).slice(0, overflow)) {
      delete clean[id];
    }
  }
  return clean;
}

/** All requested ids must be live shared notes; nothing is written if one is missing/secret. */
export function liveSharedNotePages(shared, noteIds) {
  if (!Array.isArray(noteIds) || !noteIds.length || noteIds.length > MAX_NOTE_BATCH) return null;
  const pages = [];
  for (const noteId of noteIds) {
    if (typeof noteId !== "string") return null;
    const page = shared.pages.get(noteId);
    if (!page || page.type !== `${MODULE_ID}.note` || page.system.deleted) return null;
    pages.push(page);
  }
  return pages;
}

/** Every live shared note page, in deterministic document order. */
export function liveSharedNoteList(shared) {
  return [...(shared?.pages?.values?.() ?? [])]
    .filter(page => page.type === `${MODULE_ID}.note` && !page.system.deleted);
}

/**
 * Every shared note page, including soft-deleted/trashed ones. Reference *collection* must see
 * trashed links too: restoring a note brings its links back, so their anchors cannot be pruned.
 * Layout writes still target live cards only.
 */
export function allSharedNoteList(shared) {
  return [...(shared?.pages?.values?.() ?? [])]
    .filter(page => page.type === `${MODULE_ID}.note`);
}

export function isLiveSharedNotePage(page) {
  return !!page && page.type === `${MODULE_ID}.note` && !page.system.deleted;
}
/**
 * Layout card plus fallback dimensions for pin/thread projection.
 *
 * T10 owns full measured geometry. Until then this reads the v2 manual sizing override,
 * the legacy stored width/height when present, and otherwise the smallest Plain card.
 */
export function cardBox(note, card) {
  return sharedCardBox(card, { width: 220, height: 120 });
}

/**
 * Optional client measurement for projection. Only w/h are accepted; values are clamped so a
 * hostile payload cannot collapse or explode the redistribution geometry. x/y/rotation are never
 * taken from the client.
 */
export function sanitizeProjectionBox(box) {
  if (!box || typeof box !== "object" || Array.isArray(box)) return null;
  if (!Number.isFinite(box.w) || !Number.isFinite(box.h)) return null;
  return {
    w: Math.min(2000, Math.max(40, box.w)),
    h: Math.min(2000, Math.max(40, box.h))
  };
}
/**
 * Captures shared link arrays that reference `noteId` as a route waypoint and the cleaned arrays.
 * Includes trashed owners: their links return on restore, so the waypoint must be gone from the
 * stored array too. Only route entries are removed; every link (and its id/endpoints) survives.
 */
export function routeWaypointCleanup(shared, noteId) {
  const before = [];
  const updates = [];
  for (const sourcePage of allSharedNoteList(shared)) {
    const links = readLinks(sourcePage);
    let touched = false;
    const next = links.map(link => {
      const routes = Array.isArray(link.routeAnchors) ? link.routeAnchors : [];
      if (!routes.some(entry => entry?.noteId === noteId)) return link;
      touched = true;
      return { ...link, routeAnchors: removeRouteWaypointsFor(routes, noteId) };
    });
    if (!touched) continue;
    before.push({ noteId: sourcePage.id, links: deepClone(links) });
    updates.push({ noteId: sourcePage.id, links: next });
  }
  return { before, updates };
}
/**
 * T4b cleanup deferral. A whole-note lease must block every write that touches the note, including
 * incidental anchor cleanup triggered by an unrelated edit. Cleanup is idempotent and safe to
 * defer, so a locked note is skipped here and a later normalize/cleanup pass picks it up once the
 * lease ends.
 */
function cleanupUnlocked(noteId) {
  return assertUnlocked([noteId]).ok;
}

/**
 * Removes unreferenced minor anchors from every live shared card in one layout write. Reference
 * collection uses *all* shared notes (including trashed ones) because restoring a note brings its
 * links back; only the layout is updated. Notes with a live lease are left untouched.
 */
export async function pruneSharedAnchors(shared, layout = layoutPage(shared), linkOverride = null) {
  if (!layout) return;
  // Keyed pages must never be rewritten as legacy link arrays. Anchor cleanup is a keyed layout
  // operation only; promotion/merge of legacy anchors is a v0-only concern.
  const keyed = allSharedNoteList(shared).some(page =>
    Number(page?.system?.linkStorageVersion) >= 1);
  if (keyed) {
    const skipNoteIds = new Set(allSharedNoteList(shared)
      .map(page => page.id)
      .filter(noteId => !cleanupUnlocked(noteId)));
    const changes = planAnchorPrune(allSharedNoteList(shared), layout, { skipNoteIds });
    if (Object.keys(changes).length) await layout.update(changes);
    return;
  }
  // A Foundry page update can resolve before the collection exposes its new links. Use the
  // exact array we just wrote when pruning after a link edit or deletion.
  const notes = allSharedNoteList(shared).map(page => page.id === linkOverride?.noteId
    ? { _id: page.id, system: { links: linkOverride.links } } : page);
  const lockedNotes = notes.filter(note => {
    const noteId = note?._id ?? note?.id;
    return noteId && !cleanupUnlocked(noteId);
  });
  if (lockedNotes.length) {
    // With any card leased, run a reference-only minor-anchor prune. Main/legacy alias folding
    // requires rewriting links and must wait until every affected card can be written.
    const refs = collectAnchorRefs(notes);
    const updates = {};
    for (const [noteId, card] of Object.entries(layout.system.cards ?? {})) {
      if (!cleanupUnlocked(noteId)) continue;
      const anchors = card?.anchors ?? {};
      let changed = false;
      const next = { ...anchors };
      for (const [anchorId, anchor] of Object.entries(anchors)) {
        if (anchor?.kind === "main") continue;
        if (validAnchorId(anchorId) && !refs.get(noteId)?.has(anchorId)) {
          delete next[anchorId];
          updates[`system.cards.${noteId}.anchors.-=${anchorId}`] = null;
          changed = true;
        }
      }
      if (changed) updates[`system.cards.${noteId}.anchors`] = next;
    }
    if (Object.keys(updates).length) await layout.update(updates);
    return;
  }
  // Promote legacy point-only endpoints first, so old links stop rendering as small SVG dots and
  // join the normal pin system. This may create anchors; the merge below then folds any that land
  // on the same physical point.
  const promoted = pinsEnabled()
    ? promoteLegacyLinkAnchors(layout.system.cards ?? {}, notes)
    : { cards: layout.system.cards ?? {}, changed: [], links: [] };
  const promotedLinks = new Map(promoted.links.map(entry => [entry.noteId, entry.links]));
  const promotedNotes = promotedLinks.size
    ? notes.map(note => {
      const noteId = note?._id ?? note?.id;
      const links = promotedLinks.get(noteId);
      return links ? { ...note, system: { ...(note.system ?? {}), links } } : note;
    })
    : notes;
  for (const { noteId, links } of promoted.links) {
    const page = shared.pages.get(noteId);
    if (page?.type === `${MODULE_ID}.note` && cleanupUnlocked(noteId)) {
      await page.update({ "system.links": links });
    }
  }
  // Fold duplicate minors left by an older link-creation bug before any pruning. The rewritten
  // links are written first; canonicalizing mains below then works from the merged arrays so it
  // never rewrites a stale reference back.
  const merged = mergeNearbyMinorAnchors(promoted.cards, promotedNotes, {
    pinLinks: layout.system.pinLinks ?? {}
  });
  const mergedLinks = new Map(merged.links.map(entry => [entry.noteId, entry.links]));
  const mergedNotes = mergedLinks.size
    ? promotedNotes.map(note => {
      const noteId = note?._id ?? note?.id;
      const links = mergedLinks.get(noteId);
      return links ? { ...note, system: { ...(note.system ?? {}), links } } : note;
    })
    : promotedNotes;
  for (const { noteId, links } of merged.links) {
    const page = shared.pages.get(noteId);
    if (page?.type === `${MODULE_ID}.note` && cleanupUnlocked(noteId)) {
      await page.update({ "system.links": links });
    }
  }
  // Fold any legacy non-canonical main next and move its links to the canonical id. Otherwise
  // pruning would remove the referenced main and leave the link dangling on an unknown anchor.
  const canonical = canonicalizeMainAnchors(merged.cards, mergedNotes);
  const canonicalLinks = new Map(canonical.links.map(entry => [entry.noteId, entry.links]));
  const finalNotes = canonicalLinks.size
    ? mergedNotes.map(note => {
      const noteId = note?._id ?? note?.id;
      const links = canonicalLinks.get(noteId);
      return links ? { ...note, system: { ...(note.system ?? {}), links } } : note;
    })
    : mergedNotes;
  for (const { noteId, links } of canonical.links) {
    const page = shared.pages.get(noteId);
    if (page?.type === `${MODULE_ID}.note` && cleanupUnlocked(noteId)) {
      await page.update({ "system.links": links });
    }
  }
  const changed = pruneAnchorRegistry(canonical.cards, finalNotes);
  const updates = {};
  const setRegistry = (noteId, anchors) => {
    if (!cleanupUnlocked(noteId)) return;
    updates[`system.cards.${noteId}.anchors`] = anchors;
    // Foundry merges object fields on update. A replacement registry alone leaves removed
    // anchor keys behind; explicit deletion markers make the last-link cleanup persistent.
    for (const anchorId of Object.keys(layout.system.cards?.[noteId]?.anchors ?? {})) {
      if (validAnchorId(anchorId) && !Object.hasOwn(anchors, anchorId)) {
        updates[`system.cards.${noteId}.anchors.-=${anchorId}`] = null;
      }
    }
  };
  for (const { noteId, anchors } of promoted.changed) setRegistry(noteId, anchors);
  for (const { noteId, anchors } of merged.changed) setRegistry(noteId, anchors);
  for (const { noteId, anchors } of canonical.changed) {
    setRegistry(noteId, anchors);
  }
  for (const { noteId, anchors } of changed) {
    setRegistry(noteId, anchors);
  }
  for (const { id, source, target } of merged.pinLinks) {
    updates[`system.pinLinks.${id}.source`] = source;
    updates[`system.pinLinks.${id}.target`] = target;
  }
  if (Object.keys(updates).length) await layout.update(updates);
}
export function clampCoordinate(value) {
  return Math.max(-MAX_COORDINATE, Math.min(MAX_COORDINATE, value));
}
export function layoutPage(shared) {
  const ids = getContainerIds();
  return ids ? shared.pages.get(ids.layoutPage) : null;
}

/**
 * UI-SPEC write gate for incompatible stored data.
 *
 * One legacy/corrupt note or layout page makes the whole shared journal read-only, not just
 * the offending page. Reads and state requests stay available. A missing layout page is an
 * uninitialized fresh world, which `worldSchemaStatus` treats as compatible.
 */
export function sharedWorldWritable(shared) {
  return worldSchemaStatus({
    notes: allSharedNoteList(shared),
    layout: layoutPage(shared)
  }).current;
}

/** Rejects a shared structural mutation with the localized lock message. */
function rejectLocked(senderUserId) {
  notifyUser(senderUserId, t("JN.Socket.LockedByOther"));
}

/**
 * T4b whole-note lock gate. Every affected note must be unleased before any write; group
 * operations reject as a whole. The requester's own lease blocks structural mutations too.
 */
export function unlockedOrReject(noteIds, senderUserId) {
  const result = assertUnlocked(noteIds);
  if (result.ok) return true;
  rejectLocked(senderUserId);
  return false;
}

/** Note ids named by a board pin reference (`p:<pinId>` or `n:<noteId>:<anchorId>`). */
export function pinRefNoteIds(ref, pins) {
  if (typeof ref !== "string") return [];
  if (ref.startsWith("p:")) {
    const pin = pins?.[ref.slice(2)];
    return pin?.noteId ? [pin.noteId] : [];
  }
  if (ref.startsWith("n:")) {
    const split = ref.indexOf(":", 2);
    return split > 0 ? [ref.slice(2, split)] : [];
  }
  return [];
}
/**
 * Freezes the activity/thread hook payload. Fired only after the relationship is durably
 * committed, exactly once per new link (route splits fire one per replacement link).
 */
export function fireThreadCreated({ noteId, linkId, targetId, authorId, kind, board, replacesLinkId }) {
  Hooks.callAll("journalinatorThreadCreated", {
    noteId: typeof noteId === "string" ? noteId : "",
    linkId,
    targetId: typeof targetId === "string" ? targetId : "",
    authorId,
    kind,
    board,
    ...(replacesLinkId ? { replacesLinkId } : {})
  });
}

export function requestIdOf(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_REQUEST_ID_LENGTH
    ? value : null;
}

export function sessionIdOf(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SESSION_ID_LENGTH
    ? value : null;
}

/** Stable, non-displayable Foundry page name. Set once at creation and never title-derived. */
export function notePageName(noteId) {
  return `jn-note-${String(noteId ?? "")}`;
}
/** Validates a v2 appearance skin; an invalid value rejects the whole write. */
export function cleanNoteSkin(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.keys(value).some(key => !SKIN_KEYS.has(key))) return null;
  if (!isPaper(value.paper) || !isFont(value.font)) return null;
  if (typeof value.torn !== "boolean") return null;
  if (!Number.isInteger(value.tiltSeed) || value.tiltSeed < 0) return null;
  let backgroundImage = null;
  if (value.backgroundImage !== null && value.backgroundImage !== undefined
      && value.backgroundImage !== "") {
    if (typeof value.backgroundImage !== "string") return null;
    backgroundImage = noteImagePath(value.backgroundImage);
    if (!backgroundImage) return null;
  }
  return {
    paper: value.paper,
    font: value.font,
    torn: value.torn,
    backgroundImage,
    tiltSeed: value.tiltSeed
  };
}

/**
 * Validates an optional geometry patch. Returns `undefined` when absent, `null` when
 * invalid, or a normalized object. Invalid geometry must reject before any body write.
 */
export function cleanGeometry(value) {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value) || Object.keys(value).some(key => !GEOMETRY_KEYS.has(key))) return null;
  const clean = {};
  if (value.sizing !== undefined) {
    if (!isObject(value.sizing)
        || Object.keys(value.sizing).some(key => !SIZING_KEYS.has(key))) return null;
    const mode = value.sizing.mode;
    if (mode !== "auto" && mode !== "manual") return null;
    const width = value.sizing.width ?? null;
    const minHeight = value.sizing.minHeight ?? null;
    if (width !== null && (!Number.isFinite(width)
        || width < SIZING_WIDTH_MIN || width > SIZING_WIDTH_MAX)) return null;
    if (minHeight !== null && (!Number.isFinite(minHeight)
        || minHeight < SIZING_MIN_HEIGHT_MIN || minHeight > SIZING_MIN_HEIGHT_MAX)) return null;
    if (mode === "manual" && (width === null || minHeight === null)) return null;
    if (mode === "auto" && (width !== null || minHeight !== null)) return null;
    clean.sizing = { mode, width, minHeight };
  }
  if (value.autoSizeOrigin !== undefined) {
    const origin = value.autoSizeOrigin;
    if (!isObject(origin) || Object.keys(origin).some(key => !ORIGIN_KEYS.has(key))) return null;
    if (!Number.isFinite(origin.x) || !Number.isFinite(origin.y)) return null;
    clean.autoSizeOrigin = { x: clampCoordinate(origin.x), y: clampCoordinate(origin.y) };
  }
  for (const field of ["x", "y"]) {
    if (value[field] === undefined) continue;
    if (!Number.isFinite(value[field])) return null;
    clean[field] = clampCoordinate(value[field]);
  }
  return clean;
}

/**
 * Incoming copy/paste/publish envelopes: known versions are validated centrally;
 * unknown future versions are preserved under the same plain-JSON/32 KiB bounds.
 */
export function cleanIncomingAppearance(value, allowedCategories = ["note", "stamp"]) {
  if (!isObject(value)) return null;
  if (value.version === 1) {
    const validated = validateEnvelopeForWrite(value, { allowedCategories });
    return validated.ok ? deepClone(validated.value) : null;
  }
  try {
    const encoded = JSON.stringify(value);
    if (new TextEncoder().encode(encoded).length > 32 * 1024) return null;
    return JSON.parse(encoded);
  } catch {
    return null;
  }
}
export function replyBase(requestId, senderUserId, noteId) {
  return { requestId, forUserId: senderUserId, noteId };
}
export function notePageIn(shared, noteId) {
  if (typeof noteId !== "string") return null;
  const page = shared.pages.get(noteId);
  return page?.type === `${MODULE_ID}.note` ? page : null;
}

/** The verified socket sender must be the lease's user; a payload `userId` proves nothing. */
export function senderOwnsLease(lease, senderUserId) {
  return !!lease && typeof lease === "object" && lease.userId === senderUserId;
}

/**
 * One authority check for every whole-note command. A lease is valid only for the note it was
 * granted for, so a lease on A can never mutate, release or broadcast for B. Callers must derive
 * the note id, release and broadcasts from the validated lease rather than from the payload.
 */
export function leaseOwnsTarget(lease, noteId, senderUserId) {
  return typeof noteId === "string"
    && isLeaseValid(lease)
    && senderOwnsLease(lease, senderUserId)
    && lease.noteId === noteId;
}
export function geometryPatchChanges(noteId, geometry) {
  const changes = {};
  if (geometry.sizing) changes[`system.cards.${noteId}.sizing`] = geometry.sizing;
  if (geometry.autoSizeOrigin) changes[`system.cards.${noteId}.autoSizeOrigin`] = geometry.autoSizeOrigin;
  for (const field of ["x", "y"]) {
    if (geometry[field] !== undefined) changes[`system.cards.${noteId}.${field}`] = geometry[field];
  }
  return changes;
}

export async function applyGeometryPatch(layout, noteId, geometry) {
  const changes = geometryPatchChanges(noteId, geometry);
  if (Object.keys(changes).length) await layout.update(changes);
}
/** Snapshot the graph documents a multi-write command may touch. */
function snapshotSharedGraph(layout, pages = []) {
  return {
    layoutDoc: layout,
    layout: layout ? deepClone(layout.system) : null,
    pages: [...new Set(pages)].filter(Boolean).map(page => ({
      page,
      // Keyed pages keep links in linkMap. The legacy array is a dormant snapshot and must not be
      // written back over it; callers that need link changes use link-write.mjs instead.
      keyedLinks: Number(page?.system?.linkStorageVersion) >= 1,
      links: deepClone(readLinks(page)),
      ...rawAttachmentState(page),
      ...rawDeletedState(page)
    }))
  };
}

async function restoreSharedGraph(snapshot) {
  let rollbackFailed = false;
  if (snapshot?.layoutDoc && snapshot.layout) {
    const before = snapshot.layout;
    const current = snapshot.layoutDoc.system;
    try {
      // objectRestoreChanges emits `-=` markers for path-safe keys added by the failed write, so
      // recursive merge cannot leave a new pin/label/anchor behind.
      const anchorDeletions = {};
      for (const [noteId, card] of Object.entries(before.cards ?? {})) {
        const anchors = current?.cards?.[noteId]?.anchors;
        if (!isSafeObjectKey(noteId) || !anchors) continue;
        for (const id of Object.keys(anchors)) {
          if (isSafeObjectKey(id) && !Object.hasOwn(card?.anchors ?? {}, id)) {
            anchorDeletions[`system.cards.${noteId}.anchors.-=${id}`] = null;
          }
        }
      }
      await snapshot.layoutDoc.update({
        ...objectRestoreChanges("system.cards", current?.cards, before.cards ?? {}),
        ...anchorDeletions,
        ...objectRestoreChanges("system.labels", current?.labels, before.labels ?? {}),
        ...objectRestoreChanges("system.pins", current?.pins, before.pins ?? {}),
        ...objectRestoreChanges("system.pinLinks", current?.pinLinks, before.pinLinks ?? {})
      });
    } catch (err) {
      rollbackFailed = true;
      console.error("Journalinator: layout rollback failed", err);
    }
  }
  for (const state of snapshot?.pages ?? []) {
    try {
      await state.page.update({
        ...(state.keyedLinks ? {} : { "system.links": deepClone(state.links) }),
        ...attachmentRestoreChanges(state, state.page.system.attachment),
        ...deletedRestoreChanges(state, state.page.system.deleted)
      });
    } catch (err) {
      rollbackFailed = true;
      console.error("Journalinator: page rollback failed", err);
    }
  }
  return !rollbackFailed;
}

/**
 * Apply one shared graph mutation with a complete pre-write snapshot. A failure restores every
 * touched document and reports whether rollback itself succeeded.
 */
export async function commitSharedGraph({
  label, layout = null, layoutChanges = null, pageWrites = [], pages = []
}) {
  const snapshot = snapshotSharedGraph(layout, pages);
  try {
    if (layout && layoutChanges && Object.keys(layoutChanges).length) {
      await layout.update(layoutChanges);
    }
    for (const [page, changes] of pageWrites) await page.update(changes);
    return { ok: true };
  } catch (err) {
    const rolledBack = await restoreSharedGraph(snapshot);
    console.error(
      `Journalinator: ${label} failed${rolledBack ? "" : " and rollback did not fully complete"}`,
      err
    );
    return { ok: false, rolledBack };
  }
}

export function reportGraphFailure(senderUserId, applied) {
  notifyUser(senderUserId, applied?.rolledBack
    ? t("JN.Notices.InvalidNotePayload")
    : t("JN.Notices.RollbackFailed"));
}
