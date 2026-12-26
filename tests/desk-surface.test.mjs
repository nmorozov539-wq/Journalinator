import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  DESK_SURFACES, deskBackground, isDeskBackground, resolveDeskInterface
} from "../scripts/appearance/desk-surfaces.mjs";
import { resolveInterface } from "../scripts/appearance/resolve/interface.mjs";
import { bindRoot } from "../scripts/appearance/interface.mjs";
import { createBackgroundController } from "../scripts/app/canvas/background.mjs";
import { createCameraTravel } from "../scripts/app/canvas/camera-travel.mjs";
import {
  DESK_TILE_SIZE, DESK_PREVIEW_SIZE, DESK_TRAVEL_SCALE, DESK_WOOD_ASSET, DESK_TILE_CACHE_LIMIT,
  clearDeskSurfaceCaches, createDeskSurfaceController, deskPatternGeometry, paintDeskSwatch
} from "../scripts/app/canvas/desk-surface.mjs";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true, url: "http://localhost/"
});
const win = dom.window;
const document = win.document;
win.CanvasRenderingContext2D = function CanvasRenderingContext2D() {};

const metrics = {
  putImageData: 0, createPattern: 0, drawImage: 0, fillRect: 0, drawCalls: []
};
let contextFailure = false;
const contexts = new WeakMap();

function installFakeContexts() {
  win.HTMLCanvasElement.prototype.getContext = function getContext(kind) {
    if (kind !== "2d" || contextFailure) return null;
    let ctx = contexts.get(this);
    if (ctx) return ctx;
    ctx = {
      canvas: this,
      fillStyle: "",
      globalAlpha: 1,
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
      patterns: [],
      fills: [],
      drawCalls: [],
      lastTranslate: null,
      lastScale: null,
      save() {},
      restore() {},
      setTransform() { this.lastTranslate = null; this.lastScale = null; },
      translate(x, y) { this.lastTranslate = [x, y]; },
      scale(x, y) { this.lastScale = [x, y]; },
      createImageData(width, height) {
        return { width, height, data: new Uint8ClampedArray(width * height * 4) };
      },
      putImageData() { metrics.putImageData += 1; },
      drawImage(...args) {
        this.drawCalls.push(args);
        metrics.drawCalls.push(args);
        metrics.drawImage += 1;
      },
      createPattern(image, repeat) {
        this.patterns.push({ image, repeat });
        metrics.createPattern += 1;
        return { image, repeat };
      },
      fillRect(x, y, width, height) {
        this.fills.push({
          x, y, width, height,
          fillStyle: this.fillStyle,
          globalAlpha: this.globalAlpha,
          translate: this.lastTranslate,
          scale: this.lastScale
        });
        metrics.fillRect += 1;
      }
    };
    contexts.set(this, ctx);
    return ctx;
  };
}
installFakeContexts();

function resetMetrics() {
  for (const key of ["putImageData", "createPattern", "drawImage", "fillRect"]) {
    metrics[key] = 0;
  }
  metrics.drawCalls.length = 0;
}

function makeHost() {
  const root = document.createElement("div");
  const layer = document.createElement("div");
  layer.className = "jn-background";
  const world = document.createElement("div");
  world.className = "jn-world";
  root.append(layer, world);
  document.body.append(root);
  Object.defineProperty(root, "clientWidth", {
    configurable: true, get: () => 1000
  });
  Object.defineProperty(root, "clientHeight", {
    configurable: true, get: () => 600
  });
  return {
    root, layer, backgroundLayer: layer, world,
    view: { x: 0, y: 0, k: 1 },
    selectionBar: { setAppearance() {} }
  };
}

function makeStyleRoot() {
  const values = new Map();
  return {
    values,
    style: {
      getPropertyValue(name) { return values.get(name) ?? ""; },
      getPropertyPriority() { return ""; },
      setProperty(name, value) { values.set(name, String(value)); },
      removeProperty(name) { values.delete(name); }
    }
  };
}

