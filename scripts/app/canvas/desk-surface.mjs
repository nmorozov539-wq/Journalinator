/**
 * Desk material painter for the dedicated canvas background layer.
 *
 * Procedural tiles are generated once per surface with the reference seamless
 * noise types and cached in a small bounded LRU. Pan/zoom only redraws a cached
 * pattern into the existing canvas bitmap; the tile is never regenerated and
 * the canvas is resized only when the measured viewport/DPR changes. Swatch
 * canvases use a cheap cached preview tile unless the full material tile is
 * already cached, keeping full 512px tiles lazy for background use. Wood uses
 * the supplied original module image, cropped to a seamless square tile, with
 * a base-colour fallback while loading. A disposed controller unsubscribes so
 * a late image callback can never touch removed nodes.
 */
import { deskBackground, deskSurface } from "../../appearance/desk-surfaces.mjs";

export const DESK_TILE_SIZE = 512;
export const DESK_PREVIEW_SIZE = 128;
export const DESK_TRAVEL_SCALE = 0.5;
export const DESK_WOOD_BASE_SIZE = 860;
export const DESK_WOOD_ASSET = "modules/fvtt-journalinator/assets/boards/absolute-bg-4k.webp";
export const DESK_TILE_CACHE_LIMIT = 12;

const WOOD_TILE_MAX = 1024;
const DEFAULT_AMOUNT = 100;
const DEFAULT_SCALE = 100;
const DEFAULT_ZOOM_RESPONSE = 100;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const modulo = (value, size) => size ? ((value % size) + size) % size : 0;

function hexToRgb(hex) {
  let value = String(hex ?? "").replace("#", "");
  if (value.length === 3) value = value.split("").map(character => character + character).join("");
  const numeric = Number.parseInt(value.slice(0, 6), 16);
  if (value.length !== 6 || !Number.isFinite(numeric)) return [0, 0, 0];
  return [(numeric >> 16) & 255, (numeric >> 8) & 255, numeric & 255];
}

function getContext2d(canvas) {
  if (!canvas || typeof canvas.getContext !== "function") return null;
  const view = canvas.ownerDocument?.defaultView;
  if (view && !view.CanvasRenderingContext2D) return null;
  try { return canvas.getContext("2d"); } catch { return null; }
}

/* Seamless seeded noise, matching the design reference's JS types. */
const smooth = t => t * t * (3 - 2 * t);
function hash2(x, y, seed) {
  let hash = (Math.imul(x, 374761393) + Math.imul(y, 668265263)
    + Math.imul(seed, 1442695041)) | 0;
  hash = Math.imul(hash ^ (hash >>> 13), 1274126177);
  hash ^= hash >>> 16;
  return (hash >>> 0) / 2147483647.5 - 1;
}
function periodicNoise(u, v, fx, fy, seed) {
  const x = u * fx, y = v * fy;
  const ix = Math.floor(x), iy = Math.floor(y);
  const tx = smooth(x - ix), ty = smooth(y - iy);
  const x0 = ((ix % fx) + fx) % fx, x1 = (x0 + 1) % fx;
  const y0 = ((iy % fy) + fy) % fy, y1 = (y0 + 1) % fy;
  const a = hash2(x0, y0, seed), b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed), d = hash2(x1, y1, seed);
  const ab = a + (b - a) * tx, cd = c + (d - c) * tx;
  return ab + (cd - ab) * ty;
}
function fbm(u, v, fx, fy, octaves, seed, gain) {
  let sum = 0, weight = 1, total = 0;
  for (let k = 0; k < octaves; k++) {
    sum += weight * periodicNoise(u, v, fx, fy, seed + k * 131);
    total += weight;
    weight *= gain;
    fx *= 2;
    fy *= 2;
  }
  return sum / total;
}
function weave(u, v, seed, count, structure, fuzz, slub) {
  const tx = u * count, ty = v * count;
  const ix = Math.floor(tx), iy = Math.floor(ty);
  const fx = tx - ix, fy = ty - iy;
  const warp = ((ix + iy) & 1) === 0;
  const p = warp ? Math.sin(Math.PI * fx) : Math.sin(Math.PI * fy);
  const tone = warp ? hash2(ix % count, 977, seed + 3) : hash2(iy % count, 977, seed + 5);
  let out = (p * 2 - 1) * structure + tone * 0.5;
  if (fuzz) out += fuzz * fbm(u, v, 64, 64, 2, seed + 11, 0.7);
  if (slub) out += slub * fbm(u, v, 4, 48, 2, seed + 17, 0.6);
  return out;
}

