import { getContainerIds } from "../store/containers.mjs";
import {
  deskBindingDeclared, resolveDeskBinding, resolveLayoutPage
} from "../store/desk-binding.mjs";
import {
  MAIN_ANCHOR_ID, defaultMainAnchor, validAnchorId
} from "../anchors.mjs";
import { isLinkColor, normalizeLinkColor } from "../link-colors.mjs";
import { noteImagePath } from "../image-url.mjs";
import { isSafeObjectKey } from "../board/keys.mjs";
import { cardBox as sharedCardBox } from "../board/geometry.mjs";
import { applyFoundryChanges } from "../board/link-store.mjs";
import { isFont, isPaper } from "../skins/registry.mjs";
import { layoutSchemaProblem, noteSchemaProblem } from "../store/schema-guard.mjs";
import { assertUnlocked, isLeaseValid } from "../edit-session.mjs";
import { t } from "../i18n.mjs";
import { MAX_ROUTE_ANCHORS } from "../route-notes.mjs";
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
// Main pins are permanent; only radius and style are editable.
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
 * Main pin state is permanent and has no attachment write command.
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
 * T4b cleanup deferral. A whole-note lease must block every write that touches the note, including
 * incidental anchor cleanup triggered by an unrelated edit. Cleanup is idempotent and safe to
 * defer, so a locked note is skipped here and a later normalize/cleanup pass picks it up once the
 * lease ends.
 */
let directPeerLockProbe = null;

/** Registered by the direct editor so shared write gates also honor peer-visible edit leases. */
export function bindDirectPeerLockProbe(probe) {
  directPeerLockProbe = typeof probe === "function" ? probe : null;
}

/** True when any note has an authority or direct peer edit lease. */
export function editLocked(noteIds) {
  const list = (Array.isArray(noteIds) ? noteIds : [noteIds])
    .filter(id => typeof id === "string" && id);
  if (!list.length) return false;
  if (!assertUnlocked(list).ok) return true;
  return !!directPeerLockProbe?.(list);
}

export function clampCoordinate(value) {
  return Math.max(-MAX_COORDINATE, Math.min(MAX_COORDINATE, value));
}
export function layoutPage(shared) {
  const ids = getContainerIds();
  return resolveLayoutPage(shared, { ids });
}

/**
 * UI-SPEC write gate for incompatible stored data.
 *
 * One legacy/corrupt note or layout page makes the whole shared journal read-only, not just
 * the offending page. Reads and state requests stay available. A missing layout page is an
 * uninitialized fresh world, which `worldSchemaStatus` treats as compatible.
 */
export function sharedWorldWritable(shared) {
  const ids = getContainerIds();
  let layout = null;
  if (deskBindingDeclared(ids)) {
    const binding = resolveDeskBinding({
      ids,
      game: globalThis.game,
      user: globalThis.game?.user
    });
    if (!binding.ok) return false;
    layout = binding.layout;
  } else {
    layout = resolveLayoutPage(shared, { ids });
  }
  // Validate the single layout first so an incompatible board never walks every note page.
  if (layoutSchemaProblem(layout) !== null) return false;
  const pages = shared?.pages?.values?.();
  if (!pages) return true;
  for (const page of pages) {
    if (page?.type !== `${MODULE_ID}.note`) continue;
    if (noteSchemaProblem(page)) return false;
  }
  return true;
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
  if (!editLocked(noteIds)) return true;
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

/** Apply a document update and treat a resolved falsey result as an unapplied write. */
export async function updateOrThrow(document, changes, label = "shared write") {
  if (!document || typeof document.update !== "function") {
    throw new Error(`Journalinator: ${label} target cannot be updated`);
  }
  const result = await document.update(changes);
  if (result === null || result === false) {
    throw new Error(`Journalinator: ${label} was not applied`);
  }
  return result;
}

function sameRollbackValue(aPresent, a, bPresent, b) {
  if (aPresent !== bPresent) return false;
  if (!aPresent) return true;
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((value, index) =>
      sameRollbackValue(true, value, true, b[index]));
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return aKeys.length === bKeys.length
    && aKeys.every(key => Object.hasOwn(b, key)
      && sameRollbackValue(true, a[key], true, b[key]));
}

/** Recursively collect only the value paths a successful write actually changed. */
function collectRollbackLeaves(beforePresent, before, afterPresent, after, segments, leaves) {
  if (beforePresent && afterPresent && isObject(before) && isObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      collectRollbackLeaves(
        Object.hasOwn(before, key), before[key],
        Object.hasOwn(after, key), after[key],
        [...segments, key], leaves
      );
    }
    return;
  }
  if (sameRollbackValue(beforePresent, before, afterPresent, after)) return;
  leaves.push({
    segments,
    path: segments.join("."),
    beforePresent,
    beforeValue: beforePresent ? deepClone(before) : undefined,
    afterPresent,
    afterValue: afterPresent ? deepClone(after) : undefined
  });
}