test("desk surfaces keep exact dark-then-light order, fields and defaults", () => {
  assert.deepEqual(DESK_SURFACES.map(surface => surface.id), [
    "night", "graphite", "ink", "ember", "wood",
    "chalk", "museum", "linen", "kraft", "azure"
  ]);
  assert.deepEqual(DESK_SURFACES.slice(0, 5).map(surface => surface.mode),
    ["dark", "dark", "dark", "dark", "dark"]);
  assert.deepEqual(DESK_SURFACES.slice(5).map(surface => surface.mode),
    ["light", "light", "light", "light", "light"]);
  const expected = {
    night: ["#1e252b", "organic", 1.65, 46, 0],
    graphite: ["#2b2d2f", "fine", 1.10, 6, 0],
    ink: ["#141c2b", "cloudy", 1.25, 22, 0],
    ember: ["#3a2a23", "ember", 1.15, 34, 0],
    wood: ["#6f523b", "wood", 0, 0, 0],
    chalk: ["#e8e8e8", "cloudy", 0.55, 8, 0],
    museum: ["#c9c0ad", "flat", 0.65, 7, 0],
    linen: ["#cdbf9f", "linen", 1.65, 32, 50],
    kraft: ["#996e4c", "kraft", 2.70, 42, 50],
    azure: ["#1e82ce", "fine", 2.80, 34, 50]
  };
  for (const surface of DESK_SURFACES) {
    assert.deepEqual(
      [surface.base, surface.type, surface.sd, surface.chroma, surface.defaultVignette],
      expected[surface.id],
      surface.id
    );
    assert.equal(surface.name, surface.id[0].toUpperCase() + surface.id.slice(1));
    assert.equal(surface.wood === true, surface.id === "wood");
  }
  for (const id of ["kraft", "linen", "azure"]) {
    assert.equal(deskBackground(id).vignette, 50, id);
    assert.equal(deskBackground(id, -20).vignette, 0, id);
    assert.equal(deskBackground(id, 140).vignette, 100, id);
    assert.equal(deskBackground(id, "25").vignette, 25, id);
    assert.equal(deskBackground(id, Number.NaN).vignette, 50, id);
    assert.equal(deskBackground(id, null).vignette, 50, id);
  }
  assert.equal(deskBackground("night").vignette, 0);
  assert.equal(deskBackground("night", 300).vignette, 100);
  assert.equal(deskBackground("night", -1).vignette, 0);
  assert.deepEqual(deskBackground("unknown", 20),
    { type: "desk-surface", id: "night", vignette: 20 });
  const marker = deskBackground("linen", 42);
  assert.deepEqual(JSON.parse(JSON.stringify(marker)), marker);
  assert.equal(isDeskBackground(marker), true);
  assert.equal(isDeskBackground({ type: "other" }), false);
});

test("desk interfaces resolve the eight literal roles via resolveInterface without live palettes", () => {
  const roleKeys = ["base", "panel", "raised", "control", "text", "mutedText", "border", "accent"];
  const expected = {
    night: ["#252a33", "#252a33", "#303641", "#353c48", "#f2f3f5", "#b7c0cc", "#7b8793", "#d8aa75"],
    graphite: ["#282a2d", "#282a2d", "#33363a", "#3b3e43", "#f3f3f1", "#c0c2c3", "#84888d", "#c6b7ef"],
    ink: ["#1d273b", "#1d273b", "#26334c", "#2d3a55", "#f0f3fb", "#bbc6dd", "#7284a3", "#9dc9ed"],
    ember: ["#352924", "#352924", "#42332c", "#4c3a32", "#fff4e9", "#dac1b4", "#9e8275", "#edb781"],
    wood: ["#352a24", "#352a24", "#43342a", "#4e3c30", "#fff4e7", "#dbc8b5", "#9e8572", "#e9be8c"],
    chalk: ["#fcfcfa", "#fcfcfa", "#f2f1eb", "#e9e9e5", "#252b30", "#4f5b62", "#80878a", "#225e71"],
    museum: ["#f3efe6", "#f3efe6", "#e7e1d5", "#ddd6c9", "#302b26", "#635d54", "#80786e", "#66528e"],
    linen: ["#f5eddf", "#f5eddf", "#eae0cf", "#e0d3bd", "#302a22", "#655b4e", "#827663", "#30635e"],
    kraft: ["#eee0cc", "#eee0cc", "#dfcbb1", "#d7bfa1", "#30251a", "#5f4d3f", "#7f6650", "#314f66"],
    azure: ["#eaf4fb", "#eaf4fb", "#d9eaf6", "#c7e0f0", "#152d3c", "#446171", "#5f8294", "#075578"]
  };
  for (const surface of DESK_SURFACES) {
    const source = Object.fromEntries(roleKeys.map((role, index) => [
      role, { type: "literal", value: expected[surface.id][index] }
    ]));
    const direct = resolveInterface({
      mode: surface.mode, roles: source, live: null
    }, { registry: null }).value;
    const resolved = resolveDeskInterface(surface.id);
    assert.deepEqual(resolved, direct, surface.id);
    assert.equal(resolved.mode, surface.mode, surface.id);
    assert.equal(resolved.live, null, surface.id);
    assert.equal(resolved.tokens.base, expected[surface.id][0], surface.id);
    assert.notEqual(resolved.tokens.base, surface.base,
      `${surface.id}: UI base stays separate from material base`);
    const root = makeStyleRoot();
    const binding = bindRoot(root, resolved);
    assert.equal(root.style.getPropertyValue("--jn-ap-base"), resolved.tokens.base, surface.id);
    assert.equal(root.style.getPropertyValue("--jn-ap-accent"), resolved.tokens.accent, surface.id);
    binding.dispose();
    assert.equal(root.style.getPropertyValue("--jn-ap-base"), "", surface.id);
  }
  assert.deepEqual(resolveDeskInterface("missing"), resolveDeskInterface("night"));
});

