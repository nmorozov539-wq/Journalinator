/**
 * Detached stamp adapter. The selected corner is invariant while size changes;
 * canonical bottom-right uses the current {width+10,height+16} outward slot.
 */
import { cloneJson, deepFreeze } from "../schema.mjs";
import { amberStampImage } from "./amber-art.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
const CORNERS = new Set(["top-left", "top-right", "bottom-left", "bottom-right"]);
const OFFSET_X = 10;
const OFFSET_Y = 16;

function hash(value) {
  let result = 0;
  for (const character of String(value ?? "")) result = (Math.imul(result, 31) + character.charCodeAt(0)) | 0;
  return Math.abs(result);
}

let stampSequence = 0;

function nextMaskId(size, src) {
  stampSequence += 1;
  return `jn-ap-stamp-ink-${size}-${hash(src)}-${stampSequence}`;
}

function inkColor(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.value === "string") return value.value;
  return "#b85347";
}

export function stampBox({ size = 108, slot = {}, corner = "bottom-right" } = {}) {
  const width = Number(slot.width) || 0;
  const height = Number(slot.height) || 0;
  const selected = CORNERS.has(corner) ? corner : "bottom-right";
  let origin;
  if (selected === "bottom-right") {
    origin = { x: width + OFFSET_X - size, y: height + OFFSET_Y - size };
  } else if (selected === "top-right") {
    origin = { x: width + OFFSET_X - size, y: -OFFSET_Y };
  } else if (selected === "bottom-left") {
    origin = { x: -OFFSET_X, y: height + OFFSET_Y - size };
  } else {
    origin = { x: -OFFSET_X, y: -OFFSET_Y };
  }
  return { x: origin.x, y: origin.y, width: size, height: size, corner: selected };
}

/**
 * @param {{appearance:Object|null,slot:{width:number,height:number,corner?:string},document:Document}} input
 */
export function renderStamp({ appearance, slot = {}, document }) {
  if (!appearance) return null;
  if (appearance.enabled === false) return null;
  if (!document?.createElementNS) throw new Error("Journalinator: renderStamp requires a document");
  const diagnostics = [];
  const asset = appearance.asset;
  if (!asset?.src || asset.status === "failed") return null;
  const size = Math.max(8, Math.min(512, Number(appearance.size) || 108));
  const corner = CORNERS.has(slot.corner) ? slot.corner : (appearance.corner ?? "bottom-right");
  const box = stampBox({ size, slot, corner });
  const group = document.createElementNS(SVG_NS, "g");
  group.setAttribute("class", "jn-ap-stamp");
  group.setAttribute("data-jn-appearance-stamp", appearance.definitionId ?? "");
  group.setAttribute("transform", `translate(${box.x} ${box.y})`);

  // The asset is an alpha ink mask. Its pixels are never painted directly.
  const maskId = nextMaskId(size, asset.src);
  const defs = document.createElementNS(SVG_NS, "defs");
  const mask = document.createElementNS(SVG_NS, "mask");
  mask.setAttribute("id", maskId);
  mask.setAttribute("mask-type", "alpha");
  mask.setAttribute("maskUnits", "userSpaceOnUse");
  mask.setAttribute("x", "0");
  mask.setAttribute("y", "0");
  mask.setAttribute("width", String(size));
  mask.setAttribute("height", String(size));
  const maskImage = document.createElementNS(SVG_NS, "image");
  maskImage.setAttribute("href", asset.src);
  maskImage.setAttribute("x", "0");
  maskImage.setAttribute("y", "0");
  maskImage.setAttribute("width", String(size));
  maskImage.setAttribute("height", String(size));
  maskImage.setAttribute("preserveAspectRatio", "none");
  mask.append(maskImage);
  defs.append(mask);
  group.append(defs);

  const tilt = appearance.legacyLabelId
    ? (hash(appearance.legacyLabelId) % 17) - 8
    : 0;
  const impression = document.createElementNS(SVG_NS, "g");
  impression.setAttribute("class", "jn-ap-stamp-impression");
  impression.setAttribute("data-jn-stamp-impression", "");
  impression.setAttribute("transform", `rotate(${tilt} ${size / 2} ${size / 2})`);

  const ink = document.createElementNS(SVG_NS, "rect");
  ink.setAttribute("x", "0");
  ink.setAttribute("y", "0");
  ink.setAttribute("width", String(size));
  ink.setAttribute("height", String(size));
  ink.setAttribute("fill", inkColor(appearance.ink));
  ink.setAttribute("mask", `url(#${maskId})`);
  if (appearance.legacyLabelId) ink.setAttribute("style", "mix-blend-mode:multiply");
  ink.setAttribute("class", "jn-ap-stamp-ink");
  impression.append(amberStampImage(document, appearance, size) ?? ink);
  group.append(impression);

  const fragment = document.createDocumentFragment();
  fragment.append(group);
  return { fragment, box: deepFreeze(cloneJson(box)), diagnostics };
}

export default renderStamp;