const NOISE_TYPES = {
  organic: {
    c: (u, v, x, y, s) => 0.78 * fbm(u, v, 3, 3, 5, s, 0.56)
      + 0.34 * fbm(u, v, 40, 40, 2, s + 17, 0.68),
    k: (u, v, s) => fbm(u, v, 5, 5, 2, s, 0.6)
  },
  cloudy: {
    c: (u, v, x, y, s) => fbm(u, v, 3, 3, 5, s, 0.58),
    k: (u, v, s) => fbm(u, v, 4, 4, 2, s, 0.6)
  },
  flat: {
    c: (u, v, x, y, s) => fbm(u, v, 2, 2, 4, s, 0.5)
      + 0.12 * fbm(u, v, 48, 48, 2, s + 9, 0.7),
    k: (u, v, s) => periodicNoise(u, v, 4, 4, s)
  },
  fine: {
    c: (u, v, x, y, s) => 0.86 * fbm(u, v, 24, 24, 4, s, 0.74)
      + 0.14 * fbm(u, v, 5, 5, 2, s + 3, 0.6),
    k: (u, v, s) => periodicNoise(u, v, 96, 96, s)
  },
  ember: {
    c: (u, v, x, y, s) => 0.62 * fbm(u, v, 20, 20, 3, s, 0.66)
      + 0.42 * fbm(u, v, 3, 3, 3, s + 5, 0.52),
    k: (u, v, s) => fbm(u, v, 8, 8, 2, s, 0.6)
  },
  kraft: {
    c: (u, v, x, y, s) => {
      const fiber = fbm(u, v, 5, 40, 4, s, 0.62);
      const fleck = hash2(x, y, s + 901);
      return fiber * 1.5 + (fleck < -0.984 ? -2.2 : fleck > 0.991 ? 1.9 : 0);
    },
    k: (u, v, s) => periodicNoise(u, v, 8, 96, s)
  },
  linen: {
    c: (u, v, x, y, s) => weave(u, v, s, 44, 1.25, 0.25, 0.75),
    k: (u, v, s) => periodicNoise(u, v, 32, 32, s)
  }
};

function makeFields(surface, size = DESK_TILE_SIZE) {
  const type = NOISE_TYPES[surface.type];
  const count = size * size;
  if (!type || !type.c || !surface.sd) return null;
  const fields = [
    new Float32Array(count), new Float32Array(count),
    new Float32Array(count), new Float32Array(count)
  ];
  const inverse = 1 / size;
  for (let field = 0; field < 4; field++) {
    const out = fields[field];
    const isChroma = field === 0;
    const seed = 1013 + field * 7919;
    let index = 0;
    for (let y = 0; y < size; y++) {
      const v = y * inverse;
      for (let x = 0; x < size; x++, index++) {
        out[index] = isChroma
          ? type.c(x * inverse, v, x, y, seed)
          : type.k(x * inverse, v, seed);
      }
    }
  }
  for (let field = 0; field < 4; field++) {
    const values = fields[field];
    let mean = 0;
    for (let index = 0; index < count; index++) mean += values[index];
    mean /= count;
    let variance = 0;
    for (let index = 0; index < count; index++) {
      const delta = values[index] - mean;
      values[index] = delta;
      variance += delta * delta;
    }
    const gain = 1 / (Math.sqrt(variance / count) || 1);
    for (let index = 0; index < count; index++) values[index] *= gain;
  }
  return fields;
}

const tileCache = new Map();