test("desk interface resolution is canonical, cached and immutable across callers", () => {
  const night = resolveDeskInterface("night");
  assert.equal(resolveDeskInterface("night"), night, "a repeated id reuses the resolved interface");
  assert.equal(resolveDeskInterface("missing"), night,
    "unknown ids canonicalize to Night before cache lookup");
  assert.equal(resolveDeskInterface(""), night);
  const kraft = resolveDeskInterface("kraft");
  assert.notEqual(kraft, night);
  assert.ok(Object.isFrozen(kraft));
  assert.ok(Object.isFrozen(kraft.tokens));
  assert.ok(Object.isFrozen(kraft.tokens.surfaceText));
  assert.throws(() => { kraft.tokens.base = "#000000"; });
  assert.throws(() => { kraft.tokens.surfaceText.base = "#000000"; });
  assert.equal(resolveDeskInterface("kraft").tokens.base, "#eee0cc",
    "callers cannot leak mutations into the cached interface");

  const byId = new Map(DESK_SURFACES.map(surface => [surface.id, resolveDeskInterface(surface.id)]));
  for (const surface of DESK_SURFACES) {
    assert.equal(resolveDeskInterface(surface.id), byId.get(surface.id), surface.id);
  }
  assert.equal(new Set(byId.values()).size, DESK_SURFACES.length,
    "the bounded cache holds one canonical value per fixed surface");
});

test("texture geometry follows reference zoom response, colours, phase continuity and edge coverage", () => {
  assert.equal(DESK_TILE_SIZE, 512);
  for (const zoom of [0.05, 0.54, 1, 2, 3]) {
    const kraft = deskPatternGeometry({ id: "kraft", zoom, panX: 123.5, panY: -77.25 });
    const night = deskPatternGeometry({ id: "night", zoom, panX: 123.5, panY: -77.25 });
    const wood = deskPatternGeometry({ id: "wood", zoom, panX: 123.5, panY: -77.25 });
    assert.equal(kraft.tileSize, 512 * zoom);
    assert.equal(wood.tileSize, 860 * zoom);
    assert.equal(night.tileSize, 512 * zoom);
    assert.equal(kraft.base, "#996e4c");
    assert.equal(night.base, "#1e252b");
    const t = Math.min(1, Math.max(0,
      Math.log(zoom / 0.54) / Math.log(3 / 0.54)));
    assert.ok(Math.abs(kraft.alpha - (0.60 + 0.40 * t)) < 1e-12, `kraft alpha ${zoom}`);
    assert.ok(Math.abs(night.alpha - (0.35 + 0.65 * t)) < 1e-12, `night alpha ${zoom}`);
    assert.equal(wood.alpha, 1);
  }
  for (const zoom of [0.1, 0.5, 1]) {
    const base = deskPatternGeometry({ id: "linen", zoom, panX: 100, panY: -40 });
    const shifted = deskPatternGeometry({
      id: "linen", zoom, panX: 100 + base.tileSize / zoom, panY: -40
    });
    assert.ok(Math.abs(base.offsetX - shifted.offsetX) < 1e-9, `phase wraps at tile edge ${zoom}`);
    assert.ok(base.offsetX <= 0 && base.offsetX > -base.tileSize - 1e-9);
  }
  for (const zoom of [0.05, 0.54, 1, 2]) {
    for (const id of ["night", "kraft", "wood"]) {
      const geometry = deskPatternGeometry({ id, zoom, panX: 133.25, panY: -44.75 });
      const width = 800, height = 600;
      const scale = geometry.tileSize / (geometry.wood ? 1024 : 512);
      const fillWidth = (width - geometry.offsetX) / scale + 512 + 1;
      const fillHeight = (height - geometry.offsetY) / scale + 512 + 1;
      assert.ok(geometry.offsetX <= 0 && geometry.offsetY <= 0, `${id} starts offscreen`);
      assert.ok(geometry.offsetX + fillWidth * scale >= width, `${id} covers right edge`);
      assert.ok(geometry.offsetY + fillHeight * scale >= height, `${id} covers bottom edge`);
    }
  }
});