function plainSystemValue(value) {
  if (Array.isArray(value)) return value.map(plainSystemValue);
  if (!value || typeof value !== "object") return value;
  if (typeof value.toObject === "function") {
    try {
      const plain = value.toObject();
      if (plain && plain !== value && typeof plain === "object" && !Array.isArray(plain)) {
        return plainSystemValue(plain);
      }
    } catch {
      // Fall through to own enumerable properties.
    }
  }
  const plain = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) plain[key] = plainSystemValue(entry);
  }
  return plain;
}

/** Detached plain snapshot even when a document exposes a class TypeDataModel system. */
function plainSharedSystem(document) {
  const system = document?.system;
  if (!system || typeof system !== "object" || Array.isArray(system)) return {};
  return plainSystemValue(system);
}

function rollbackTargetSegments(path) {
  if (typeof path !== "string") return null;
  const parts = path.split(".");
  if (parts.length < 2 || parts[0] !== "system") return null;
  for (let index = 1; index < parts.length - 1; index += 1) {
    if (parts[index].startsWith("-=") || !isSafeObjectKey(parts[index])) return null;
  }
  const last = parts[parts.length - 1];
  if (last.startsWith("-=")) {
    const key = last.slice(2);
    return isSafeObjectKey(key) ? [...parts.slice(0, -1), key] : null;
  }
  return isSafeObjectKey(last) ? parts : null;
}

function insertRollbackTarget(projection, system, segments) {
  let source = system;
  let projected = projection;
  for (let index = 1; index < segments.length; index += 1) {
    const key = segments[index];
    const last = index === segments.length - 1;
    if (!isObject(source)) return;
    if (last) {
      if (!Object.hasOwn(source, key)) return;
      projected[key] = plainSystemValue(source[key]);
      return;
    }
    if (!Object.hasOwn(source, key)) return;
    const actual = source[key];
    if (!isObject(actual)) {
      // An array/scalar ancestor is replaced by a nested child write; keep its real prior value.
      if (!Object.hasOwn(projected, key)) projected[key] = plainSystemValue(actual);
      return;
    }
    if (!isObject(projected[key])) projected[key] = {};
    source = actual;
    projected = projected[key];
  }
}

function projectRollbackBefore(system, changes) {
  const projection = {};
  for (const path of Object.keys(changes ?? {})) {
    const segments = rollbackTargetSegments(path);
    if (!segments) continue;
    insertRollbackTarget(projection, system, segments);
  }
  return projection;
}

function readRollbackValue(root, segments) {
  if (!segments.length || segments[0] !== "system") return { present: false };
  let value = root;
  for (let index = 1; index < segments.length; index += 1) {
    const key = segments[index];
    if (!value || typeof value !== "object" || Array.isArray(value)
        || !Object.hasOwn(value, key)) return { present: false };
    value = value[key];
  }
  return { present: true, value };
}

