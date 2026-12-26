/**
 * Persisted private-workspace schema, normalization and inspection.
 *
 * One owner for the format-3 workspace shape: the v2 note/card/link/label/pin
 * normalizers, the v2 guard matrix, the non-destructive page inspector and the
 * typed incompatibility error. Everything here is pure: it reads plain JSON and
 * never mutates a journal document, the socket or the DOM. Persistence and CAS
 * stay in `../private-store.mjs`.
 */

import {
  CARD_SIDES, DEFAULT_CARD_PORTS, MAX_THREAD_PINS, validCardPorts, validLinkPoint, validThreadPin
} from "../../card-ports.mjs";
import { normalizeLinkColor } from "../../link-colors.mjs";
import { validAnchorId } from "../../anchors.mjs";
import {cardLayer} from '../../card-layers.mjs';
import { pinAddress } from "../../board/pin-merge.mjs";
import { isSafeTargetId } from "../../board/keys.mjs";
import { normalizePinLink, resolvePin, validPinPosition } from "../../board-pins.mjs";
import { DEFAULT_STAMP_CORNER, STAMP_COLORS, isStampCorner, stampUrl } from "../../stamps.mjs";
import {
  resolveAttachment, resolveLinkCosmetics, sanitizeCardAnchorsWithMain
} from "../../presentation.mjs";
import { t } from "../../i18n.mjs";
import { getLayout, isLayout } from "../../layouts/registry.mjs";
import { placementSize as sharedPlacementSize } from "../../board/geometry.mjs";
import { isFont, isPaper, resolveSkin } from "../../skins/registry.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { normalizeCreationTypeId } from "../../creation-provenance.mjs";
import { privateHistoryList } from "../../private/private-history.mjs";
import { boardIdValid, normalizeBoards } from "../../visual-boards.mjs";
import { readEnvelope, validateEnvelopeForWrite } from "../../appearance/schema.mjs";

const MODULE_ID = "fvtt-journalinator";
const FLAG = "private";

export const WORKSPACE_FORMAT = 3;
export const NOTE_SCHEMA_VERSION = 2;

export const MAX_TITLE_LENGTH = 200;
const MAX_ROUTE_ANCHORS = 24;
const MAX_ANCHOR_ID_LENGTH = 64;

const SIZING_WIDTH_MIN = 160;
const SIZING_WIDTH_MAX = 800;
const SIZING_MIN_HEIGHT_MIN = 80;
const SIZING_MIN_HEIGHT_MAX = 1600;

export const randomID = () => foundry.utils.randomID();

export function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function clone(value) {
  const deepClone = globalThis.foundry?.utils?.deepClone;
  if (typeof deepClone === "function") return deepClone(value);
  return structuredClone(value);
}

const NOTE_APPEARANCE_CATEGORIES = Object.freeze(["note", "stamp"]);

/** Boards are a flat layout extension. Independent members carry optional boardId fields. */
const LAYOUT_EXTENSION_KEYS = Object.freeze(["subBoards"]);

/**
 * Copies an optional appearance envelope verbatim. Absence stays absent, explicit
 * null stays null, and unknown future versions are neither validated nor rewritten.
 * Definition/provider IDs inside the envelope are opaque data here: no registry
 * lookup, defaulting or replacement happens during persistence serialization.
 *
 * Own-property presence is preferred (private workspaces are plain JSON); the value
 * fallback covers Foundry DataModel getters without treating a null schema default
 * as a stored envelope.
 */
function hasAppearance(source) {
  if (!isObject(source)) return false;
  if (Object.hasOwn(source, "appearance")) return true;
  return source.appearance !== undefined && source.appearance !== null;
}

export function copyOptionalAppearance(source, target = {}) {
  if (hasAppearance(source)) {
    target.appearance = clone(source.appearance);
  }
  return target;
}

/**
 * Re-attaches appearance envelopes after the legacy anchor sanitizer rebuilds the
 * registry. The sanitizer owns the anchor set/geometry and intentionally ignores
 * unknown fields; appearance must follow the surviving anchor, including the
 * folded canonical `main` when its source id was non-canonical.
 */
function withAnchorAppearance(anchors, source) {
  if (!isObject(source)) return anchors;
  const sourceMain = Object.values(source).find(anchor => isObject(anchor) && anchor.kind === "main");
  for (const [id, anchor] of Object.entries(anchors)) {
    const original = anchor.kind === "main"
      ? sourceMain
      : (isObject(source[id]) ? source[id] : null);
    if (hasAppearance(original)) {
      anchor.appearance = clone(original.appearance);
    }
  }
  return anchors;
}