test("paintDeskSwatch uses cheap cached previews and keeps full material tiles lazy", () => {
  clearDeskSurfaceCaches();
  resetMetrics();
  contextFailure = false;
  assert.ok(DESK_PREVIEW_SIZE < DESK_TILE_SIZE, "preview is smaller than a full tile");
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 128;
  assert.equal(paintDeskSwatch(canvas, "night"), true);
  assert.equal(metrics.putImageData, 1, "night preview generated once");
  const ctx = contexts.get(canvas);
  assert.equal(ctx.drawCalls.length, 1);
  const firstTile = ctx.drawCalls[0][0];
  assert.equal(firstTile.width, DESK_PREVIEW_SIZE);
  assert.equal(firstTile.height, DESK_PREVIEW_SIZE);
  assert.ok(firstTile.width < DESK_TILE_SIZE, "swatches do not build full 512 tiles");
  assert.deepEqual(ctx.drawCalls[0].slice(1), [0, 0, 128, 128]);
  assert.equal(paintDeskSwatch(canvas, "night"), true);
  assert.equal(metrics.putImageData, 1, "cached preview reused");
  assert.equal(ctx.drawCalls[1][0], firstTile);
  for (const id of ["kraft", "graphite", "ink", "ember", "chalk", "museum", "linen", "azure"]) {
    assert.equal(paintDeskSwatch(canvas, id), true);
  }
  assert.equal(metrics.putImageData, 9, "one small preview per procedural surface");
  const beforeUnknown = metrics.putImageData;
  assert.equal(paintDeskSwatch(canvas, "unknown"), true);
  assert.equal(metrics.putImageData, beforeUnknown, "unknown id reuses Night preview");

  const layer = document.createElement("div");
  document.body.append(layer);
  const controller = createDeskSurfaceController(layer);
  controller.setMarker(deskBackground("night", 0));
  assert.equal(controller.paint({ width: 320, height: 200, zoom: 1, panX: 0, panY: 0 }), true);
  assert.equal(metrics.putImageData, 10, "background builds the full tile lazily");
  const fullTile = contexts.get(controller.canvas).patterns[0]?.image;
  assert.ok(fullTile);
  assert.equal(fullTile.width, DESK_TILE_SIZE);
  assert.equal(fullTile.height, DESK_TILE_SIZE);
  const drawsBefore = ctx.drawCalls.length;
  assert.equal(paintDeskSwatch(canvas, "night"), true);
  assert.equal(ctx.drawCalls.length, drawsBefore + 1);
  assert.equal(ctx.drawCalls.at(-1)[0], fullTile, "swatch reuses an already cached full tile");
  assert.equal(metrics.putImageData, 10, "no extra tile generated for cached swatch");
  controller.dispose();
  layer.remove();
  assert.ok(DESK_TILE_CACHE_LIMIT >= 9 && DESK_TILE_CACHE_LIMIT <= 12,
    "tile cache stays bounded while covering the fixed surface set");
  contextFailure = true;
  const broken = document.createElement("canvas");
  broken.width = 64;
  broken.height = 64;
  assert.equal(paintDeskSwatch(broken, "night"), false);
  contextFailure = false;
});

test("wood uses the module asset, centre-crops once and ignores late callbacks after dispose", () => {
  clearDeskSurfaceCaches();
  resetMetrics();
  contextFailure = false;
  const originalImage = win.Image;
  const pending = [];
  class FakeImage {
    constructor() {
      this.onload = null;
      this.onerror = null;
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.complete = false;
      this._src = "";
      pending.push(this);
    }
    set src(value) { this._src = value; }
    get src() { return this._src; }
    resolve(width = 4096, height = 2048) {
      this.naturalWidth = width;
      this.naturalHeight = height;
      this.complete = true;
      this.onload?.();
    }
  }
  win.Image = FakeImage;
  try {
    const swatch = document.createElement("canvas");
    swatch.width = 128;
    swatch.height = 128;
    assert.equal(paintDeskSwatch(swatch, "wood"), true);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].src, DESK_WOOD_ASSET);
    assert.equal(DESK_WOOD_ASSET,
      "modules/fvtt-journalinator/assets/boards/absolute-bg-4k.webp");
    const swatchCtx = contexts.get(swatch);
    assert.equal(swatchCtx.fills[0].fillStyle, "#6f523b",
      "swatch shows material base while wood loads");
    pending[0].resolve();
    assert.equal(swatchCtx.drawCalls.length, 1, "loaded wood repaints the pending swatch");
    const swatchDraw = swatchCtx.drawCalls[0];
    assert.deepEqual(swatchDraw.slice(1), [0, 0, 128, 128]);
    const woodTile = swatchDraw[0];
    assert.equal(woodTile.width, 1024);
    assert.equal(woodTile.height, 1024);
    const tileCtx = contexts.get(woodTile);
    assert.equal(tileCtx.drawCalls[0][0], pending[0]);
    assert.deepEqual([...tileCtx.drawCalls[0].slice(1)].map(Number),
      [1024, 0, 2048, 2048, 0, 0, 1024, 1024]);

    clearDeskSurfaceCaches();
    resetMetrics();
    pending.length = 0;
    const layer = document.createElement("div");
    document.body.append(layer);
    const controller = createDeskSurfaceController(layer);
    controller.setMarker(deskBackground("wood", 25));
    assert.equal(controller.paint({ width: 800, height: 600, zoom: 1, panX: 0, panY: 0 }), true);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].src, DESK_WOOD_ASSET);
    assert.equal(controller.canvas.style.backgroundColor, "rgb(111, 82, 59)");
    const canvasCtx = contexts.get(controller.canvas);
    assert.ok(canvasCtx.fills.some(call => call.fillStyle === "rgb(111,82,59)"));
    assert.equal(controller.vignette.dataset.deskVignette, "25");
    assert.match(controller.vignette.style.backgroundImage,
      /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\.1250*\s*\)/);
    const late = pending[0];
    controller.dispose();
    assert.equal(layer.children.length, 0);
    assert.equal(controller.canvas.width, 0);
    late.resolve();
    assert.equal(canvasCtx.drawCalls.length, 0, "disposed controller is never repainted");
    assert.equal(canvasCtx.patterns.length, 0);

    clearDeskSurfaceCaches();
    resetMetrics();
    pending.length = 0;
    const layer2 = document.createElement("div");
    document.body.append(layer2);
    const active = createDeskSurfaceController(layer2);
    active.setMarker(deskBackground("wood", 0));
    active.paint({ width: 800, height: 600, zoom: 1, panX: 0, panY: 0 });
    const activeCtx = contexts.get(active.canvas);
    assert.equal(activeCtx.patterns.length, 0);
    assert.equal(pending.length, 1);
    pending[0].resolve(2000, 1000);
    assert.equal(activeCtx.patterns.length, 1, "wood pattern paints when image arrives");
    const croppedTile = activeCtx.patterns[0].image;
    assert.equal(croppedTile.width, 1000);
    assert.equal(croppedTile.height, 1000);
    const woodCtx = contexts.get(croppedTile);
    assert.deepEqual([...woodCtx.drawCalls[0].slice(1)].map(Number),
      [500, 0, 1000, 1000, 0, 0, 1000, 1000]);
    active.dispose();
    layer.remove();
    layer2.remove();
  } finally {
    win.Image = originalImage;
  }
});

