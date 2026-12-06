/**
 * Detached pin adapter. Art may change size, but the logical attachment point
 * and its 20-screen-pixel hit target never move.
 */
import { cloneJson, deepFreeze } from "../schema.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
const NEUTRAL = "#8d8d97";
const AMBER_PIN_FILES = Object.freeze({
  default:'ruby.png', enamel:'ruby.png', brass:'brass.png', iron:'iron.png',
  wood:'star.png', decorative:'ornate.png', wax:'fleur.png'
});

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
  const file = Object.hasOwn(AMBER_PIN_FILES,style) ? AMBER_PIN_FILES[style] : AMBER_PIN_FILES.enamel;
  // Neutral black contour/shadow; only the ruby interior carries the player color.
  const id = nextMaskId('jn-amber-pin-edge',[file,size.width,size.height,playerColor]);
  const defs = svg(document,'defs');
  const filter = svg(document,'filter',{id,x:'-15%',y:'-15%',width:'130%',height:'130%',
    'color-interpolation-filters':'sRGB'});
  filter.append(svg(document,'feMorphology',{in:'SourceAlpha',operator:'dilate',radius:0.65,result:'edge'}));
  filter.append(svg(document,'feFlood',{'flood-color':'#000000',result:'color'}));
  filter.append(svg(document,'feComposite',{in:'color',in2:'edge',operator:'in',result:'outline'}));
  const merge = svg(document,'feMerge');
  merge.append(svg(document,'feMergeNode',{in:'outline'}),svg(document,'feMergeNode',{in:'SourceGraphic'}));
  filter.append(merge);
  filter.append(svg(document,'feDropShadow',{dx:.6,dy:1.2,stdDeviation:.55,
    'flood-color':'#000000','flood-opacity':.28}));
  defs.append(filter);group.append(defs);
  group.append(svg(document,'image',{
    href:`modules/fvtt-journalinator/assets/amber-pins/${file}`,
    x:0,y:0,width:size.width,height:size.height,preserveAspectRatio:'xMidYMid meet',filter:`url(#${id})`
  }));
  if (file === 'ruby.png') {
    // Repaint only the gemstone. The original metal rim and transparent silhouette stay intact.
    const clipId = nextMaskId('jn-amber-pin-gem-clip',[size.width,size.height]);
    const tintId = nextMaskId('jn-amber-pin-gem-tint',[playerColor]);
    const clip = svg(document,'clipPath',{id:clipId,clipPathUnits:'userSpaceOnUse'});
    clip.append(svg(document,'ellipse',{cx:size.width*.5,cy:size.height*.414,
      rx:size.width*.294,ry:size.height*.294}));
    const tint = svg(document,'filter',{id:tintId,x:0,y:0,width:'100%',height:'100%',
      'color-interpolation-filters':'sRGB'});
    // Ruby's red channel contains its facets: map dark -> player color -> white highlight.
    tint.append(svg(document,'feColorMatrix',{type:'matrix',values:
      '1 0 0 0 0  1 0 0 0 0  1 0 0 0 0  0 0 0 1 0'}));
    const transfer = svg(document,'feComponentTransfer');
    for (const [index,channel] of ['R','G','B'].entries()) {
      const component = parseInt(playerColor.slice(1+index*2,3+index*2),16)/255;
      transfer.append(svg(document,`feFunc${channel}`,{type:'table',tableValues:`0 ${component} 1`}));
    }
    tint.append(transfer);defs.append(clip,tint);
    const gemstone = svg(document,'g',{'clip-path':`url(#${clipId})`,class:'jn-amber-pin-gem',
      'data-player-color':playerColor});
    gemstone.append(svg(document,'image',{href:'modules/fvtt-journalinator/assets/amber-pins/ruby.png',
      x:0,y:0,width:size.width,height:size.height,preserveAspectRatio:'xMidYMid meet',filter:`url(#${tintId})`}));
    group.append(gemstone);
  }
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
  const size = appearance?.size ?? { width: 56, height: 56 };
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
    art = builtinPin(document, appearance?.definitionId === 'journalinator:pin-default'
      ? 'default' : artwork.style ?? "enamel", size, playerColor);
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
