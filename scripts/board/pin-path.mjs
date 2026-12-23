/**
 * Atomic pin-link path planning for the link tool.
 *
 * A path is an optional existing start pin ref, one or more newly created free board pins,
 * and an optional existing end pin ref. Every adjacent pair becomes one pin link. Planning is
 * pure: callers persist all returned pins and pin links in one layout update/save so a rejected
 * path creates nothing and one undo removes the whole thread and its pins.
 */
import { validAnchorId } from "../anchors.mjs";
import { normalizePinLink, validPinPosition } from "../board-pins.mjs";
import { readBoardPin } from "./pin-merge.mjs";
import { resolvePin } from "../board-pins.mjs";
import { placeNewMember } from "../visual-boards.mjs";

export const MAX_PATH_PINS = 24;
export const MAX_PATH_PIN_LINKS = 4000;
export const MAX_PATH_PINS_TOTAL = 2000;

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function refOwner(ref, pins) {
  if (typeof ref !== "string") return "";
  if (ref.startsWith("n:")) {
    const split = ref.indexOf(":", 2);
    return split > 2 ? ref.slice(2, split) : "";
  }
  if (ref.startsWith("p:")) return pins?.[ref.slice(2)]?.noteId ?? "";
  return "";
}

/** Allocate fresh ids for a path without touching the live layout. */
export function allocatePathIds(system, { pins: pinCount, links: linkCount },
  randomId = () => foundry.utils.randomID()) {
  const pins = system?.pins && typeof system.pins === "object" ? system.pins : {};
  const pinLinks = system?.pinLinks && typeof system.pinLinks === "object" ? system.pinLinks : {};
  const pinIds = [];
  const linkIds = [];
  const usedPins = new Set(Object.keys(pins));
  const usedLinks = new Set(Object.keys(pinLinks));
  const fresh = (used, out) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const id = randomId();
      if (validAnchorId(id) && !used.has(id)) {
        used.add(id);
        out.push(id);
        return true;
      }
    }
    return false;
  };
  for (let index = 0; index < pinCount; index += 1) {
    if (!fresh(usedPins, pinIds)) return null;
  }
  for (let index = 0; index < linkCount; index += 1) {
    if (!fresh(usedLinks, linkIds)) return null;
  }
  return { pinIds, linkIds };
}

/**
 * Validate one path against a layout snapshot and build its new keyed records.
 * `system` is a layout-like object with `cards`, `pins`, `pinLinks` and `subBoards`.
 */
export function planPinPath({
  system, live, boxes, action, pinIds, linkIds, appearance = null, pinAppearance = null,
  authorId = ""
}) {
  const specs = Array.isArray(action?.pins) ? action.pins : null;
  if (!specs || specs.length > MAX_PATH_PINS) return { ok: false, reason: "invalidPinPath" };
  if (!Array.isArray(pinIds) || pinIds.length !== specs.length) {
    return { ok: false, reason: "invalidPinPathIds" };
  }
  const sourceRef = typeof action?.sourceRef === "string" ? action.sourceRef : "";
  const targetRef = typeof action?.targetRef === "string" ? action.targetRef : "";
  const pins = system?.pins && typeof system.pins === "object" ? system.pins : {};
  const pinLinks = system?.pinLinks && typeof system.pinLinks === "object" ? system.pinLinks : {};
  const linkCount = Math.max(0, (sourceRef ? 1 : 0) + specs.length + (targetRef ? 1 : 0) - 1);
  if (linkIds.length !== linkCount) return { ok: false, reason: "invalidPinPathIds" };
  if (Object.keys(pins).length + specs.length > MAX_PATH_PINS_TOTAL) {
    return { ok: false, reason: "pinLimit" };
  }
  if (Object.keys(pinLinks).length + linkCount > MAX_PATH_PIN_LINKS) {
    return { ok: false, reason: "pinLinkLimit" };
  }
  for (const [label, ref] of [["source", sourceRef], ["target", targetRef]]) {
    if (!ref) continue;
    if (!readBoardPin(ref, system, live) || !resolvePin(ref, system, boxes)) {
      return { ok: false, reason: `invalidPinEndpoint:${label}` };
    }
  }
  const newPins = {};
  const newLinkRecords = {};
  const boardIds = [];
  const newPinEntries = [];
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index];
    const pinId = pinIds[index];
    if (!validAnchorId(pinId) || Object.hasOwn(pins, pinId)) {
      return { ok: false, reason: "pinIdUnavailable" };
    }
    if (!validPinPosition("", spec?.x, spec?.y)) {
      return { ok: false, reason: "invalidCoordinates" };
    }
    const boardId = placeNewMember(system?.subBoards, spec, "pins", spec?.boardId ?? null);
    if (!boardId) return { ok: false, reason: "invalidDestination" };
    boardIds.push(boardId);
    const pin = {
      boardId,
      noteId: "",
      x: spec.x,
      y: spec.y,
      isDefault: false,
      createdBy: authorId,
      ...(pinAppearance ? { appearance: clone(pinAppearance) } : {})
    };
    newPins[pinId] = pin;
    newPinEntries.push({ pinId, pin });
  }
  const refs = [];
  if (sourceRef) refs.push(sourceRef);
  for (const entry of newPinEntries) refs.push(`p:${entry.pinId}`);
  if (targetRef) refs.push(targetRef);
  if (refs.length < 2 || new Set(refs).size !== refs.length) {
    return { ok: false, reason: "invalidPinPathEndpoints" };
  }
  const allPins = { ...pins, ...newPins };
  const existingPairs = new Set(Object.values(pinLinks).map(link => {
    const a = link?.source ?? "", b = link?.target ?? "";
    return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
  }));
  for (let index = 0; index < linkIds.length; index += 1) {
    const linkId = linkIds[index];
    if (!validAnchorId(linkId) || Object.hasOwn(pinLinks, linkId)) {
      return { ok: false, reason: "pinLinkIdUnavailable" };
    }
    const source = refs[index], target = refs[index + 1];
    if (!source || !target || source === target) return { ok: false, reason: "invalidPinPathEndpoints" };
    const pairKey = source < target ? `${source}\u0000${target}` : `${target}\u0000${source}`;
    if (existingPairs.has(pairKey)) return { ok: false, reason: "duplicatePinLink" };
    existingPairs.add(pairKey);
    newLinkRecords[linkId] = {
      ...normalizePinLink({ source, target, createdBy: authorId }, action?.style),
      ...(appearance ? { appearance: clone(appearance) } : {})
    };
  }
  const lockNotes = [...new Set(refs.map(ref => refOwner(ref, allPins)).filter(Boolean))];
  return {
    ok: true,
    pins: newPins,
    pinLinks: newLinkRecords,
    refs,
    pinIds: specs.map((_, index) => pinIds[index]),
    linkIds: [...linkIds],
    boardIds: [...new Set(boardIds)],
    lockNotes
  };
}