test("background marker uses the dedicated layer lifecycle and preserves the normal background path", () => {
  clearDeskSurfaceCaches();
  resetMetrics();
  contextFailure = false;
  const host = makeHost();
  const background = createBackgroundController(host);
  const facade = {
    renderers: {
      renderBackground({ appearance }) {
        return {
          commands: [
            {
              type: "fill", layer: "color", color: appearance.color,
              box: { x: 0, y: 0, width: 1000, height: 600 }
            },
            {
              type: "lighting", layer: "lighting", highlight: true,
              vignette: { color: "#000000", strength: 0.4, start: 40, end: 100 }
            }
          ],
          geometry: {}, diagnostics: []
        };
      }
    }
  };
  try {
    background.setAppearance(facade, { color: "#123456" });
    assert.equal(host.root.dataset.jnAppearance, "on");
    assert.equal(host.layer.style.backgroundColor, "rgb(18, 52, 86)");
    assert.equal(host.layer.querySelector(".jn-desk-surface"), null);

    background.setAppearance(facade, deskBackground("kraft", 50));
    assert.ok(host.deskSurface, "desk controller installed for marker");
    assert.equal(host.layer.style.backgroundColor, "", "normal painter fill restored");
    assert.equal(host.layer.querySelectorAll("[data-jn-bg-layer]").length, 0);
    const canvasNode = host.layer.querySelector(".jn-desk-surface");
    const vignette = host.layer.querySelector(".jn-desk-vignette");
    assert.ok(canvasNode && vignette);
    assert.equal(host.layer.children.length, 2);
    assert.equal(canvasNode.dataset.deskSurface, "kraft");
    assert.equal(canvasNode.style.backgroundColor, "rgb(153, 110, 76)");
    assert.equal(canvasNode.style.zIndex, "0");
    assert.equal(vignette.style.zIndex, "1");
    assert.equal(vignette.style.pointerEvents, "none");
    assert.equal(vignette.parentElement, host.layer);
    assert.equal(host.layer.contains(host.world), false,
      "vignette and material stay in the dedicated layer behind world boards");
    assert.equal(host.layer.nextElementSibling, host.world);
    assert.match(vignette.style.backgroundImage,
      /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\.250*\s*\)/);

    background.setAppearance(facade, deskBackground("linen", 20));
    assert.equal(host.deskSurface.canvas, canvasNode, "same dedicated canvas reused");
    assert.equal(canvasNode.dataset.deskSurface, "linen");
    assert.match(vignette.style.backgroundImage,
      /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\.100*\s*\)/);

    background.setAppearance(facade, { type: "desk-surface", id: "missing", vignette: 999 });
    assert.equal(canvasNode.dataset.deskSurface, "night", "unknown marker id falls back to Night");
    assert.match(vignette.style.backgroundImage,
      /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\.500*\s*\)/,
      "marker vignette clamps to 100");

    background.setAppearance(facade, { color: "#654321" });
    assert.equal(host.deskSurface, null);
    assert.equal(host.layer.querySelector(".jn-desk-surface"), null);
    assert.equal(host.layer.querySelector(".jn-desk-vignette"), null);
    assert.equal(host.layer.style.backgroundColor, "rgb(101, 67, 33)",
      "normal non-marker background path still paints");
    assert.ok(host.layer.querySelectorAll("[data-jn-bg-layer]").length > 0);

    background.setAppearance(facade, deskBackground("night", 0));
    const oldCanvas = host.deskSurface.canvas;
    background.setAppearance(null);
    assert.equal(host.deskSurface, null);
    assert.equal(host.root.dataset.jnAppearance, undefined);
    assert.equal(host.layer.children.length, 0);
    assert.equal(oldCanvas.width, 0, "disposed marker bitmap is released");

    background.setAppearance(facade, deskBackground("night", 0));
    background.dispose();
    assert.equal(host.deskSurface, null);
    assert.equal(host.layer.children.length, 0);
    background.dispose();
  } finally {
    background.dispose();
    host.root.remove();
  }
});