function buildMaterialTile(surface, doc, size = DESK_TILE_SIZE) {
  if (typeof doc?.createElement !== "function") return null;
  if (surface.id === "wood" || surface.wood === true) return null;
  const canvas = doc.createElement("canvas");
  if (!canvas) return null;
  const pixels = Math.max(1, Math.round(Number(size) || DESK_TILE_SIZE));
  canvas.width = pixels;
  canvas.height = pixels;
  const ctx = getContext2d(canvas);
  if (!ctx || typeof ctx.createImageData !== "function"
      || typeof ctx.putImageData !== "function") return null;
  const image = ctx.createImageData(pixels, pixels);
  if (!image?.data) return null;
  const data = image.data;
  const count = pixels * pixels;
  const base = hexToRgb(surface.base);
  const mix = clamp(surface.chroma, 0, 100) / 100 * 0.8;
  const fields = makeFields(surface, pixels);
  if (!fields) {
    for (let index = 0; index < count; index++) {
      const offset = index * 4;
      data[offset] = base[0];
      data[offset + 1] = base[1];
      data[offset + 2] = base[2];
      data[offset + 3] = 255;
    }
  } else {
    const sd = surface.sd * DEFAULT_AMOUNT / 100;
    const luminance = Math.sqrt(1 - mix) * sd;
    const chroma = Math.sqrt(mix) * sd;
    const f0 = fields[0], f1 = fields[1], f2 = fields[2], f3 = fields[3];
    for (let index = 0; index < count; index++) {
      const offset = index * 4;
      const q = f0[index] * luminance;
      data[offset] = base[0] + q + chroma * f1[index];
      data[offset + 1] = base[1] + q + chroma * f2[index];
      data[offset + 2] = base[2] + q + chroma * f3[index];
      data[offset + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

const previewCache = new Map();

function materialKey(surface) {
  return `${surface.id}|${surface.base}|${surface.type}|${surface.sd}|${surface.chroma}|${DEFAULT_AMOUNT}`;
}

function readCached(cache, key) {
  const cached = cache.get(key);
  if (!cached) return null;
  cache.delete(key);
  cache.set(key, cached);
  return cached;
}

function storeCached(cache, key, canvas) {
  cache.set(key, canvas);
  while (cache.size > DESK_TILE_CACHE_LIMIT) {
    const [oldKey, oldCanvas] = cache.entries().next().value;
    cache.delete(oldKey);
    try { oldCanvas.width = 0; oldCanvas.height = 0; } catch { /* best effort */ }
  }
}

function getMaterialTile(surface, doc) {
  if (surface.id === "wood" || surface.wood === true) return null;
  const key = materialKey(surface);
  const cached = readCached(tileCache, key);
  if (cached) return cached;
  let canvas = null;
  try { canvas = buildMaterialTile(surface, doc, DESK_TILE_SIZE); } catch { canvas = null; }
  if (!canvas) return null;
  storeCached(tileCache, key, canvas);
  return canvas;
}

function peekMaterialTile(surface) {
  if (surface.id === "wood" || surface.wood === true) return null;
  return tileCache.get(materialKey(surface)) ?? null;
}

function getMaterialPreview(surface, doc) {
  if (surface.id === "wood" || surface.wood === true) return null;
  const key = materialKey(surface);
  const cached = readCached(previewCache, key);
  if (cached) return cached;
  let canvas = null;
  try { canvas = buildMaterialTile(surface, doc, DESK_PREVIEW_SIZE); } catch { canvas = null; }
  if (!canvas) return null;
  storeCached(previewCache, key, canvas);
  return canvas;
}

/* Original wood image: lazy load once, centre-crop to a seamless square tile. */
let woodStatus = "idle";
let woodTileCanvas = null;
let woodImage = null;
const woodWaiters = new Set();

function subscribeWood(callback) {
  const entry = { active: true, callback };
  woodWaiters.add(entry);
  return entry;
}
function unsubscribeWood(entry) {
  if (!entry) return;
  entry.active = false;
  woodWaiters.delete(entry);
}
function notifyWood(tile) {
  const entries = [...woodWaiters];
  woodWaiters.clear();
  for (const entry of entries) {
    if (!entry.active) continue;
    entry.active = false;
    try { entry.callback(tile); } catch { /* best effort */ }
  }
}

function ensureWoodTile(doc) {
  if (woodStatus === "ready") return woodTileCanvas;
  if (woodStatus === "loading" || woodStatus === "failed") return null;
  const ImageCtor = doc?.defaultView?.Image ?? globalThis.Image;
  if (typeof ImageCtor !== "function" || typeof doc?.createElement !== "function") {
    woodStatus = "failed";
    notifyWood(null);
    return null;
  }
  woodStatus = "loading";
  const img = new ImageCtor();
  woodImage = img;
  const finish = () => {
    if (woodImage !== img) return;
    try {
      const naturalWidth = Number(img.naturalWidth ?? img.width) || 0;
      const naturalHeight = Number(img.naturalHeight ?? img.height) || 0;
      const minSide = Math.min(naturalWidth, naturalHeight);
      if (!(minSide > 0)) {
        woodStatus = "failed";
        woodImage = null;
        notifyWood(null);
        return;
      }
      const size = Math.min(WOOD_TILE_MAX, minSide);
      const tile = doc.createElement("canvas");
      tile.width = size;
      tile.height = size;
      const ctx = getContext2d(tile);
      if (!ctx || typeof ctx.drawImage !== "function") {
        woodStatus = "failed";
        woodImage = null;
        notifyWood(null);
        return;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(
        img,
        (naturalWidth - minSide) / 2, (naturalHeight - minSide) / 2,
        minSide, minSide, 0, 0, size, size
      );
      woodTileCanvas = tile;
      woodStatus = "ready";
      woodImage = null;
      notifyWood(tile);
    } catch {
      woodStatus = "failed";
      woodImage = null;
      notifyWood(null);
    }
  };
  const fail = () => {
    if (woodImage !== img) return;
    woodStatus = "failed";
    woodImage = null;
    notifyWood(null);
  };
  try {
    img.onload = finish;
    img.onerror = fail;
    if (img.complete && Number(img.naturalWidth) > 0) {
      finish();
      return woodStatus === "ready" ? woodTileCanvas : null;
    }
    img.src = DESK_WOOD_ASSET;
  } catch {
    fail();
  }
  return woodStatus === "ready" ? woodTileCanvas : null;
}

/**
 * Pure screen-space texture geometry for one desk surface. `panX`/`panY` are
 * world pan values (same viewport contract as the background renderer); zoom
 * is the live camera scale. The reference material defaults are amount 100,
 * scale 100 and zoom response 100.
 */
export function deskPatternGeometry({ id, zoom = 1, panX = 0, panY = 0 } = {}) {
  const surface = deskSurface(id);
  const safeZoom = Number.isFinite(Number(zoom)) && Number(zoom) > 0 ? Number(zoom) : 1;
  const wood = surface.id === "wood" || surface.wood === true;
  const u = DEFAULT_ZOOM_RESPONSE / 100;
  const baseSize = wood ? DESK_WOOD_BASE_SIZE : DESK_TILE_SIZE;
  const tileSize = baseSize * (DEFAULT_SCALE / 100) * ((1 - u) + u * safeZoom);
  const screenPanX = (Number.isFinite(Number(panX)) ? Number(panX) : 0) * safeZoom;
  const screenPanY = (Number.isFinite(Number(panY)) ? Number(panY) : 0) * safeZoom;
  const offsetX = modulo(screenPanX * u, tileSize) - tileSize;
  const offsetY = modulo(screenPanY * u, tileSize) - tileSize;
  const t = clamp(Math.log(safeZoom / 0.54) / Math.log(3 / 0.54), 0, 1);
  const lowZoomAlpha = surface.id === "kraft" ? 0.60 : 0.35;
  const alpha = wood || u === 0 ? 1 : lowZoomAlpha + (1 - lowZoomAlpha) * t;
  return Object.freeze({
    id: surface.id,
    mode: surface.mode,
    base: surface.base,
    type: surface.type,
    wood,
    u,
    zoom: safeZoom,
    tileSize,
    offsetX,
    offsetY,
    alpha,
    screenPanX,
    screenPanY
  });
}

const swatchTokens = new WeakMap();

function drawTileToCanvas(canvas, tile) {
  if (!canvas || !tile) return false;
  const ctx = getContext2d(canvas);
  if (!ctx || typeof ctx.drawImage !== "function") return false;
  const width = Number(canvas.width) > 0 ? Number(canvas.width) : 128;
  const height = Number(canvas.height) > 0 ? Number(canvas.height) : 128;
  try {
    if (typeof ctx.setTransform === "function") ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(tile, 0, 0, width, height);
    return true;
  } catch {
    return false;
  }
}

/**
 * Paint one swatch canvas from the same cached material tile the desk
 * background uses. Wood uses the cached original-image tile; while that image
 * is loading the swatch shows the surface's material base colour and repaints
 * only if this canvas still holds the latest wood request.
 */
export function paintDeskSwatch(canvas, id) {
  if (!canvas) return false;
  const surface = deskSurface(id);
  const ctx = getContext2d(canvas);
  if (!ctx) return false;
  const width = Number(canvas.width) > 0 ? Number(canvas.width) : 128;
  const height = Number(canvas.height) > 0 ? Number(canvas.height) : 128;
  const token = (swatchTokens.get(canvas) ?? 0) + 1;
  swatchTokens.set(canvas, token);
  try {
    if (typeof ctx.setTransform === "function") ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = surface.base;
    ctx.fillRect(0, 0, width, height);
  } catch {
    return false;
  }
  if (surface.id === "wood" || surface.wood === true) {
    const doc = canvas.ownerDocument ?? globalThis.document;
    const tile = ensureWoodTile(doc);
    if (tile) {
      drawTileToCanvas(canvas, tile);
      return true;
    }
    if (woodStatus === "loading") {
      const ref = typeof WeakRef === "function"
        ? new WeakRef(canvas) : { deref: () => canvas };
      subscribeWood(ready => {
        const target = ref.deref();
        if (!target || !ready || swatchTokens.get(target) !== token) return;
        drawTileToCanvas(target, ready);
      });
    }
    return true;
  }
  const doc = canvas.ownerDocument ?? globalThis.document;
  const tile = peekMaterialTile(surface) ?? getMaterialPreview(surface, doc);
  if (tile) drawTileToCanvas(canvas, tile);
  return true;
}

/**
 * Owns the desk-surface canvas and vignette inside an existing dedicated
 * background layer. `setMarker` changes material/lighting without rebuilding
 * the layer; `paint` accepts the measured viewport so pan/zoom never reads
 * layout or regenerates the cached tile.
 */
export function createDeskSurfaceController(layer) {
  if (!layer?.ownerDocument?.createElement) {
    throw new TypeError("createDeskSurfaceController requires a DOM container element");
  }
  const doc = layer.ownerDocument;

  const canvas = doc.createElement("canvas");
  canvas.className = "jn-desk-surface";
  canvas.setAttribute("aria-hidden", "true");
  Object.assign(canvas.style, {
    position: "absolute", left: "0", top: "0", width: "100%", height: "100%",
    display: "block", zIndex: "0", pointerEvents: "none"
  });

  const vignette = doc.createElement("div");
  vignette.className = "jn-desk-vignette";
  vignette.setAttribute("aria-hidden", "true");
  Object.assign(vignette.style, {
    position: "absolute", left: "0", top: "0", width: "100%", height: "100%",
    zIndex: "1", pointerEvents: "none"
  });
  layer.append(canvas, vignette);

  let disposed = false;
  let surfaceId = null;
  let marker = null;
  let lastViewport = null;
  let pattern = null;
  let patternTile = null;
  let patternCtx = null;
  let woodSubscription = null;
  let painting = false;
  let pendingWoodPaint = false;
  let lastTravel = false;

  function releasePattern() {
    pattern = null;
    patternTile = null;
    patternCtx = null;
  }
  function dropWoodSubscription() {
    if (!woodSubscription) return;
    unsubscribeWood(woodSubscription);
    woodSubscription = null;
  }
  function watchWood() {
    if (woodSubscription) return;
    woodSubscription = subscribeWood(tile => {
      woodSubscription = null;
      if (!tile || disposed || surfaceId !== "wood") return;
      if (painting) {
        pendingWoodPaint = true;
        return;
      }
      if (lastViewport) paint(lastViewport, { travel: lastTravel });
    });
  }
  function applyVignette(value) {
    const alpha = (clamp(Number(value) || 0, 0, 100) / 100 * 0.5).toFixed(3);
    vignette.style.backgroundImage = "radial-gradient(ellipse 96% 90% at 50% 47%,"
      + `rgba(0,0,0,0) 36%,rgba(0,0,0,${alpha}) 100%)`;
    vignette.dataset.deskVignette = String(value);
  }
  function setMarker(nextMarker) {
    if (disposed) return null;
    const normalized = deskBackground(nextMarker?.id, nextMarker?.vignette);
    const surface = deskSurface(normalized.id);
    const changed = normalized.id !== surfaceId;
    marker = normalized;
    surfaceId = normalized.id;
    if (changed) {
      releasePattern();
      dropWoodSubscription();
      pendingWoodPaint = false;
    }
    canvas.style.backgroundColor = surface.base;
    canvas.dataset.deskSurface = surface.id;
    canvas.dataset.deskSurfaceMode = surface.mode;
    vignette.dataset.deskVignette = String(normalized.vignette);
    applyVignette(normalized.vignette);
    return marker;
  }
  function paint(viewport, options = {}) {
    if (disposed) return false;
    const travel = options === true || options?.travel === true || options?.transient === true;
    const surface = deskSurface(surfaceId);
    const width = Number(viewport?.width) > 0 ? Number(viewport.width) : 1;
    const height = Number(viewport?.height) > 0 ? Number(viewport.height) : 1;
    const zoom = Number(viewport?.zoom) > 0 ? Number(viewport.zoom) : 1;
    const panX = Number.isFinite(Number(viewport?.panX)) ? Number(viewport.panX) : 0;
    const panY = Number.isFinite(Number(viewport?.panY)) ? Number(viewport.panY) : 0;
    lastViewport = { width, height, zoom, panX, panY };
    lastTravel = travel;
    if (painting) {
      pendingWoodPaint = true;
      return true;
    }
    painting = true;
    try {
      const win = doc.defaultView ?? globalThis;
      const dpr = clamp(Number(win?.devicePixelRatio) || 1, 1, 2);
      const backingScale = travel ? DESK_TRAVEL_SCALE : dpr;
      const backingWidth = Math.max(1, Math.round(width * backingScale));
      const backingHeight = Math.max(1, Math.round(height * backingScale));
      if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
        canvas.width = backingWidth;
        canvas.height = backingHeight;
        releasePattern();
      }
      const ctx = getContext2d(canvas);
      if (!ctx) return false;
      if (typeof ctx.setTransform === "function") ctx.setTransform(backingScale, 0, 0, backingScale, 0, 0);
      const base = hexToRgb(surface.base);
      ctx.globalAlpha = 1;
      ctx.fillStyle = `rgb(${base[0]},${base[1]},${base[2]})`;
      ctx.fillRect(0, 0, width, height);
      const geometry = deskPatternGeometry({ id: surface.id, zoom, panX, panY });
      let tile = null;
      if (surface.id === "wood" || surface.wood === true) {
        tile = ensureWoodTile(doc);
        if (!tile) {
          if (woodStatus === "loading") watchWood();
          return true;
        }
        dropWoodSubscription();
      } else {
        try { tile = getMaterialTile(surface, doc); } catch { tile = null; }
        if (!tile) return true;
      }
      if (patternCtx !== ctx || patternTile !== tile) {
        pattern = typeof ctx.createPattern === "function" ? ctx.createPattern(tile, "repeat") : null;
        patternTile = tile;
        patternCtx = ctx;
      }
      if (!pattern) return true;
      const tileWidth = Number(tile.width) || DESK_TILE_SIZE;
      const tileHeight = Number(tile.height) || DESK_TILE_SIZE;
      const scale = geometry.tileSize / tileWidth;
      ctx.save();
      ctx.globalAlpha = geometry.alpha;
      ctx.translate(geometry.offsetX, geometry.offsetY);
      ctx.scale(scale, scale);
      ctx.fillStyle = pattern;
      ctx.fillRect(
        0, 0,
        (width - geometry.offsetX) / scale + tileWidth + 1,
        (height - geometry.offsetY) / scale + tileHeight + 1
      );
      ctx.restore();
      return true;
    } catch {
      return false;
    } finally {
      painting = false;
      if (pendingWoodPaint) {
        pendingWoodPaint = false;
        if (!disposed && surfaceId === "wood" && lastViewport) {
          paint(lastViewport, { travel: lastTravel });
        }
      }
    }
  }
  function update(nextMarker, viewport = null, options = {}) {
    const result = setMarker(nextMarker);
    if (viewport) paint(viewport, options);
    return result;
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    dropWoodSubscription();
    releasePattern();
    lastViewport = null;
    marker = null;
    surfaceId = null;
    try { canvas.width = 0; canvas.height = 0; } catch { /* best effort */ }
    canvas.remove?.();
    vignette.remove?.();
  }
  return {
    canvas,
    vignette,
    setMarker,
    update,
    paint,
    dispose,
    get disposed() { return disposed; },
    get marker() { return marker ? { ...marker } : null; },
    get currentId() { return surfaceId; }
  };
}

/** Release every cached bitmap and invalidate late wood callbacks (tests). */
export function clearDeskSurfaceCaches() {
  for (const cache of [tileCache, previewCache]) {
    for (const tile of cache.values()) {
      try { tile.width = 0; tile.height = 0; } catch { /* best effort */ }
    }
    cache.clear();
  }
  if (woodTileCanvas) {
    try { woodTileCanvas.width = 0; woodTileCanvas.height = 0; } catch { /* best effort */ }
  }
  woodTileCanvas = null;
  woodStatus = "idle";
  woodImage = null;
  for (const entry of woodWaiters) entry.active = false;
  woodWaiters.clear();
  return true;
}
