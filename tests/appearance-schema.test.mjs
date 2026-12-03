/**
 * Stage 1 schema contracts: definition envelopes, primitive values, patches,
 * envelopes, target descriptors and settings bounds. All imports are pure and
 * run without Foundry or the DOM.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyPatchToValues, readEnvelope, validateAssetRef, validateCategoryValues,
  validateColorValue, validateDefinition, validateEnvelopeForWrite, validatePatch,
  validateTarget, validateViewerValues
} from "../scripts/appearance/schema.mjs";
import { LIMITS } from "../scripts/appearance/types.mjs";
import { makeRegistry } from "./appearance/fixtures.mjs";

const definition = (overrides = {}) => ({
  schemaVersion: 1,
  id: "test:swatch-one",
  provider: "test",
  kind: "swatch",
  label: "Swatch",
  labelKey: null,
  preview: null,
  defaults: { color: "#112233" },
  ...overrides
});

const literal = value => ({ type: "literal", value });
const hex = value => ({ type: "literal", value });

function accepted(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.value;
}

function rejected(result, code = "invalid") {
  assert.equal(result.ok, false, "expected rejection");
  assert.equal(result.error.code, code, JSON.stringify(result.error));
  return result.error;
}

test("definition envelope validates id, provider, kind, identity fields and display limits", () => {
  const valid = accepted(validateDefinition(definition()));
  assert.deepEqual(valid, definition());

  for (const id of ["Bad:x", "x:", "1x:y", "a:b c", "a:" + "x".repeat(81), "a".repeat(49) + ":b"]) {
    rejected(validateDefinition(definition({ id, provider: id.split(":")[0] || "a" })));
  }
  rejected(validateDefinition(definition({ provider: "other" })));
  rejected(validateDefinition(definition({ kind: "poster" })));
  rejected(validateDefinition(definition({ schemaVersion: 2 })));
  rejected(validateDefinition(definition({ label: "" })));
  rejected(validateDefinition(definition({ label: "x".repeat(LIMITS.label + 1) })));
  rejected(validateDefinition(definition({ labelKey: "x".repeat(LIMITS.labelKey + 1) })));
  rejected(validateDefinition(definition({
    preview: { asset: { src: "/absolute.png" }, alt: "preview" }
  })));
  rejected(validateDefinition(definition({
    preview: { asset: { src: "assets/x.png" }, alt: "x".repeat(LIMITS.previewAlt + 1) }
  })));
  rejected(validateDefinition(definition({ defaults: null })));
  rejected(validateDefinition(definition({ defaults: { color: "not-a-colour" } })));
});

test("registry rejects duplicate (kind,id) and unknown kinds", () => {
  const { registry } = makeRegistry({ builtins: false });
  registry.register(definition());
  assert.throws(
    () => registry.register(definition({ label: "Second" })),
    error => error.code === "invalid" && /already registered/.test(error.message)
  );
  assert.throws(
    () => registry.register(definition({ id: "test:poster", kind: "poster" })),
    error => error.code === "invalid" && /kind is unknown/.test(error.message)
  );
});

test("patch validation rejects prototype pollution keys and non-plain values", () => {
  rejected(validatePatch(JSON.parse('{"set":{"__proto__":{"polluted":true}}}')));
  rejected(validatePatch(JSON.parse('{"set":{"background":{"__proto__":{"polluted":true}}}}')));
  rejected(validatePatch(JSON.parse('{"set":{"background":{"constructor":{"x":1}}}}')));
  rejected(validatePatch({ unset: ["/background/__proto__/polluted"] }));
  rejected(validatePatch({ set: { background: { value: new Date(0) } } }));
  rejected(validatePatch({ set: { background: { value: Number.NaN } } }));
  rejected(validatePatch({ set: { background: { value: Number.POSITIVE_INFINITY } } }));
  assert.equal(Object.prototype.polluted, undefined);
});

test("ColorValue accepts literal, swatch and palette forms and normalizes hex", () => {
  assert.deepEqual(accepted(validateColorValue(literal("#ABC"))), literal("#aabbcc"));
  assert.deepEqual(accepted(validateColorValue(literal("#123456"))), literal("#123456"));
  rejected(validateColorValue(literal("red")));
  rejected(validateColorValue(literal("rgb(1 2 3)")));
  rejected(validateColorValue({ type: "literal" }));
  rejected(validateColorValue({ type: "css", value: "#fff" }));

  assert.deepEqual(
    accepted(validateColorValue({ type: "swatch", id: "test:red", fallback: "#ABC" })),
    { type: "swatch", id: "test:red", fallback: "#aabbcc" }
  );
  rejected(validateColorValue({ type: "swatch", id: "Bad:id", fallback: "#000" }));
  rejected(validateColorValue({ type: "swatch", id: "test:red", fallback: "red" }));

  assert.deepEqual(
    accepted(validateColorValue({
      type: "palette", paletteId: "test:pal", swatchId: "s0", fallback: "#123"
    })),
    { type: "palette", paletteId: "test:pal", swatchId: "s0", fallback: "#112233" }
  );
  rejected(validateColorValue({ type: "palette", paletteId: "bad", swatchId: "s0", fallback: "#000" }));
  rejected(validateColorValue({ type: "palette", paletteId: "test:pal", swatchId: "0", fallback: "#000" }));
  rejected(validateColorValue({ type: "palette", paletteId: "test:pal", swatchId: "s100", fallback: "#000" }));
});

test("AssetRef accepts safe relative and HTTPS sources and rejects unsafe forms", () => {
  assert.deepEqual(accepted(validateAssetRef({ src: "modules/x/cork.svg" })), { src: "modules/x/cork.svg" });
  assert.deepEqual(
    accepted(validateAssetRef({ src: "https://example.com/images/cork.webp" })),
    { src: "https://example.com/images/cork.webp" }
  );
  assert.deepEqual(accepted(validateAssetRef({ src: "https://example.com/bundled.svg" })),
    { src: "https://example.com/bundled.svg" });
  assert.deepEqual(accepted(validateAssetRef({ src: "modules/x/cork%2Esvg" })),
    { src: "modules/x/cork%2Esvg" }, "an encoded dot inside a filename is not a dot segment");
  assert.deepEqual(accepted(validateAssetRef({ src: "assets/50%20off.png" })),
    { src: "assets/50%20off.png" });
  assert.deepEqual(accepted(validateAssetRef({ src: "assets/caf%C3%A9.png" })),
    { src: "assets/caf%C3%A9.png" });

  for (const src of [
    "/absolute/path.png",
    "//example.com/path.png",
    "\\\\server\\share.png",
    "../secret.png",
    "assets/../secret.png",
    "assets/%2e%2e/secret.png",
    "assets/%2E%2E%2Fsecret.png",
    "assets/%252e%252e/secret.png",
    "assets/%252E%252E%252Fsecret.png",
    "assets%252fsecret.png",
    "assets%255csecret.png",
    "assets/100%25.png",
    "javascript:alert(1)",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "blob:https://example.com/id",
    "file:///etc/passwd",
    "http://example.com/x.png",
    "https://user:password@example.com/x.png",
    "https://user@example.com/x.png",
    "assets/x.png#fragment",
    "assets/x\u0000.png",
    "assets/x.png\u007f",
    "x".repeat(LIMITS.assetSrc + 1)
  ]) {
    rejected(validateAssetRef({ src }));
  }
  rejected(validateAssetRef(null));
  rejected(validateAssetRef({ src: 42 }));
  rejected(validateAssetRef({ src: "   " }));

  // Contract: backslash is never accepted in an asset reference.
  rejected(validateAssetRef({ src: "assets\\image.png" }));
});

test("patch preserves false and null, replaces arrays, resets roots and rejects overlaps", () => {
  const values = {
    background: {
      color: literal("#111111"),
      texture: { enabled: true, scale: 1 },
      picture: { enabled: true }
    },
    note: { autoRenderers: ["test:a", "test:b"] },
    stamp: { definitionId: "test:stamp" }
  };
  const before = JSON.parse(JSON.stringify(values));

  const patch = accepted(validatePatch({
    set: {
      background: { texture: { enabled: false } },
      stamp: { definitionId: null }
    }
  }));
  const next = applyPatchToValues(values, patch);
  assert.deepEqual(next.background.texture, { enabled: false, scale: 1 });
  assert.equal(next.stamp.definitionId, null);
  assert.equal(next.background.picture.enabled, true, "unmentioned values survive");
  assert.deepEqual(values, before, "applyPatchToValues must not mutate its input");

  const arrayPatch = accepted(validatePatch({ set: { note: { autoRenderers: ["test:c"] } } }));
  assert.deepEqual(applyPatchToValues(values, arrayPatch).note.autoRenderers, ["test:c"]);

  const rootReset = accepted(validatePatch({ unset: ["/background"] }));
  assert.equal("background" in applyPatchToValues(values, rootReset), false);

  const unrelatedUnset = accepted(validatePatch({
    set: { stamp: { definitionId: "test:stamp-2" } },
    unset: ["/note/autoRenderers"]
  }));
  const afterUnrelated = applyPatchToValues(values, unrelatedUnset);
  assert.equal("autoRenderers" in afterUnrelated.note, false);
  assert.equal(afterUnrelated.stamp.definitionId, "test:stamp-2");

  for (const overlap of [
    { set: { background: { color: literal("#222222") } }, unset: ["/background/color"] },
    { set: { background: { texture: { enabled: false } } }, unset: ["/background"] },
    { set: { background: {} }, unset: ["/background/texture/enabled"] }
  ]) {
    rejected(validatePatch(overlap));
  }
  rejected(validatePatch({ unset: ["/background", "/background"] }));
  rejected(validatePatch({ unset: ["background"] }));
  rejected(validatePatch({ unset: ["/notes/text"] }));
  rejected(validatePatch({ set: { notes: {} } }));
  rejected(validatePatch({ set: { background: { color: literal("#fff") } }, extra: {} }));
  rejected(validatePatch({ set: [] }));
  rejected(validatePatch({ unset: {} }));
  assert.deepEqual(accepted(validatePatch(null)), { set: {}, unset: [] });
  assert.deepEqual(accepted(validatePatch(undefined)), { set: {}, unset: [] });
});

test("patch allows disjoint set and unset regions under one plain object", () => {
  const patch = validatePatch({
    set: { background: { texture: { enabled: false } } },
    unset: ["/background/picture"]
  });
  assert.equal(patch.ok, true, JSON.stringify(patch.error));
  const next = applyPatchToValues({
    background: { texture: { enabled: true, scale: 1 }, picture: { enabled: true } }
  }, patch.value);
  assert.equal(next.background.texture.enabled, false);
  assert.equal("picture" in next.background, false);
});

test("one patch and one envelope are capped at 32 KiB UTF-8 JSON", () => {
  const tooLarge = "x".repeat(LIMITS.envelopeBytes + 1);
  const bigPatch = rejected(validatePatch({
    set: { background: { color: literal("#000000"), padding: tooLarge } }
  }));
  assert.match(bigPatch.message, /32 KiB/);

  const bigEnvelope = rejected(validateEnvelopeForWrite({
    version: 1,
    revision: 0,
    values: { background: { color: literal("#000000"), padding: tooLarge } },
    lastWrite: null
  }));
  assert.match(bigEnvelope.message, /32 KiB/);

  // A valid patch below the cap is accepted by the size guard; unknown nested
  // setting paths are rejected by the category whitelist.
  accepted(validatePatch({ set: { background: { color: literal("#000000") } } }));
  rejected(validatePatch({
    set: { background: { color: literal("#000000"), padding: "x".repeat(30 * 1024) } }
  }));
});

test("unknown envelope versions survive reads unchanged and reject writes", () => {
  const raw = {
    version: 2,
    revision: 7,
    values: { background: { future: true } },
    lastWrite: { requestId: "r1", actorId: "u1" },
    extra: { nested: ["kept"] }
  };
  const read = readEnvelope(raw);
  assert.equal(read.ok, true);
  assert.equal(read.unknownVersion, true);
  assert.equal(read.absent, false);
  assert.deepEqual(read.envelope, raw);
  assert.notEqual(read.envelope, raw);
  read.envelope.extra.nested.push("mutated");
  assert.deepEqual(raw.extra.nested, ["kept"]);

  rejected(validateEnvelopeForWrite(raw), "unsupported-version");

  const absent = readEnvelope(null);
  assert.equal(absent.ok, true);
  assert.equal(absent.absent, true);
  assert.equal(absent.unknownVersion, false);
  assert.deepEqual(absent.envelope, { version: 1, revision: 0, values: {}, lastWrite: null });

  rejected(readEnvelope({ version: 1, revision: -1, values: {}, lastWrite: null }), "incompatible");
  rejected(readEnvelope({ version: 1, revision: 0, values: [], lastWrite: null }), "incompatible");
  rejected(readEnvelope({ version: 1, revision: 0, values: {}, lastWrite: { requestId: 1 } }), "incompatible");
  rejected(validateEnvelopeForWrite({ version: 1, revision: 0, values: { poster: {} }, lastWrite: null }));
});

test("target descriptors validate viewer, background, note and link/pin identity", () => {
  accepted(validateTarget({ kind: "viewer", userId: "user-1" }, { currentUserId: "user-1" }));
  rejected(validateTarget({ kind: "viewer", userId: "user-1" }, { currentUserId: "user-2" }));
  rejected(validateTarget({ kind: "viewer" }));
  rejected(validateTarget({ kind: "viewer", userId: "user-1", board: "shared" }));

  accepted(validateTarget({ kind: "shared-background" }));
  rejected(validateTarget({ kind: "shared-background", workspaceId: "ws-1" }));
  accepted(validateTarget({ kind: "private-background", workspaceId: "ws-1" }));
  rejected(validateTarget({ kind: "private-background" }));

  accepted(validateTarget({ kind: "note", board: "shared", noteId: "n1" }));
  accepted(validateTarget({ kind: "note", board: "private", workspaceId: "ws-1", noteId: "n1" }));
  rejected(validateTarget({ kind: "note", board: "private", noteId: "n1" }));
  rejected(validateTarget({ kind: "note", board: "shared", workspaceId: "ws-1", noteId: "n1" }));
  rejected(validateTarget({ kind: "note", board: "trash", noteId: "n1" }));
  rejected(validateTarget({ kind: "note", board: "shared" }));

  accepted(validateTarget({ kind: "note-link", board: "shared", noteId: "n1", linkId: "l1" }));
  rejected(validateTarget({ kind: "note-link", board: "shared", noteId: "n1" }));
  accepted(validateTarget({ kind: "pin-link", board: "shared", linkId: "l1" }));
  rejected(validateTarget({ kind: "pin-link", board: "shared" }));
  accepted(validateTarget({ kind: "anchor-pin", board: "shared", noteId: "n1", anchorId: "a1" }));
  rejected(validateTarget({ kind: "anchor-pin", board: "shared", noteId: "n1" }));
  accepted(validateTarget({ kind: "board-pin", board: "private", workspaceId: "ws-1", pinId: "p1" }));
  rejected(validateTarget({ kind: "board-pin", board: "private", pinId: "p1" }));
  rejected(validateTarget({ kind: "stamp" }));
  rejected(validateTarget(null));
});

test("viewer and category target shapes reject unknown keys and categories", () => {
  accepted(validateViewerValues({
    backgroundMode: "personal",
    personalBackground: { color: literal("#112233") },
    interface: { mode: "dark", roles: { base: literal("#000000") } },
    placement: {
      note: { rendererId: "test:renderer" },
      link: { thickness: 2.6 },
      pin: { definitionId: "test:pin" },
      stamp: { enabled: false }
    }
  }));
  rejected(validateViewerValues({ backgroundMode: "auto" }));
  rejected(validateViewerValues({ placement: { poster: {} } }));
  rejected(validateViewerValues({ placement: { link: { thickness: 0.1 } } }));
  rejected(validateViewerValues({ personalBackground: { color: "red" } }));
  rejected(validateViewerValues({ unknown: true }));
  rejected(validateCategoryValues("viewer", {}));
  rejected(validateCategoryValues("poster", {}));
});

test("background settings enforce texture, picture, frame and lighting bounds", () => {
  accepted(validateCategoryValues("background", {
    definitionId: "test:bg",
    color: literal("#112233"),
    live: { source: "viewer", role: "canvas" },
    texture: { enabled: true, definitionId: null, scale: 0.05, strength: 0 },
    picture: {
      enabled: true,
      asset: { src: "assets/picture.webp" },
      mode: "tile",
      scale: 20,
      crop: { x: 0, y: 1 },
      tint: literal("#000000"),
      brightness: 2,
      textureOverlay: true
    },
    frame: {
      enabled: true,
      definitionId: "test:frame",
      cornerOwner: "vertical",
      corners: { tl: null, tr: { src: "assets/corner.png" } }
    },
    lighting: {
      enabled: true,
      vignette: { color: literal("#080400"), strength: 1, start: 0, end: 1 },
      highlight: false
    }
  }));

  for (const value of [
    { texture: { scale: 0.04 } },
    { texture: { scale: 20.1 } },
    { texture: { strength: -0.01 } },
    { texture: { strength: 1.01 } },
    { texture: { unknown: true } },
    { picture: { scale: 0.04 } },
    { picture: { brightness: 2.01 } },
    { picture: { crop: { x: -0.01, y: 0.5 } } },
    { picture: { crop: { x: 0.5, y: 1.01 } } },
    { picture: { mode: "stretch" } },
    { frame: { cornerOwner: "diagonal" } },
    { frame: { edges: { top: { type: "solid", thickness: 257, color: literal("#000000"), asset: null, fit: "fit" } } } },
    { frame: { edges: { top: { type: "solid", thickness: 1, color: literal("#000000"), asset: null, fit: "cover" } } } },
    { frame: { edges: { middle: {} } } },
    { frame: { corners: { center: null } } },
    { lighting: { vignette: { strength: 1.1 } } },
    { lighting: { vignette: { start: 0.5, end: 0.5 } } },
    { lighting: { vignette: { start: 0.8, end: 0.2 } } },
    { live: { source: "scene", role: "canvas" } },
    { live: { source: "viewer", role: "panel" } },
    { live: { source: "viewer", role: "canvas", extra: true } }
  ]) {
    rejected(validateCategoryValues("background", value));
  }
});

test("frame edges accept bounded empty, solid and image definitions", () => {
  const valid = validateCategoryValues("background", {
    frame: {
      edges: {
        top: { type: "solid", thickness: 256, color: literal("#000000"), asset: null, fit: "fit" },
        right: { type: "empty", thickness: 0, color: literal("#000000"), asset: null, fit: "stretch" },
        bottom: { type: "image", thickness: 12, color: literal("#000000"), asset: { src: "assets/edge.png" }, fit: "repeat" }
      }
    }
  });
  assert.equal(valid.ok, true, JSON.stringify(valid.error));
});

test("note settings enforce renderer, array, material and effect bounds", () => {
  const autoIds = Array.from({ length: LIMITS.autoRenderers }, (_, index) => `test:auto-${index}`);
  accepted(validateCategoryValues("note", {
    rendererId: "test:renderer",
    autoRenderers: autoIds,
    material: {
      definitionId: "test:paper",
      color: literal("#ead9b4"),
      texture: { enabled: true, definitionId: null, scale: 1, strength: 1 },
      image: { enabled: true, asset: { src: "assets/image.webp" }, strength: 1 },
      ink: literal("#3c2b19"),
      font: "serif"
    },
    effects: {
      edge: { definitionId: "test:edge", amount: 0.2 },
      tilt: { enabled: true, seed: 0xffffffff, amplitude: 15 },
      shadow: { definitionId: "test:shadow" }
    }
  }));

  for (const value of [
    { rendererId: "not-an-id" },
    { autoRenderers: [...autoIds, "test:auto-extra"] },
    { autoRenderers: ["test:a", "test:a"] },
    { autoRenderers: ["bad"] },
    { material: { font: "comic" } },
    { material: { color: literal("nope") } },
    { material: { texture: { scale: 0.04 } } },
    { material: { image: { strength: 1.1 } } },
    { effects: { edge: { amount: 0.201 } } },
    { effects: { tilt: { seed: -1 } } },
    { effects: { tilt: { seed: 0x100000000 } } },
    { effects: { tilt: { seed: 1.5 } } },
    { effects: { tilt: { amplitude: 15.1 } } },
    { effects: { shadow: { definitionId: "bad" } } },
    { effects: { unknown: {} } }
  ]) {
    rejected(validateCategoryValues("note", value));
  }
});

test("interface, link, pin and stamp settings enforce their bounds", () => {
  accepted(validateCategoryValues("interface", {
    definitionId: "test:interface",
    mode: "light",
    roles: {
      base: literal("#ffffff"), panel: literal("#eeeeee"), raised: literal("#eeeeee"),
      control: literal("#eeeeee"), text: literal("#111111"), mutedText: literal("#333333"),
      border: literal("#999999"), accent: literal("#224466")
    },
    semantic: {
      success: literal("#53936b"), warning: literal("#c79848"),
      danger: literal("#b45b4b"), privateWorkspace: literal("#8b69a5")
    },
    live: { source: "viewer", surfaceRole: "surface", accentRole: "accent" }
  }));
  for (const value of [
    { mode: "auto" },
    { roles: { glow: literal("#ffffff") } },
    { roles: { text: literal("white") } },
    { semantic: { info: literal("#000000") } },
    { live: { source: "world", surfaceRole: "surface", accentRole: "accent" } },
    { live: { source: "viewer", surfaceRole: "panel", accentRole: "accent" } }
  ]) {
    rejected(validateCategoryValues("interface", value));
  }

  accepted(validateCategoryValues("link", { thickness: 0.8, hang: 0, pattern: "interrupted", ends: "loose" }));
  accepted(validateCategoryValues("link", { thickness: 15, hang: 0.25, pattern: "alternating" }));
  for (const value of [
    { thickness: 0.79 }, { thickness: 15.01 }, { hang: -0.01 }, { hang: 0.2501 },
    { pattern: "dotted" }, { ends: "frayed" }, { color: literal("red") }
  ]) {
    rejected(validateCategoryValues("link", value));
  }

  accepted(validateCategoryValues("pin", { definitionId: "test:pin", playerId: null }));
  accepted(validateCategoryValues("pin", { playerId: "user-1" }));
  for (const value of [
    { definitionId: "bad" }, { playerId: 42 }, { playerId: "u".repeat(101) }
  ]) {
    rejected(validateCategoryValues("pin", value));
  }

  accepted(validateCategoryValues("stamp", {
    enabled: true, definitionId: null, ink: literal("#b85347"), size: 8
  }));
  accepted(validateCategoryValues("stamp", { size: 512, definitionId: "test:stamp" }));
  for (const value of [
    { enabled: "yes" }, { definitionId: "bad" }, { ink: literal("red") },
    { size: 7 }, { size: 513 }
  ]) {
    rejected(validateCategoryValues("stamp", value));
  }
});

test("definition defaults enforce their kind-specific limits", () => {
  const def = (kind, defaults) => definition({ kind, defaults, id: `test:${kind}`, provider: "test" });

  accepted(validateDefinition(def("texture", {
    asset: { src: "assets/tile.webp" }, tintable: true,
    tileSize: { width: 16384, height: 1 }, scale: 20, strength: 1
  })));
  rejected(validateDefinition(def("texture", {
    asset: { src: "assets/tile.webp" }, tintable: true,
    tileSize: { width: 16385, height: 1 }, scale: 1, strength: 1
  })));
  rejected(validateDefinition(def("texture", {
    asset: { src: "assets/tile.webp" }, tintable: true,
    tileSize: { width: 1, height: 1 }, scale: 20.1, strength: 1
  })));

  accepted(validateDefinition(def("note-renderer", {
    sizing: { widths: [160, 800], minHeight: 1600, padding: 80 }
  })));
  rejected(validateDefinition(def("note-renderer", {
    sizing: { widths: [300, 220], minHeight: 120, padding: 20 }
  })));
  rejected(validateDefinition(def("note-renderer", {
    sizing: { widths: [159], minHeight: 120, padding: 20 }
  })));

  accepted(validateDefinition(def("note-effect", {
    type: "shadow",
    layers: [{ x: -32, y: 32, blur: 64, spread: -16, opacity: 1, color: "#000000" }]
  })));
  rejected(validateDefinition(def("note-effect", {
    type: "shadow",
    layers: [{ x: -33, y: 0, blur: 4, spread: 0, opacity: 1, color: "#000000" }]
  })));
  rejected(validateDefinition(def("note-effect", { type: "tilt", amplitude: 15.1 })));

  accepted(validateDefinition(def("link-material", {
    base: 16,
    layers: [{ role: "core", widthFactor: 8, opacity: 1, dx: -8, dy: 8, dash: [64], dashOffset: -64, color: "primary" }]
  })));
  rejected(validateDefinition(def("link-material", {
    base: 16.1, layers: []
  })));
  rejected(validateDefinition(def("link-material", {
    base: 1, layers: [{ role: "bad role", widthFactor: 1, opacity: 1, dx: 0, dy: 0, dash: null, color: "primary" }]
  })));

  accepted(validateDefinition(def("pin", {
    size: { width: 256, height: 256 },
    attachment: { x: 0, y: 1 },
    artwork: { type: "builtin", style: "enamel" }
  })));
  rejected(validateDefinition(def("pin", {
    size: { width: 257, height: 20 }, attachment: { x: 0.5, y: 0.5 },
    artwork: { type: "builtin", style: "enamel" }
  })));
  rejected(validateDefinition(def("pin", {
    size: { width: 20, height: 20 }, attachment: { x: 1.1, y: 0.5 },
    artwork: { type: "builtin", style: "enamel" }
  })));

  accepted(validateDefinition(def("stamp", {
    asset: { src: "assets/stamp.webp" }, ink: literal("#b85347"), size: 512
  })));
  rejected(validateDefinition(def("stamp", {
    asset: { src: "assets/stamp.webp" }, ink: literal("#b85347"), size: 513
  })));
  rejected(validateDefinition(def("stamp", {
    asset: { src: "/absolute.webp" }, ink: literal("#b85347"), size: 108
  })));
});

test("patch roots can be restricted for non-category targets", () => {
  accepted(validatePatch({ set: { background: { color: hex("#112233") } } }, { allowedRoots: ["background"] }));
  rejected(validatePatch({ set: { interface: {} } }, { allowedRoots: ["background"] }));
  rejected(validatePatch({ unset: ["/interface"] }, { allowedRoots: ["background"] }));
});

test("AssetRef rejects percent-encoded leading separators", () => {
  for (const src of ["%2Fetc/passwd", "%5C%5Cserver%5Cshare.png", "assets%5Cimage.png"]) {
    rejected(validateAssetRef({ src }));
  }
});

test("unset pointers are whitelisted to real settings paths", () => {
  accepted(validatePatch({ unset: ["/personalBackground/texture/scale"] }, {
    allowedRoots: ["backgroundMode", "personalBackground", "interface", "placement"]
  }));
  for (const pointer of ["/background/notAKey", "/note/material/notAKey", "/background/frame/notAKey"]) {
    rejected(validatePatch({ unset: [pointer] }));
  }
});