test("fallback covers missing canvas support and hosts without a background layer", () => {
  clearDeskSurfaceCaches();
  resetMetrics();
  contextFailure = true;
  const layer = document.createElement("div");
  document.body.append(layer);
  const controller = createDeskSurfaceController(layer);
  controller.setMarker({ type: "desk-surface", id: "unknown-id", vignette: -4 });
  assert.equal(controller.paint({ width: 320, height: 200, zoom: 1, panX: 0, panY: 0 }), false);
  assert.equal(controller.currentId, "night");
  assert.equal(controller.canvas.dataset.deskSurfaceMode, "dark");
  assert.equal(controller.vignette.dataset.deskVignette, "0");
  controller.dispose();
  assert.equal(controller.paint({ width: 320, height: 200 }), false);
  assert.equal(controller.setMarker(deskBackground("kraft", 0)), null);
  assert.equal(controller.dispose(), undefined);
  contextFailure = false;

  const host = makeHost();
  const background = createBackgroundController(host);
  const layerBackup = host.backgroundLayer;
  delete host.backgroundLayer;
  try {
    background.setAppearance({ renderers: { renderBackground: () => null } },
      deskBackground("kraft", 10));
    assert.equal(host.root.dataset.jnAppearance, "on");
    assert.equal(host.deskSurface, null);
    background.paint();
    background.dispose();
  } finally {
    host.backgroundLayer = layerBackup;
    layer.remove();
    host.root.remove();
  }
});

test("missing CanvasRenderingContext2D skips contexts while custom contexts still work", () => {
  clearDeskSurfaceCaches();
  resetMetrics();
  contextFailure = false;
  const originalCapability = win.CanvasRenderingContext2D;
  const originalGetContext = win.HTMLCanvasElement.prototype.getContext;
  let calls = 0;
  win.CanvasRenderingContext2D = undefined;
  win.HTMLCanvasElement.prototype.getContext = function getContext() {
    calls += 1;
    return null;
  };
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    assert.equal(paintDeskSwatch(canvas, "night"), false);
    const layer = document.createElement("div");
    document.body.append(layer);
    const controller = createDeskSurfaceController(layer);
    controller.setMarker(deskBackground("night", 0));
    assert.equal(controller.paint({ width: 320, height: 200, zoom: 1, panX: 0, panY: 0 }), false);
    assert.equal(calls, 0, "getContext is not called without the canvas capability");
    controller.dispose();
    layer.remove();
  } finally {
    win.CanvasRenderingContext2D = originalCapability;
    win.HTMLCanvasElement.prototype.getContext = originalGetContext;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  assert.equal(paintDeskSwatch(canvas, "night"), true);
  assert.ok(contexts.get(canvas).drawCalls.length >= 1, "custom contexts remain supported");
});

test("travel reduces backing resolution only for transient frames and full paints restore sharpness", () => {
  clearDeskSurfaceCaches();
  resetMetrics();
  contextFailure = false;
  const host = makeHost();
  const background = createBackgroundController(host);
  try {
    background.setAppearance({ renderers: { renderBackground: () => null } },
      deskBackground("kraft", 50));
    const canvas = host.deskSurface.canvas;
    const ctx = contexts.get(canvas);
    assert.equal(canvas.width, 1000);
    assert.equal(canvas.height, 600);
    assert.equal(canvas.style.width, "100%");
    assert.equal(canvas.style.height, "100%");
    const fullPatterns = ctx.patterns.length;
    const tile = ctx.patterns[0].image;
    resetMetrics();

    host.view.x = 120;
    host.view.y = -45;
    host.view.k = 0.7;
    const viewport = {
      width: 1000, height: 600, zoom: host.view.k,
      panX: host.view.x / host.view.k, panY: host.view.y / host.view.k
    };
    background.paint(viewport, { travel: true });
    assert.equal(canvas.width, Math.round(1000 * DESK_TRAVEL_SCALE));
    assert.equal(canvas.height, Math.round(600 * DESK_TRAVEL_SCALE));
    assert.equal(canvas.style.width, "100%", "CSS canvas size stays full during travel");
    assert.equal(canvas.style.height, "100%");
    const travelPatterns = ctx.patterns.length;
    assert.equal(travelPatterns, fullPatterns + 1, "reduced backing rebuilds pattern once");
    const geometry = deskPatternGeometry({
      id: "kraft", zoom: viewport.zoom, panX: viewport.panX, panY: viewport.panY
    });
    assert.deepEqual(ctx.fills.at(-1).translate, [geometry.offsetX, geometry.offsetY],
      "travel keeps texture phase anchored in logical CSS pixels");
    assert.equal(ctx.fills.at(-1).scale[0], geometry.tileSize / DESK_TILE_SIZE);
    assert.equal(ctx.patterns.at(-1).image, tile, "travel reuses the cached material tile");
    assert.equal(metrics.putImageData, 0, "travel never regenerates material tiles");
    assert.equal(host.deskSurface.vignette.style.backgroundImage.includes("radial-gradient"), true,
      "vignette stays unchanged by backing resolution");

    host.view.x = 80;
    host.view.y = 25;
    host.view.k = 0.9;
    background.paint({ width: 1000, height: 600 }, { travel: true });
    assert.equal(canvas.width, Math.round(1000 * DESK_TRAVEL_SCALE),
      "consecutive travel frames do not resize again");
    assert.equal(canvas.height, Math.round(600 * DESK_TRAVEL_SCALE));
    assert.equal(ctx.patterns.length, travelPatterns,
      "consecutive travel frames reuse the translucent backing pattern");
    assert.equal(metrics.putImageData, 0);

    background.paint({ width: 1000, height: 600 });
    assert.equal(canvas.width, 1000, "ordinary pan/zoom paints full resolution");
    assert.equal(canvas.height, 600);
    assert.equal(ctx.patterns.length, travelPatterns + 1);

    background.paint({ width: 800, height: 500 });
    assert.equal(canvas.width, 800, "resize paints full resolution at new size");
    assert.equal(canvas.height, 500);

    background.paint({ width: 800, height: 500 }, { travel: true });
    assert.equal(canvas.width, 400);
    assert.equal(canvas.height, 250);
    background.paint({ width: 800, height: 500 });
    assert.equal(canvas.width, 800, "settlement restores full resolution after travel");
    assert.equal(canvas.height, 500);
  } finally {
    background.dispose();
    host.root.remove();
  }
});

