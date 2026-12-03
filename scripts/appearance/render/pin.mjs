/**
 * Detached pin adapter. Art may change size, but the logical attachment point
 * and its 20-screen-pixel hit target never move.
 */
import { cloneJson, deepFreeze } from "../schema.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
const NEUTRAL = "#8d8d97";
const RIM = "#322820";

function escapeAttr(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function hashString(value) {
  let hash = 0;
  for (const character of String(value ?? "")) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) | 0;
  return Math.abs(hash).toString(36);
}

let maskSequence = 0;

/** Collision-safe per render: artwork, size, colour and instance all contribute. */
function nextMaskId(prefix, parts) {
  maskSequence += 1;
  return `${prefix}-${hashString(parts.join("|"))}-${maskSequence}`;
}

function svg(document, tag, attributes = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

/** Alpha mask definitions. Only the source alpha contributes, never its paint. */
function alphaMaskDefs(document, id, asset, size) {
  const defs = svg(document, "defs");
  const mask = svg(document, "mask", {
    id, "mask-type": "alpha", maskUnits: "userSpaceOnUse",
    x: 0, y: 0, width: size.width, height: size.height
  });
  mask.append(svg(document, "image", {
    href: asset.src, x: 0, y: 0, width: size.width, height: size.height,
    preserveAspectRatio: "none"
  }));
  defs.append(mask);
  return defs;
}

function builtinPin(document, style, size, playerColor) {
  const group = svg(document, "g", { class: `jn-ap-pin-art jn-ap-pin-${escapeAttr(style)}` });
  group.append(svg(document, "ellipse", {
    cx: size.width / 2, cy: size.height / 2 + 1,
    rx: size.width / 2, ry: size.height / 2,
    fill: "#000000", opacity: 0.55
  }));
  group.append(svg(document, "circle", {
    cx: size.width / 2, cy: size.height / 2, r: Math.min(size.width, size.height) / 2 - 1,
    fill: playerColor, stroke: RIM, "stroke-width": 2
  }));
  group.append(svg(document, "circle", {
    cx: size.width / 2 - 2, cy: size.height / 2 - 2,
    r: Math.max(1, Math.min(size.width, size.height) / 6),
    fill: "#ffffff", opacity: 0.35
  }));
  return group;
}

function imagePin(document, artwork, size, playerColor) {
  const group = svg(document, "g", { class: "jn-ap-pin-art" });
  if (artwork.type === "silhouette") {
    const id = nextMaskId("jn-ap-pin-mask", [
      artwork.asset.src, size.width, size.height, playerColor
    ]);
    group.append(alphaMaskDefs(document, id, artwork.asset, size));
    group.append(svg(document, "rect", {
      x: 0, y: 0, width: size.width, height: size.height,
      fill: playerColor, mask: `url(#${id})`
    }));
  } else if (artwork.type === "layered") {
    for (const layer of artwork.layers ?? []) {
      group.append(svg(document, "image", {
        href: layer.src, x: 0, y: 0, width: size.width, height: size.height,
        preserveAspectRatio: "none"
      }));
    }
    if (artwork.playerMask) {
      const id = nextMaskId("jn-ap-pin-mask", [
        artwork.playerMask.src, size.width, size.height, playerColor
      ]);
      group.append(alphaMaskDefs(document, id, artwork.playerMask, size));
      group.append(svg(document, "rect", {
        x: 0, y: 0, width: size.width, height: size.height,
        fill: playerColor, mask: `url(#${id})`
      }));
    }
  } else {
    group.append(svg(document, "image", {
      href: artwork.asset.src, x: 0, y: 0, width: size.width, height: size.height,
      preserveAspectRatio: "none"
    }));
    if (artwork.ring) {
      group.append(svg(document, "circle", {
        cx: size.width / 2, cy: size.height / 2, r: Math.min(size.width, size.height) / 2,
        fill: "none", stroke: playerColor, "stroke-width": 2
      }));
    }
  }
  return group;
}

/**
 * @param {{appearance:Object,point:{x:number,y:number},zoom:number,document:Document}} input
 */
export function renderPin({ appearance, point, zoom = 1, document }) {
  if (!document?.createElementNS) throw new Error("Journalinator: renderPin requires a document");
  const diagnostics = [];
  const size = appearance?.size ?? { width: 20, height: 20 };
  const attachment = appearance?.attachment ?? { x: 0.5, y: 0.5 };
  const origin = {
    x: point.x - attachment.x * size.width,
    y: point.y - attachment.y * size.height
  };
  const artBox = { x: origin.x, y: origin.y, width: size.width, height: size.height };
  const viewZoom = Number(zoom) > 0 ? Number(zoom) : 1;
  const hitSize = Math.max(20 / viewZoom, Math.min(size.width, size.height));
  const hitBox = {
    x: point.x - hitSize / 2,
    y: point.y - hitSize / 2,
    width: hitSize,
    height: hitSize
  };

  const group = svg(document, "g", {
    class: "jn-ap-pin",
    "data-jn-appearance-pin": appearance?.definitionId ?? "journalinator:pin-enamel",
    transform: `translate(${origin.x} ${origin.y})`
  });
  const playerColor = /^#[0-9a-f]{6}$/i.test(appearance?.playerColor ?? "")
    ? appearance.playerColor : NEUTRAL;
  let artwork = appearance?.artwork ?? { type: "builtin", style: "enamel" };
  let art;
  if (artwork.type === "builtin") {
    art = builtinPin(document, artwork.style ?? "enamel", size, playerColor);
  } else {
    try {
      const refs = artwork.type === "silhouette" ? [artwork.asset]
        : artwork.type === "layered" ? [...(artwork.layers ?? []), artwork.playerMask]
          : [artwork.asset];
      if (refs.some(asset => !asset?.src || asset.status === "failed")) {
        diagnostics.push({
          code: "missing-asset", path: "/pin/artwork",
          message: "pin artwork is unavailable; using the standard enamel pin"
        });
        artwork = { type: "builtin", style: "enamel" };
      }
      art = artwork.type === "builtin"
        ? builtinPin(document, artwork.style ?? "enamel", size, playerColor)
        : imagePin(document, artwork, size, playerColor);
    } catch (err) {
      diagnostics.push({
        code: "missing-asset", path: "/pin/artwork",
        message: "pin artwork could not be described", error: String(err)
      });
      art = builtinPin(document, "enamel", size, playerColor);
    }
  }
  group.append(art);
  const fragment = document.createDocumentFragment();
  fragment.append(group);
  return {
    fragment,
    artBox: deepFreeze(cloneJson(artBox)),
    hitBox: deepFreeze(cloneJson(hitBox)),
    logicalPoint: deepFreeze(cloneJson({ x: point.x, y: point.y })),
    diagnostics
  };
}

export default renderPin;