function rollbackAncestorsPresent(root, segments) {
  if (!segments.length || segments[0] !== "system" || !isObject(root)) return false;
  let value = root;
  for (let index = 1; index < segments.length - 1; index += 1) {
    const key = segments[index];
    if (!isObject(value) || !Object.hasOwn(value, key)) return false;
    value = value[key];
  }
  return isObject(value);
}

function rollbackDeletePath(segments) {
  if (segments.length < 2 || !segments.every(isSafeObjectKey)) return null;
  const last = segments[segments.length - 1];
  return [...segments.slice(0, -1), `-=${last}`].join(".");
}

async function applyTrackedSharedWrite(records, document, changes, label) {
  const before = plainSharedSystem(document);
  const projection = projectRollbackBefore(before, changes);
  const after = applyFoundryChanges({ system: projection }, changes);
  const leaves = [];
  collectRollbackLeaves(true, projection, true, after, ["system"], leaves);
  // Plan leaves before awaiting the write; record only if that write actually succeeded.
  await updateOrThrow(document, changes, label);
  if (leaves.length) records.push({ document, leaves });
}

/**
 * Undo only the paths of successfully applied writes. Each leaf is checked against the value our
 * write left first; a path changed by someone else is a conflict and is left alone, and any
 * conflict or failed compensation write reports the rollback as incomplete.
 */
async function compensateSharedGraph(records) {
  let complete = true;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    const current = plainSharedSystem(record.document);
    const changes = {};
    let pending = false;
    for (const leaf of record.leaves) {
      if (!rollbackAncestorsPresent(current, leaf.segments)) {
        // Never recreate a vanished ancestor as a partial card/map during compensation.
        complete = false;
        continue;
      }
      const now = readRollbackValue(current, leaf.segments);
      if (sameRollbackValue(now.present, now.value, leaf.afterPresent, leaf.afterValue)) {
        if (leaf.beforePresent) {
          if (!leaf.segments.every(isSafeObjectKey)) {
            complete = false;
            continue;
          }
          changes[leaf.path] = deepClone(leaf.beforeValue);
          pending = true;
          continue;
        }
        const deletePath = rollbackDeletePath(leaf.segments);
        if (!deletePath) {
          complete = false;
          continue;
        }
        changes[deletePath] = null;
        pending = true;
        continue;
      }
      // Someone else already restored this path to its pre-write value: nothing to do.
      if (!sameRollbackValue(now.present, now.value, leaf.beforePresent, leaf.beforeValue)) {
        complete = false;
      }
    }
    if (!pending) continue;
    try {
      await updateOrThrow(record.document, changes, "rollback");
    } catch (err) {
      complete = false;
      console.error("Journalinator: rollback write failed", err);
    }
  }
  return complete;
}

/**
 * Apply one shared graph mutation and, on failure, compensate only successfully applied writes
 * on the paths they actually changed. Unrelated or competing changes are never restored.
 */
export async function commitSharedGraph({
  label, layout = null, layoutChanges = null, pageWrites = []
}) {
  const writes = [];
  if (layout && layoutChanges && Object.keys(layoutChanges).length) {
    writes.push([layout, layoutChanges]);
  }
  for (const [page, changes] of pageWrites) writes.push([page, changes]);
  const appliedWrites = [];
  try {
    for (let index = 0; index < writes.length; index += 1) {
      const [document, changes] = writes[index];
      // The final write has no later operation to fail, so it needs no compensation record.
      if (index === writes.length - 1) await updateOrThrow(document, changes, label);
      else await applyTrackedSharedWrite(appliedWrites, document, changes, label);
    }
    return { ok: true };
  } catch (err) {
    const rolledBack = await compensateSharedGraph(appliedWrites);
    console.error(
      `Journalinator: ${label} failed${rolledBack ? "" : " and rollback did not fully complete"}`,
      err
    );
    return { ok: false, rolledBack };
  }
}