/**
 * Optional validated envelope for creation calls that already accept object data.
 * Unknown versions are preserved verbatim (copy semantics); a known version must
 * pass the shared appearance envelope validator before it is attached.
 */
export function validatedCreationAppearance(raw) {
  if (raw === undefined || raw === null) return undefined;
  const read = readEnvelope(raw);
  if (!read.ok) throw new Error(read.error?.message ?? "invalid appearance envelope");
  if (read.unknownVersion) return clone(raw);
  const result = validateEnvelopeForWrite(raw, {
    allowedCategories: NOTE_APPEARANCE_CATEGORIES
  });
  if (!result.ok) throw new Error(result.error?.message ?? "invalid appearance envelope");
  return result.value;
}

function hasOwn(value, key) {
  return !!value && typeof value === "object" && Object.hasOwn(value, key);
}

export function finite(value) {
  return Number.isFinite(value);
}

function clamp(value, min, max, fallback) {
  return finite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/** Typed non-destructive guard error: old private data is never normalized into empty v2 notes. */
export class PrivateIncompatibleFormat extends Error {
  constructor(reason = "legacy-format", details = {}) {
    super(t("JN.Private.IncompatibleFormat"));
    this.name = "JN.Private.IncompatibleFormat";
    this.code = reason;
    this.reason = reason;
    this.format = details.format ?? null;
    this.rev = details.rev ?? 0;
  }
}

export function isIncompatibleFormat(error) {
  return error?.name === "JN.Private.IncompatibleFormat";
}
export function emptyWorkspace() {
  return {
    format: WORKSPACE_FORMAT,
    notes: {},
    layout: { cards: {}, labels: {}, pins: {}, pinLinks: {}, viewport: null },
    trash: [],
    history: {},
    clipboardReceipts: {}
  };
}

function anchorId(value) {
  return validAnchorId(value) ? value : "";
}

function normalizeRouteAnchors(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const anchors = [];
  for (const anchor of list) {
    if (typeof anchor?.noteId !== "string" || !anchor.noteId) continue;
    if (!validAnchorId(anchor?.anchorId)) continue;
    const key = `${anchor.noteId}:${anchor.anchorId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    anchors.push({
      noteId: anchor.noteId.slice(0, MAX_ANCHOR_ID_LENGTH),
      anchorId: anchor.anchorId,
      ...(pinAddress(anchor.pinRef) ? { pinRef: anchor.pinRef } : {})
    });
    if (anchors.length >= MAX_ROUTE_ANCHORS) break;
  }
  return anchors;
}

function normalizeLink(link) {
  const direction = ["none", "one", "two"].includes(link?.direction) ? link.direction : "none";
  const lineStyle = link?.lineStyle === "dashed" ? "dashed" : "solid";
  const cosmetics = resolveLinkCosmetics(link);
  const clean = {
    id: typeof link?.id === "string" && link.id ? link.id : randomID(),
    targetId: typeof link?.targetId === "string" ? link.targetId : "",
    label: typeof link?.label === "string" ? link.label.slice(0, MAX_TITLE_LENGTH) : "",
    direction,
    color: normalizeLinkColor(link?.color),
    lineStyle,
    origin: link?.origin === "typed" ? "typed" : "drawn",
    edited: link?.edited === true,
    createdBy: typeof link?.createdBy === "string" ? link.createdBy : "",
    sourceAnchorId: anchorId(link?.sourceAnchorId),
    targetAnchorId: anchorId(link?.targetAnchorId),
    sourcePinRef: typeof link?.sourcePinRef === "string" ? link.sourcePinRef.slice(0, 200) : "",
    targetPinRef: typeof link?.targetPinRef === "string" ? link.targetPinRef.slice(0, 200) : "",
    routeAnchors: normalizeRouteAnchors(link?.routeAnchors),
    material: cosmetics.material,
    thickness: cosmetics.thickness,
    slack: cosmetics.slack,
    pattern: cosmetics.pattern,
    ends: cosmetics.ends,
    secondaryColor: cosmetics.secondaryColor
  };
  for (const key of ["sourceSide", "targetSide"]) {
    if (CARD_SIDES.includes(link?.[key])) clean[key] = link[key];
  }
  for (const key of ["sourcePoint", "targetPoint"]) {
    if (validLinkPoint(link?.[key])) clean[key] = { x: link[key].x, y: link[key].y };
  }
  if (Array.isArray(link?.pins)) {
    clean.pins = link.pins.slice(0, MAX_THREAD_PINS).filter(validThreadPin).map(({ x, y }) => ({ x, y }));
  }
  return copyOptionalAppearance(link, clean);
}

function normalizeAnchors(anchors, mainPinEnabled = true) {
  return withAnchorAppearance(
    sanitizeCardAnchorsWithMain(anchors, mainPinEnabled), anchors
  );
}

function normalizeSizing(sizing) {
  if (sizing?.mode === "manual") {
    const width = finite(sizing.width)
      ? clamp(sizing.width, SIZING_WIDTH_MIN, SIZING_WIDTH_MAX, null) : null;
    const minHeight = finite(sizing.minHeight)
      ? clamp(sizing.minHeight, SIZING_MIN_HEIGHT_MIN, SIZING_MIN_HEIGHT_MAX, null) : null;
    if (width !== null && minHeight !== null) {
      return { mode: "manual", width, minHeight };
    }
  }
  return { mode: "auto", width: null, minHeight: null };
}

function normalizeCard(card, mainPinEnabled = true) {
  if (!finite(card?.x) || !finite(card?.y)) return null;
  const origin = card?.autoSizeOrigin;
  return copyOptionalAppearance(card, {
    x: card.x,
    y: card.y,
    ...(boardIdValid(card.boardId) ? { boardId: card.boardId } : {}),
    sizing: normalizeSizing(card?.sizing),
    autoSizeOrigin: finite(origin?.x) && finite(origin?.y)
      ? { x: origin.x, y: origin.y } : null,
    rotation: finite(card.rotation) ? card.rotation : 0,
    ...(card.layer!==undefined?{layer:cardLayer(card)}:{}),
    ports: validCardPorts(card.ports) ? [...card.ports] : [...DEFAULT_CARD_PORTS],
    anchors: normalizeAnchors(card.anchors, mainPinEnabled)
  });
}

function normalizeLabel(label) {
  const stamp = typeof label?.stamp === "string" && stampUrl(label.stamp) ? label.stamp : "";
  const color = Object.values(STAMP_COLORS).includes(label?.color) ? label.color : "";
  return copyOptionalAppearance(label, {
    ...(boardIdValid(label?.boardId) ? { boardId: label.boardId } : {}),
    text: typeof label?.text === "string" ? label.text.slice(0, 500) : "",
    x: finite(label?.x) ? label.x : 0,
    y: finite(label?.y) ? label.y : 0,
    size: finite(label?.size) ? label.size : 14,
    color,
    stamp,
    noteId: typeof label?.noteId === "string" ? label.noteId : "",
    corner: isStampCorner(label?.corner) ? label.corner : DEFAULT_STAMP_CORNER
  });
}

function normalizeDeleted(deleted) {
  if (!isObject(deleted)) return null;
  return {
    at: finite(deleted.at) ? deleted.at : 0,
    by: typeof deleted.by === "string" ? deleted.by : "",
    undoId: typeof deleted.undoId === "string" ? deleted.undoId : null,
    ...(isObject(deleted.lastCard) ? { lastCard: clone(deleted.lastCard) } : {})
  };
}

function normalizeLastSave(lastSave) {
  if (!isObject(lastSave)) return null;
  return {
    requestId: typeof lastSave.requestId === "string" ? lastSave.requestId : "",
    clientSessionId: typeof lastSave.clientSessionId === "string" ? lastSave.clientSessionId : "",
    sequence: Number.isInteger(lastSave.sequence) && lastSave.sequence >= 0 ? lastSave.sequence : 0,
    revision: Number.isInteger(lastSave.revision) && lastSave.revision >= 0 ? lastSave.revision : 0,
    bodyHash: typeof lastSave.bodyHash === "string" ? lastSave.bodyHash : "",
    at: finite(lastSave.at) ? lastSave.at : 0,
    eventIds: Array.isArray(lastSave.eventIds)
      ? lastSave.eventIds.filter(id => typeof id === "string").slice(0, 32) : []
  };
}

/** A complete current-schema private note, with no legacy content fields. */
export function normalizeNoteV2(note, id = null) {
  const noteId = typeof note?.id === "string" && note.id
    ? note.id : (typeof id === "string" && id ? id : randomID());
  const creationTypeId = normalizeCreationTypeId(note?.creationTypeId);
  return copyOptionalAppearance(note, {
    id: noteId,
    body: typeof note?.body === "string" ? note.body : "",
    revision: Number.isInteger(note?.revision) && note.revision >= 0 ? note.revision : 0,
    layout: isLayout(note?.layout) ? note.layout : "plain",
    skin: resolveSkin(note?.skin),
    template: normalizeTemplateMeta(note?.template),
    ...(creationTypeId ? { creationTypeId } : {}),
    attachment: resolveAttachment({ attachment: note?.attachment }),
    links: (Array.isArray(note?.links) ? note.links : []).map(normalizeLink),
    authorId: typeof note?.authorId === "string" ? note.authorId : "",
    createdAt: finite(note?.createdAt) ? note.createdAt : Date.now(),
    updatedAt: finite(note?.updatedAt) ? note.updatedAt : Date.now(),
    schemaVersion: NOTE_SCHEMA_VERSION,
    deleted: normalizeDeleted(note?.deleted),
    lastSave: normalizeLastSave(note?.lastSave)
  });
}

function isV2Note(note) {
  if (!isObject(note)) return false;
  if (note.schemaVersion !== NOTE_SCHEMA_VERSION) return false;
  if (typeof note.body !== "string") return false;
  if (!Number.isInteger(note.revision) || note.revision < 0) return false;
  if (!isLayout(note.layout)) return false;
  if (!isObject(note.skin) || !isPaper(note.skin.paper) || !isFont(note.skin.font)) return false;
  if (typeof note.skin.torn !== "boolean") return false;
  if (note.skin.backgroundImage !== null && note.skin.backgroundImage !== undefined
      && typeof note.skin.backgroundImage !== "string") return false;
  if (!Number.isInteger(note.skin.tiltSeed) || note.skin.tiltSeed < 0) return false;
  if (!isObject(note.attachment)) return false;
  if (!Array.isArray(note.links)) return false;
  if (typeof note.authorId !== "string") return false;
  if (!finite(note.createdAt) || !finite(note.updatedAt)) return false;
  if (note.deleted !== undefined && note.deleted !== null && !isObject(note.deleted)) return false;
  if (note.lastSave !== undefined && note.lastSave !== null && !isObject(note.lastSave)) return false;
  return true;
}

function isSnapshot(entry) {
  return isObject(entry)
    && typeof entry.id === "string" && entry.id.length > 0
    && typeof entry.body === "string"
    && finite(entry.at)
    && typeof entry.authorId === "string"
    && Number.isInteger(entry.revision) && entry.revision >= 0;
}

function isCurrentWorkspace(value) {
  if (!isObject(value) || value.format !== WORKSPACE_FORMAT) return false;
  if (!isObject(value.notes) || !isObject(value.layout)) return false;
  if (!isObject(value.layout.cards) || !isObject(value.layout.labels)
      || !isObject(value.layout.pins) || !isObject(value.layout.pinLinks)) return false;
  if (value.layout.viewport !== null && value.layout.viewport !== undefined
      && !isObject(value.layout.viewport)) return false;
  for (const key of LAYOUT_EXTENSION_KEYS) {
    if (value.layout[key] !== null && value.layout[key] !== undefined
        && !isObject(value.layout[key])) return false;
  }
  if (!Array.isArray(value.trash)) return false;
  if (!isObject(value.history)) return false;
  if (value.clipboardReceipts !== undefined && !isObject(value.clipboardReceipts)) return false;

  for (const [id, note] of Object.entries(value.notes)) {
    if (!id || !isV2Note(note)) return false;
    if (note.id !== undefined && note.id !== id) return false;
  }
  for (const list of Object.values(value.history)) {
    if (!Array.isArray(list)) return false;
    if (list.some(entry => !isSnapshot(entry))) return false;
  }
  for (const entry of value.trash) {
    if (!isObject(entry) || !isV2Note(entry.note)) return false;
    if (entry.card !== null && entry.card !== undefined && !isObject(entry.card)) return false;
    if (!finite(entry.deletedAt)) return false;
    if (entry.undoId !== null && entry.undoId !== undefined && typeof entry.undoId !== "string") {
      return false;
    }
  }
  return true;
}

/** Rendered size hint for placement from v2 `sizing`, never old width/height. */
export function cardPlacementSize(card, note) {
  const layout = getLayout(note?.layout ?? "plain");
  // Automatic cards have no stored rendered box. Reserve the layout's widest step so
  // placement can only err by leaving breathing room, never by overlapping measured text.
  return sharedPlacementSize(card, {
    width: layout.widths[layout.widths.length - 1], height: layout.minHeight
  });
}

function normalizeViewport(viewport) {
  if (!isObject(viewport)) return null;
  return {
    x: finite(viewport.x) ? viewport.x : 0,
    y: finite(viewport.y) ? viewport.y : 0,
    zoom: finite(viewport.zoom) && viewport.zoom > 0 ? viewport.zoom : 1
  };
}

/** Normalizes already-validated format 3 data. Never invents notes. */
function normalizeCurrentWorkspace(input) {
  const source = input && typeof input === "object" ? input : {};
  const notes = {};
  for (const [id, note] of Object.entries(source.notes ?? {})) {
    const clean = normalizeNoteV2(note, id);
    notes[clean.id] = clean;
  }

  const cards = {};
  for (const [id, card] of Object.entries(source.layout?.cards ?? {})) {
    const note = notes[id];
    const clean = normalizeCard(card, note ? resolveAttachment(note).mainPinEnabled : false);
    if (clean) cards[id] = clean;
  }

  // Trashed cards/notes still own their attached pins and pin-links until the trash is
  // permanently emptied. Normalization must not drop that recoverable graph on delete.
  const trashSource = Array.isArray(source.trash) ? source.trash : [];
  const trash = trashSource.map(entry => {
    const note = normalizeNoteV2(entry?.note);
    return {
      note,
      card: normalizeCard(entry?.card, resolveAttachment(note).mainPinEnabled),
      deletedAt: finite(entry?.deletedAt) ? entry.deletedAt : Date.now(),
      undoId: typeof entry?.undoId === "string" ? entry.undoId : null
    };
  });
  const trashNotes = {};
  const trashCards = {};
  for (const entry of trash) {
    if (typeof entry.note.id !== "string" || !isSafeTargetId(entry.note.id)) continue;
    trashNotes[entry.note.id] = entry.note;
    if (entry.card) trashCards[entry.note.id] = entry.card;
  }
  const ownedCards = { ...cards, ...trashCards };
  const ownedNotes = { ...notes, ...trashNotes };

  const labels = {};
  for (const [id, label] of Object.entries(source.layout?.labels ?? {})) {
    labels[id] = normalizeLabel(label);
  }

  const pins = {};
  for (const [id, pin] of Object.entries(source.layout?.pins ?? {})) {
    if (!validAnchorId(id) || typeof pin?.noteId !== "string"
        || !validPinPosition(pin.noteId, pin.x, pin.y)
        || (pin.noteId && !ownedCards[pin.noteId])) continue;
    pins[id] = copyOptionalAppearance(pin, {
      noteId: pin.noteId, x: pin.x, y: pin.y, isDefault: false,
      ...(boardIdValid(pin.boardId) ? { boardId: pin.boardId } : {}),
      ...(isSafeTargetId(pin.createdBy) ? { createdBy: pin.createdBy } : {})
    });
  }

  const pinLinks = {};
  const pinLayout = { cards: ownedCards, pins };
  const boxes = new Map(Object.entries(ownedCards).map(([id, card]) => {
    const size = cardPlacementSize(card, ownedNotes[id]);
    return [id, { ...card, w: size.width, h: size.height }];
  }));
  for (const [id, link] of Object.entries(source.layout?.pinLinks ?? {})) {
    if (!validAnchorId(id) || typeof link?.source !== "string"
        || typeof link?.target !== "string" || link.source === link.target) continue;
    if (resolvePin(link.source, pinLayout, boxes) && resolvePin(link.target, pinLayout, boxes)) {
      pinLinks[id] = copyOptionalAppearance(link, normalizePinLink(link));
    }
  }

  const history = {};
  for (const [noteId, list] of Object.entries(source.history ?? {})) {
    const normalized = privateHistoryList({ history: { [noteId]: list } }, noteId);
    if (normalized.length) history[noteId] = normalized;
  }
  const layout = copyOptionalAppearance(source.layout, {
    cards,
    labels,
    pins,
    pinLinks,
    viewport: normalizeViewport(source.layout?.viewport)
  });
  for (const key of LAYOUT_EXTENSION_KEYS) {
    if (isObject(source.layout?.[key])) layout[key] = normalizeBoards(source.layout[key]);
  }

  return {
    format: WORKSPACE_FORMAT,
    notes,
    layout,
    trash,
    history,
    clipboardReceipts: Object.fromEntries(Object.entries(source.clipboardReceipts ?? {})
      .filter(([id, receipt]) => /^[A-Za-z0-9_-]{8,100}$/.test(id)
        && isObject(receipt) && typeof receipt.intentHash === "string"
        && Array.isArray(receipt.noteIds) && Array.isArray(receipt.freePinIds))
      .slice(-200).map(([id, receipt]) => [id, {
        intentHash: receipt.intentHash,
        kind: receipt.kind === "cleanup" ? "cleanup" : "import",
        destinationId: String(receipt.destinationId ?? ""),
        sourceHash: String(receipt.sourceHash ?? ""),
        userId: String(receipt.userId ?? ""),
        noteIds: receipt.noteIds.filter(value => typeof value === "string"),
        freePinIds: receipt.freePinIds.filter(value => typeof value === "string"),
        hashes: isObject(receipt.hashes) ? clone(receipt.hashes) : null,
        at: finite(receipt.at) ? receipt.at : 0
      }]))
  };
}

/** Normalizes current format 3 data, or throws the typed incompatibility error. */
export function normalizeWorkspace(input) {
  if (!isObject(input) || input.format !== WORKSPACE_FORMAT) {
    throw new PrivateIncompatibleFormat("legacy-format", { format: input?.format ?? null });
  }
  if (!isCurrentWorkspace(input)) {
    throw new PrivateIncompatibleFormat("invalid-workspace", { format: input.format });
  }
  return normalizeCurrentWorkspace(input);
}

/**
 * Non-destructive format inspection for a private page.
 *
 * Returns `{ ok: true, workspace, rev }` only for current format 3 data with v2 notes.
 * Anything older or corrupt returns a bounded reason with `workspace: null`. It never
 * writes, migrates or fabricates notes. The private workspace is read from
 * `flags.private.workspace`; `page.system.workspace` is a legacy inspection fallback
 * only and is never written.
 */
export function inspectWorkspace(page) {
  const privateFlag = page?.flags?.[MODULE_ID]?.[FLAG] ?? {};
  const rev = finite(privateFlag.rev) ? privateFlag.rev : 0;
  const raw = privateFlag.workspace ?? page?.system?.workspace;
  if (raw === undefined || raw === null) {
    return { ok: false, reason: "invalid-workspace", format: null, rev, workspace: null };
  }
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, reason: "invalid-workspace", format: null, rev, workspace: null };
    }
  }
  const format = Number.isInteger(value?.format) ? value.format : null;
  if (format !== WORKSPACE_FORMAT) {
    return { ok: false, reason: "legacy-format", format, rev, workspace: null };
  }
  if (!isCurrentWorkspace(value)) {
    return { ok: false, reason: "invalid-workspace", format, rev, workspace: null };
  }
  try {
    return { ok: true, workspace: normalizeCurrentWorkspace(value), rev };
  } catch {
    return { ok: false, reason: "invalid-workspace", format, rev, workspace: null };
  }
}

/** Validates and normalizes a workspace before a CAS write, or throws the typed error. */
export function requireCurrentWorkspace(workspace, details = {}) {
  if (!isObject(workspace) || workspace.format !== WORKSPACE_FORMAT) {
    throw new PrivateIncompatibleFormat("legacy-format", {
      format: workspace?.format ?? null,
      rev: details.rev ?? 0
    });
  }
  if (!isCurrentWorkspace(workspace)) {
    throw new PrivateIncompatibleFormat("invalid-workspace", {
      format: workspace.format,
      rev: details.rev ?? 0
    });
  }
  return normalizeCurrentWorkspace(workspace);
}

/** `inspectWorkspace()` bound as a throw-or-status helper for persistence adapters. */
export function inspectWorkspaceOrThrow(page) {
  const status = inspectWorkspace(page);
  if (!status.ok) {
    throw new PrivateIncompatibleFormat(status.reason, {
      format: status.format,
      rev: status.rev
    });
  }
  return status;
}
