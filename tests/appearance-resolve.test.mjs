/**
 * Stage 1 resolution contracts: defaults ordering, built-in inventory,
 * colour forms, safe fallbacks, immutability, purity, viewer aggregation and
 * dependency keys.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveAppearance } from "../scripts/appearance/resolve.mjs";
import { createRegistry } from "../scripts/appearance/registry.mjs";
import { deepFreeze } from "../scripts/appearance/schema.mjs";
import { assetService, makeRegistry, paletteService } from "./appearance/fixtures.mjs";

const literal = value => ({ type: "literal", value });

const backgroundTarget = { kind: "shared-background" };
const noteTarget = { kind: "note", board: "shared", noteId: "note-1" };
const linkTarget = { kind: "note-link", board: "shared", noteId: "note-1", linkId: "link-1" };
const pinTarget = { kind: "board-pin", board: "shared", pinId: "pin-1" };
const viewerTarget = { kind: "viewer", userId: "user-1" };

const resolve = (target, settings, options) => resolveAppearance({
  target,
  settings,
  ...options
});

test("defaults order is built-in base -> definition defaults -> saved overrides", () => {
  const registry = createRegistry();
  registry.register({
    schemaVersion: 1,
    id: "test:background-custom",
    provider: "test",
    kind: "background",
    label: "Custom background",
    labelKey: null,
    preview: null,
    defaults: { color: literal("#112233"), texture: { enabled: false } }
  });

  const fromDefinition = resolve(backgroundTarget, {
    background: { definitionId: "test:background-custom" }
  }, { registry });
  assert.equal(fromDefinition.value.definitionId, "test:background-custom");
  assert.equal(fromDefinition.value.color, "#112233");
  assert.equal(fromDefinition.value.texture.enabled, false);

  const fromSaved = resolve(backgroundTarget, {
    background: { definitionId: "test:background-custom", color: literal("#445566") }
  }, { registry });
  assert.equal(fromSaved.value.color, "#445566");
  assert.equal(fromSaved.value.texture.enabled, false,
    "unrelated definition defaults still apply beside a saved override");
});

test("stored legacy frame values still resolve when current backgrounds omit frame", () => {
  const { registry } = makeRegistry();
  const edge = { type: "empty", thickness: 0, color: literal("#3f2c20"), asset: null, fit: "stretch" };
  const background = resolve(backgroundTarget, {
    background: {
      frame: {
        enabled: true,
        definitionId: "journalinator:frame-none",
        edges: {
          top: { ...edge, type: "solid", thickness: 4 },
          right: edge, bottom: edge, left: edge
        },
        cornerOwner: "horizontal",
        corners: { tl: null, tr: null, bl: null, br: null }
      }
    }
  }, { registry });

  assert.equal(background.value.frame.enabled, true,
    "a world with stored frame data keeps rendering it");
  assert.equal(background.value.frame.edges.top.type, "solid");
  assert.equal(background.value.frame.edges.top.thickness, 4);
  assert.equal(background.value.frame.edges.top.color, "#3f2c20");
  assert.equal(background.value.frame.cornerOwner, "horizontal");
});

test("note material definition defaults apply before saved overrides", () => {
  const registry = createRegistry();
  registry.register({
    schemaVersion: 1,
    id: "test:paper",
    provider: "test",
    kind: "note-material",
    label: "Custom paper",
    labelKey: null,
    preview: null,
    defaults: { color: literal("#223344"), ink: literal("#556677"), font: "serif" }
  });

  const fromDefinition = resolve(noteTarget, {
    note: { material: { definitionId: "test:paper" } }
  }, { registry });
  assert.equal(fromDefinition.value.note.material.definitionId, "test:paper");
  assert.equal(fromDefinition.value.note.material.color, "#223344");
  assert.equal(fromDefinition.value.note.material.ink, "#556677");
  assert.equal(fromDefinition.value.note.material.font, "serif");

  const fromSaved = resolve(noteTarget, {
    note: { material: { definitionId: "test:paper", color: literal("#abcdef") } }
  }, { registry });
  assert.equal(fromSaved.value.note.material.color, "#abcdef");
  assert.equal(fromSaved.value.note.material.ink, "#556677");
});

test("built-in background, note, link and pin defaults resolve offline", () => {
  const { registry } = makeRegistry();

  const background = resolve(backgroundTarget, { background: {} }, { registry });
  assert.equal(background.domain, "backgrounds");
  assert.equal(background.value.definitionId, "journalinator:background-stylized");
  assert.equal(background.value.color, "#5f4230");
  assert.equal(background.value.live, null);
  assert.equal(background.value.texture.enabled, true);
  assert.equal(background.value.texture.definitionId, "journalinator:texture-cork");
  assert.equal(background.value.texture.asset.src,
    "modules/fvtt-journalinator/assets/stylized/cork.svg");
  assert.equal(background.value.picture.enabled, false);
  assert.equal(background.value.picture.mode, "cover");
  assert.deepEqual(background.value.picture.crop, { x: 0.5, y: 0.5 });
  assert.equal(Object.hasOwn(background.value, "frame"), false,
    "retired frames are not invented for current backgrounds");

  const note = resolve(noteTarget, { note: {}, stamp: {} }, { registry });
  assert.equal(note.domain, "notes");
  assert.equal(note.value.note.rendererId, "journalinator:auto");
  assert.deepEqual(note.value.note.renderer.sizing, { widths: [220, 300, 380], minHeight: 120, padding: 20 });
  assert.equal(note.value.note.material.definitionId, "journalinator:paper-amber");
  assert.equal(note.value.note.material.color, "#ead9b4");
  assert.equal(note.value.note.material.ink, "#3c2b19");
  assert.equal(note.value.note.effects.edge.definitionId, "journalinator:edge-rectangle");
  assert.equal(note.value.note.effects.shadow.definitionId, "journalinator:shadow-paper");
  assert.equal(note.value.stamp, null, "stamps are disabled by default");

  const link = resolve(linkTarget, { link: {} }, { registry });
  assert.equal(link.domain, "links");
  assert.equal(link.value.materialId, "journalinator:link-linen");
  assert.equal(link.value.material.definitionId, "journalinator:link-linen");
  assert.equal(link.value.material.base, 3.4);
  assert.equal(link.value.thickness, 7);
  assert.equal(link.value.hang, 0.09);
  assert.equal(link.value.color, "#6e0d02");
  assert.equal(link.value.secondaryColor, "#c7a45e");

  const pin = resolve(pinTarget, { pin: {} }, { registry });
  assert.equal(pin.domain, "pins");
  assert.equal(pin.value.definitionId, "journalinator:pin-enamel");
  assert.equal(pin.value.playerId, null);
  assert.equal(pin.value.playerColor, "#8d8d97");
  assert.deepEqual(pin.value.artwork, { type: "builtin", style: "enamel" });
  assert.deepEqual(pin.value.size, { width: 56, height: 56 });
  assert.deepEqual(pin.value.attachment, { x: 0.5, y: 0.5 });
});

test("missing shadow and pin definitions fall back to the same recipes as built-ins", () => {
  const empty = makeRegistry({ builtins: false }).registry;
  const builtins = makeRegistry().registry;

  const fallbackShadow = resolve(noteTarget, {
    note: { effects: { shadow: { definitionId: "test:missing-shadow" } } }
  }, { registry: empty });
  const builtinShadow = resolve(noteTarget, {
    note: { effects: { shadow: { definitionId: "journalinator:shadow-paper" } } }
  }, { registry: builtins });
  assert.deepEqual(fallbackShadow.value.note.effects.shadow.layers,
    builtinShadow.value.note.effects.shadow.layers);
  assert.deepEqual(fallbackShadow.value.note.effects.shadow.layers, [
    { x: 2, y: 5, blur: 4, spread: 0, color: "#000000", opacity: 0.35 },
    { x: 7, y: 12, blur: 12, spread: 0, color: "#000000", opacity: 0.18 }
  ]);

  const fallbackPin = resolve(pinTarget, { pin: {} }, { registry: empty });
  const builtinPin = resolve(pinTarget, { pin: {} }, { registry: builtins });
  assert.deepEqual(fallbackPin.value, builtinPin.value);
  assert.deepEqual(fallbackPin.value.artwork, { type: "builtin", style: "enamel" });
  assert.deepEqual(fallbackPin.value.size, { width: 56, height: 56 });
  assert.deepEqual(fallbackPin.value.attachment, { x: 0.5, y: 0.5 });
});

test("literal, swatch and palette colours resolve to opaque hex with stored fallbacks", () => {
  const { registry } = makeRegistry();
  registry.register({
    schemaVersion: 1,
    id: "test:red",
    provider: "test",
    kind: "swatch",
    label: "Red",
    labelKey: null,
    preview: null,
    defaults: { color: "#123456" }
  });
  const palettes = paletteService({
    "test:pal": { swatches: [{ id: "s0", color: "#654321" }] }
  });

  const shortLiteral = resolve(backgroundTarget, { background: { color: literal("#ABC") } }, { registry });
  assert.equal(shortLiteral.value.color, "#aabbcc");

  const swatch = resolve(backgroundTarget, {
    background: { color: { type: "swatch", id: "test:red", fallback: "#abcdef" } }
  }, { registry });
  assert.equal(swatch.value.color, "#123456");

  const missingSwatch = resolve(backgroundTarget, {
    background: { color: { type: "swatch", id: "test:missing-swatch", fallback: "#abcdef" } }
  }, { registry });
  assert.equal(missingSwatch.value.color, "#abcdef", "missing swatch keeps its stored fallback");
  assert.ok(missingSwatch.diagnostics.some(diagnostic =>
    diagnostic.code === "missing-definition"
    && diagnostic.id === "test:missing-swatch"
    && diagnostic.path === "/background/color"
  ));

  const palette = resolve(backgroundTarget, {
    background: { color: { type: "palette", paletteId: "test:pal", swatchId: "s0", fallback: "#000000" } }
  }, { registry, palettes });
  assert.equal(palette.value.color, "#654321");

  const missingPalette = resolve(backgroundTarget, {
    background: { color: { type: "palette", paletteId: "test:pal", swatchId: "s9", fallback: "#0a0b0c" } }
  }, { registry, palettes });
  assert.equal(missingPalette.value.color, "#0a0b0c");
  assert.ok(missingPalette.diagnostics.some(diagnostic =>
    diagnostic.code === "missing-definition" && diagnostic.id === "test:pal"
  ));
});

test("missing definitions keep requestedIds and safe fallbacks", () => {
  const { registry } = makeRegistry();

  const background = resolve(backgroundTarget, {
    background: { definitionId: "test:missing-background" }
  }, { registry });
  assert.equal(background.value.definitionId, "journalinator:background-stylized");
  assert.equal(background.value.color, "#5f4230", "base defaults still render");
  assert.equal(background.requestedIds["/background/definitionId"], "test:missing-background");
  assert.ok(background.diagnostics.some(diagnostic =>
    diagnostic.code === "missing-definition" && diagnostic.id === "test:missing-background"
  ));

  const texture = resolve(backgroundTarget, {
    background: { texture: { enabled: true, definitionId: "test:missing-texture" } }
  }, { registry });
  assert.equal(texture.requestedIds["/background/texture/definitionId"], "test:missing-texture");
  assert.equal(texture.value.texture.enabled, false);
  assert.equal(texture.value.texture.asset, null);

  const link = resolve(linkTarget, {
    link: {
      materialId: "test:missing-link",
      thickness: 4.1,
      color: literal("#010203")
    }
  }, { registry });
  assert.equal(link.value.materialId, "journalinator:link-linen");
  assert.equal(link.value.material.definitionId, "journalinator:link-linen");
  assert.equal(link.value.thickness, 4.1, "missing material must not erase geometry settings");
  assert.equal(link.value.color, "#010203", "missing material must not erase colours");
  assert.equal(link.requestedIds["/link/materialId"], "test:missing-link");

  const renderer = resolve(noteTarget, {
    note: { rendererId: "test:missing-renderer" }
  }, { registry });
  assert.equal(renderer.value.note.rendererId, "journalinator:plain");
  assert.equal(renderer.value.note.renderer.definitionId, "journalinator:plain");
  assert.equal(renderer.requestedIds["/note/rendererId"], "test:missing-renderer");
  assert.ok(renderer.diagnostics.some(diagnostic =>
    diagnostic.code === "missing-definition" && diagnostic.id === "test:missing-renderer"
  ));

  const stamp = resolve(noteTarget, {
    stamp: { enabled: true, definitionId: "test:missing-stamp" }
  }, { registry });
  assert.equal(stamp.value.stamp, null);
  assert.ok(Object.values(stamp.requestedIds).includes("test:missing-stamp"),
    "a missing stamp retains its requested id");
  assert.ok(stamp.diagnostics.some(diagnostic =>
    diagnostic.code === "missing-definition" && diagnostic.id === "test:missing-stamp"
  ));
});

test("missing stamp requestedIds use a valid aggregate JSON pointer", () => {
  const { registry } = makeRegistry();
  const result = resolve(noteTarget, {
    stamp: { enabled: true, definitionId: "test:missing-stamp" }
  }, { registry });
  assert.equal(result.value.stamp, null);
  assert.equal(result.requestedIds["/note/stamp/definitionId"], "test:missing-stamp",
    "requestedIds must be keyed by the aggregate document pointer, not a duplicated category prefix");
});

test("note stamps stay null when disabled and resolve attached built-in stamps", () => {  const { registry } = makeRegistry();

  const disabled = resolve(noteTarget, {
    stamp: { enabled: false, definitionId: "journalinator:stamp-compass" }
  }, { registry });
  assert.equal(disabled.value.stamp, null);
  assert.deepEqual(disabled.requestedIds, {});

  const enabled = resolve(noteTarget, {
    stamp: { enabled: true, definitionId: "journalinator:stamp-compass", ink: literal("#c79848") }
  }, { registry });
  assert.ok(enabled.value.stamp);
  assert.equal(enabled.value.stamp.definitionId, "journalinator:stamp-compass");
  assert.equal(enabled.value.stamp.enabled, true);
  assert.equal(enabled.value.stamp.size, 108);
  assert.equal(enabled.value.stamp.ink, "#c79848");
  assert.equal(enabled.value.stamp.asset.src,
    "modules/fvtt-journalinator/assets/stamps/compass.webp");
});

test("resolution is synchronous, immutable, write-free and needs no game/document globals", () => {
  const { registry } = makeRegistry();
  const settings = deepFreeze({ background: { color: literal("#112233") } });
  const settingsBefore = JSON.stringify(settings);
  const registryBefore = JSON.stringify(registry.snapshot());
  const revisionBefore = registry.revision;

  const hadGame = Object.prototype.hasOwnProperty.call(globalThis, "game");
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, "document");
  const gameDescriptor = hadGame ? Object.getOwnPropertyDescriptor(globalThis, "game") : null;
  const documentDescriptor = hadDocument ? Object.getOwnPropertyDescriptor(globalThis, "document") : null;
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  let result;
  try {
    Object.defineProperty(globalThis, "game", {
      configurable: true,
      get() { throw new Error("resolution accessed global game"); }
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      get() { throw new Error("resolution accessed global document"); }
    });
    globalThis.fetch = () => {
      fetchCalls += 1;
      throw new Error("resolution attempted a fetch");
    };
    result = resolve(backgroundTarget, settings, { registry });
  } finally {
    if (hadGame) Object.defineProperty(globalThis, "game", gameDescriptor);
    else delete globalThis.game;
    if (hadDocument) Object.defineProperty(globalThis, "document", documentDescriptor);
    else delete globalThis.document;
    globalThis.fetch = originalFetch;
  }

  assert.equal(fetchCalls, 0);
  assert.equal(JSON.stringify(settings), settingsBefore, "settings input must not be mutated");
  assert.equal(registry.revision, revisionBefore, "resolve must not register definitions");
  assert.equal(JSON.stringify(registry.snapshot()), registryBefore);

  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.value), true);
  assert.equal(Object.isFrozen(result.value.texture), true);
  assert.equal(Object.isFrozen(result.diagnostics), true);
  assert.equal(Object.isFrozen(result.dependencies), true);
  assert.equal(Object.isFrozen(result.dependencies.definitions), true);
  assert.equal(Object.isFrozen(result.requestedIds), true);
  assert.throws(() => { result.value.color = "#000000"; });
  assert.throws(() => { result.value.texture.enabled = false; });
});

test("viewer aggregate resolves background and interface independently", () => {
  const { registry } = makeRegistry();
  const base = resolve(viewerTarget, {
    backgroundMode: "personal",
    personalBackground: { color: literal("#111111") },
    interface: { roles: { base: literal("#222222") } },
    placement: {}
  }, { registry });

  assert.equal(base.domain, "viewer");
  assert.deepEqual(Object.keys(base.value).sort(), ["background", "interface", "placement"]);
  assert.deepEqual(Object.keys(base.value.placement), ["note", "link", "pin", "stamp"]);
  assert.ok(base.value.placement.note);
  assert.ok(base.value.placement.link);
  assert.ok(base.value.placement.pin);
  assert.equal(base.value.placement.stamp, null, "disabled placement stamp is explicit null");

  const backgroundBefore = base.value.background;
  const interfaceBefore = base.value.interface;

  const changedBackground = resolve(viewerTarget, {
    backgroundMode: "personal",
    personalBackground: { color: literal("#333333") },
    interface: { roles: { base: literal("#222222") } },
    placement: {}
  }, { registry });
  assert.equal(changedBackground.value.background.color, "#333333");
  assert.deepEqual(changedBackground.value.interface, interfaceBefore,
    "a background change must not alter interface tokens");

  const changedInterface = resolve(viewerTarget, {
    backgroundMode: "personal",
    personalBackground: { color: literal("#111111") },
    interface: { roles: { base: literal("#444444") } },
    placement: {}
  }, { registry });
  assert.notEqual(changedInterface.value.interface.roles.base, interfaceBefore.roles.base);
  assert.deepEqual(changedInterface.value.background, backgroundBefore,
    "an interface change must not alter the background");

  const followed = resolve(viewerTarget, {
    backgroundMode: "follow-shared"
  }, { registry, context: { sharedBackground: { color: literal("#abcdef") } } });
  assert.equal(followed.value.background.color, "#abcdef");
});

test("dependency keys are deterministic and change only for relevant inputs", () => {
  const { registry } = makeRegistry();
  const effectiveInput = { background: { color: literal("#112233") } };
  const settings = {
    effectiveInput,
    stored: { revision: 1 },
    revision: 1,
    diagnostics: [],
    lastWrite: null
  };

  const first = resolve(backgroundTarget, settings, { registry });
  const second = resolve(backgroundTarget, settings, { registry });
  assert.equal(first.key, second.key, "the key must not depend on wall-clock time");
  assert.equal(typeof first.key, "string");
  assert.equal(JSON.stringify(JSON.parse(first.key)), first.key,
    "the key is canonical JSON with sorted object keys");

  const metadataOnly = resolve(backgroundTarget, {
    effectiveInput,
    stored: { revision: 99 },
    revision: 99,
    diagnostics: [{ code: "missing-definition" }],
    lastWrite: { requestId: "r9", actorId: "u9" }
  }, { registry });
  assert.equal(metadataOnly.key, first.key,
    "snapshot metadata outside effectiveInput must not invalidate the key");

  const changed = resolve(backgroundTarget, {
    effectiveInput: { background: { color: literal("#223344") } }
  }, { registry });
  assert.notEqual(changed.key, first.key);

  const otherTarget = resolve({ kind: "private-background", workspaceId: "ws-1" }, {
    effectiveInput
  }, { registry });
  assert.notEqual(otherTarget.key, first.key);

  assert.deepEqual(first.dependencies.definitions, [
    { kind: "background", id: "journalinator:background-stylized" },
    { kind: "texture", id: "journalinator:texture-cork" }
  ]);
  assert.deepEqual(first.dependencies.assets, [
    { src: "modules/fvtt-journalinator/assets/stylized/cork.svg" }
  ]);
  assert.deepEqual(first.dependencies.palettes, []);

  const paletteInput = {
    background: { color: { type: "palette", paletteId: "test:pal", swatchId: "s0", fallback: "#000000" } }
  };
  const palettesV1 = paletteService({ "test:pal": { swatches: [{ id: "s0", color: "#101010" }] } }, { revision: 1 });
  const palettesV2 = paletteService({ "test:pal": { swatches: [{ id: "s0", color: "#101010" }] } }, { revision: 2 });
  const keyV1 = resolve(backgroundTarget, { effectiveInput: paletteInput }, { registry, palettes: palettesV1 }).key;
  const keyV2 = resolve(backgroundTarget, { effectiveInput: paletteInput }, { registry, palettes: palettesV2 }).key;
  assert.notEqual(keyV1, keyV2, "a referenced palette revision must change the key");
});

test("asset status is reported without starting any load", () => {
  const { registry } = makeRegistry();
  const assets = assetService({
    "modules/fvtt-journalinator/assets/stylized/cork.svg": {
      status: "ready", width: 512, height: 512
    }
  }, { revision: 4 });

  const result = resolve(backgroundTarget, { background: {} }, { registry, assets });
  assert.deepEqual(result.value.texture.asset, {
    src: "modules/fvtt-journalinator/assets/stylized/cork.svg",
    status: "ready",
    width: 512,
    height: 512
  });
  assert.deepEqual(result.dependencies.assets, [
    { src: "modules/fvtt-journalinator/assets/stylized/cork.svg" }
  ]);
});

test("live background and interface bindings substitute only effective values", () => {
  const registry = createRegistry();
  const background = resolve(backgroundTarget, {
    background: { color: literal("#ffffff"), live: { source: "viewer", role: "canvas" } }
  }, { registry, context: { livePalettes: { viewer: { roles: { canvas: "#123456" } } } } });
  assert.equal(background.value.color, "#123456");
  const fallback = resolve(backgroundTarget, {
    background: { color: literal("#ffffff"), live: { source: "viewer", role: "canvas" } }
  }, { registry, context: { livePalettes: {} } });
  assert.equal(fallback.value.color, "#ffffff");
  assert.ok(fallback.diagnostics.some(entry => entry.code === "live-fallback"));

  const iface = resolve({ kind: "viewer", userId: "user-1" }, {
    interface: {
      mode: "dark",
      roles: { accent: literal("#aa3300"), text: literal("#ffffff") },
      live: { source: "viewer", surfaceRole: "surface", accentRole: "accent" }
    }
  }, { registry, context: { livePalettes: { viewer: { roles: { surface: "#212121", accent: "#ff5533" } } } } });
  assert.equal(iface.value.interface.roles.accent, "#aa3300");
  assert.equal(iface.value.interface.tokens.base, "#212121");
  assert.match(iface.value.interface.tokens.accent, /^#[0-9a-f]{6}$/);
});

test("a failed referenced asset produces a missing-asset diagnostic", () => {
  const { registry } = makeRegistry();
  const assets = assetService({
    "assets/failed.webp": { status: "failed", width: null, height: null, revision: 1 }
  });
  const result = resolve(backgroundTarget, {
    background: { picture: { enabled: true, asset: { src: "assets/failed.webp" } } }
  }, { registry, assets });
  assert.ok(result.diagnostics.some(entry =>
    entry.code === "missing-asset" && entry.id === "assets/failed.webp"));
  assert.equal(result.value.picture.asset.status, "failed");
});

test("disabled picture and material images are not resolved or loaded", () => {
  const { registry } = makeRegistry();
  const requested = [];
  const assets = {
    revision: 1,
    get(src) { requested.push(src); return null; }
  };
  const background = resolve(backgroundTarget, {
    background: {
      picture: { enabled: false, asset: { src: "assets/unused-picture.webp" } },
      frame: { enabled: false, corners: { tl: { src: "assets/unused-corner.webp" } } }
    }
  }, { registry, assets });
  assert.deepEqual(background.value.picture.asset, { src: "assets/unused-picture.webp" },
    "the stored reference survives but is not resolved");
  assert.deepEqual(background.value.frame.corners.tl, { src: "assets/unused-corner.webp" });
  assert.equal(requested.includes("assets/unused-picture.webp"), false,
    "disabled background art is never queried");
  assert.equal(requested.includes("assets/unused-corner.webp"), false);

  const note = resolve({ kind: "note", board: "shared", noteId: "note-1" }, {
    note: {
      material: {
        image: { enabled: false, asset: { src: "assets/unused-note.webp" }, strength: 1 }
      }
    }
  }, { registry, assets });
  assert.deepEqual(note.value.note.material.image.asset, { src: "assets/unused-note.webp" });
  assert.equal(requested.includes("assets/unused-note.webp"), false,
    "disabled note art is never queried");
});

test("auto-renderer ids are definition dependencies even while missing", () => {
  const { registry } = makeRegistry();
  const target = { kind: "note", board: "shared", noteId: "note-1" };
  const settings = { effectiveInput: { note: { autoRenderers: ["ext:later-renderer"] } } };
  const first = resolve(target, settings, { registry });
  assert.ok(first.dependencies.definitions.some(entry =>
    entry.kind === "note-renderer" && entry.id === "ext:later-renderer"),
  "a missing auto renderer stays in the cache dependencies");
  assert.ok(first.diagnostics.some(entry => entry.code === "missing-definition"));

  registry.register({
    schemaVersion: 1, id: "ext:later-renderer", provider: "ext",
    kind: "note-renderer", label: "Later", labelKey: null, preview: null,
    defaults: { sizing: { widths: [220, 300], minHeight: 120, padding: 20 } },
    renderer: { apiVersion: 1, supports: () => true, render: () => ({ html: "", measureKey: "later" }) }
  });
  const second = resolve(target, settings, { registry });
  assert.equal(second.diagnostics.some(entry => entry.code === "missing-definition"), false);
  assert.ok(second.dependencies.definitions.some(entry =>
    entry.kind === "note-renderer" && entry.id === "ext:later-renderer"));
});