test("camera travel repaints the cached desk material without layout reads or texture rebuilds", () => {
  clearDeskSurfaceCaches();
  resetMetrics();
  contextFailure = false;
  const host = makeHost();
  const background = createBackgroundController(host);
  let widthReads = 0;
  let heightReads = 0;
  Object.defineProperty(host.root, "clientWidth", {
    configurable: true, get: () => { widthReads += 1; return 1000; }
  });
  Object.defineProperty(host.root, "clientHeight", {
    configurable: true, get: () => { heightReads += 1; return 600; }
  });
  const nodeView = host.root.ownerDocument.defaultView;
  const originalRaf = nodeView.requestAnimationFrame;
  const originalCancel = nodeView.cancelAnimationFrame;
  const pendingFrames = new Map();
  let nextFrame = 1;
  let now = 0;
  nodeView.requestAnimationFrame = callback => {
    const id = nextFrame++;
    pendingFrames.set(id, callback);
    return id;
  };
  nodeView.cancelAnimationFrame = id => { pendingFrames.delete(id); };
  const performanceObject = nodeView.performance;
  const originalNow = Object.getOwnPropertyDescriptor(performanceObject, "now");
  try {
    Object.defineProperty(performanceObject, "now", {
      configurable: true, value: () => now
    });
  } catch { /* test clock unavailable */ }
  const flushFrame = stamp => {
    now = stamp;
    const callbacks = [...pendingFrames.values()];
    pendingFrames.clear();
    for (const callback of callbacks) callback(stamp);
  };
  try {
    background.setAppearance({ renderers: { renderBackground: () => null } },
      deskBackground("night", 0));
    assert.equal(widthReads, 1, "initial paint measures the canvas once");
    assert.equal(heightReads, 1);
    widthReads = 0;
    heightReads = 0;
    resetMetrics();
    const canvas = host.deskSurface.canvas;
    const ctx = contexts.get(canvas);
    const widthBefore = canvas.width;
    const heightBefore = canvas.height;
    host.viewport = {
      measure: () => ({ width: 1000, height: 600 }),
      applyTravelFrame(size) { host._afterCameraTravelFrame(size); },
      applyTransform(options) {
        const size = options?.viewportSize;
        const known = size && Number(size.width) > 0 && Number(size.height) > 0
          ? { width: Number(size.width), height: Number(size.height) } : null;
        background.paint(known);
      }
    };
    host._afterCameraTravelFrame = size => {
      const known = size && Number(size.width) > 0 && Number(size.height) > 0
        ? { width: Number(size.width), height: Number(size.height) } : null;
      background.paint(known, { travel: true });
    };
    const travel = createCameraTravel(host);
    host.cameraTravel = travel;
    const fillsBefore = ctx.fills.length;
    assert.equal(travel.navigate({ target: { x: 300, y: -120, k: 0.8 } }), true);
    assert.equal(pendingFrames.size, 1);
    flushFrame(100);
    assert.equal(travel.isActive(), true);
    assert.equal(widthReads, 0, "travel frame passes measured width without clientWidth read");
    assert.equal(heightReads, 0, "travel frame passes measured height without clientHeight read");
    assert.equal(canvas.width, Math.round(widthBefore * DESK_TRAVEL_SCALE),
      "travel uses reduced backing width");
    assert.equal(canvas.height, Math.round(heightBefore * DESK_TRAVEL_SCALE),
      "travel uses reduced backing height");
    assert.equal(canvas.style.width, "100%", "CSS size stays anchored during travel");
    assert.equal(canvas.style.height, "100%");
    assert.equal(metrics.putImageData, 0, "material tile is not regenerated per frame");
    assert.equal(metrics.createPattern, 1, "reduced backing rebuilds the cached pattern once");
    assert.ok(ctx.fills.length > fillsBefore, "travel frame repaints the dedicated canvas");
    const travelGeometry = deskPatternGeometry({
      id: "night", zoom: host.view.k, panX: host.view.x / host.view.k, panY: host.view.y / host.view.k
    });
    assert.deepEqual(ctx.fills.at(-1).translate,
      [travelGeometry.offsetX, travelGeometry.offsetY],
      "reduced backing keeps logical texture phase anchored");
    assert.equal(ctx.fills.at(-1).scale[0], travelGeometry.tileSize / DESK_TILE_SIZE);
    const fillsAfterFirst = ctx.fills.length;
    flushFrame(200);
    assert.equal(travel.isActive(), true);
    assert.equal(canvas.width, Math.round(widthBefore * DESK_TRAVEL_SCALE),
      "second travel frame reuses the reduced backing size");
    assert.equal(canvas.height, Math.round(heightBefore * DESK_TRAVEL_SCALE));
    assert.equal(metrics.createPattern, 1, "second travel frame does not rebuild the pattern");
    assert.ok(ctx.fills.length > fillsAfterFirst);
    flushFrame(10000);
    assert.equal(travel.isActive(), false, "final travel frame settles");
    assert.equal(widthReads, 0, "final settlement uses the known viewport size");
    assert.equal(heightReads, 0);
    assert.equal(canvas.width, widthBefore, "settlement restores full backing width");
    assert.equal(canvas.height, heightBefore, "settlement restores full backing height");
    assert.equal(metrics.putImageData, 0);
    assert.equal(metrics.createPattern, 2, "full settlement rebuilds the pattern once");
    assert.ok(Math.abs(host.view.x - 300) < 1e-6);
    assert.ok(Math.abs(host.view.y + 120) < 1e-6);
    assert.ok(Math.abs(host.view.k - 0.8) < 1e-6);

    // Pointer cancellation commits the displayed pose through a full paint.
    assert.equal(travel.navigate({ target: { x: 0, y: 0, k: 1 } }), true);
    flushFrame(10100);
    assert.equal(canvas.width, Math.round(widthBefore * DESK_TRAVEL_SCALE));
    const displayed = { ...host.view };
    assert.equal(travel.cancel({ commit: true, reason: "pointer" }), true);
    assert.equal(travel.isActive(), false);
    assert.equal(canvas.width, widthBefore, "pointer cancel settles full resolution");
    assert.equal(canvas.height, heightBefore);
    assert.deepEqual(host.view, displayed);

    // Wheel-style cancellation discards the flight; the takeover paint is full resolution.
    assert.equal(travel.navigate({ target: { x: 200, y: -80, k: 0.7 } }), true);
    flushFrame(now + 100);
    assert.equal(canvas.width, Math.round(widthBefore * DESK_TRAVEL_SCALE));
    assert.equal(travel.cancel({ commit: false, reason: "wheel" }), true);
    host.view.x += 12;
    host.view.y -= 8;
    host.viewport.applyTransform({ viewportSize: { width: 1000, height: 600 } });
    assert.equal(canvas.width, widthBefore, "wheel takeover paints full resolution");
    assert.equal(canvas.height, heightBefore);
    assert.equal(travel.isActive(), false);

    // Redirecting to a new target stays cheap while moving and settles sharp at the end.
    assert.equal(travel.navigate({ target: { x: 150, y: 60, k: 0.85 } }), true);
    flushFrame(now + 100);
    assert.equal(canvas.width, Math.round(widthBefore * DESK_TRAVEL_SCALE));
    assert.equal(travel.navigate({ target: { x: -120, y: 40, k: 0.9 } }), true);
    assert.equal(pendingFrames.size, 1);
    flushFrame(now + 100);
    assert.equal(travel.isActive(), true);
    assert.equal(canvas.width, Math.round(widthBefore * DESK_TRAVEL_SCALE),
      "redirected flight remains on the reduced backing");
    assert.equal(canvas.height, Math.round(heightBefore * DESK_TRAVEL_SCALE));
    flushFrame(now + 10000);
    assert.equal(travel.isActive(), false);
    assert.equal(canvas.width, widthBefore, "redirect settles full resolution");
    assert.equal(canvas.height, heightBefore);
    assert.ok(Math.abs(host.view.x + 120) < 1e-6);
    assert.ok(Math.abs(host.view.y - 40) < 1e-6);
    assert.ok(Math.abs(host.view.k - 0.9) < 1e-6);
    assert.equal(widthReads, 0);
    assert.equal(heightReads, 0);
  } finally {
    nodeView.requestAnimationFrame = originalRaf;
    nodeView.cancelAnimationFrame = originalCancel;
    if (originalNow) Object.defineProperty(performanceObject, "now", originalNow);
    else delete performanceObject.now;
    background.dispose();
    host.root.remove();
  }
});
