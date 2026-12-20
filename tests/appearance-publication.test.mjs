/**
 * Publication regressions for the retirement of automatic scene palettes.
 *
 * Shared-interface publication still works from stored manual/literal colors and
 * saved palette swatches, but never samples scene images, consumes a legacy scene
 * snapshot or writes new scene snapshots.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Hooks, installFoundry, makeUser } from "./fake-foundry.mjs";
import { SETTINGS } from "../scripts/appearance/types.mjs";
import { flush } from "./appearance/fake-images.mjs";

const MODULE_ID = "fvtt-journalinator";
const literal = value => ({ type: "literal", value });

function envelope(interfaceValues, revision = 1) {
  return {
    version: 1,
    revision,
    values: { interface: interfaceValues },
    lastWrite: null
  };
}

async function importRuntime() {
  const runtimeModule = await import("../scripts/appearance/runtime.mjs");
  runtimeModule.disposeAppearanceRuntime();
  return runtimeModule;
}

function trackSettingsWrites(game) {
  const writes = [];
  const originalSet = game.settings.set;
  game.settings.set = async (mod, key, value) => {
    writes.push({ mod, key, value: structuredClone(value) });
    return originalSet(mod, key, value);
  };
  return { writes, restore: () => { game.settings.set = originalSet; } };
}

function configureScene(src) {
  const hadCanvas = Object.hasOwn(globalThis, "canvas");
  const previousCanvas = globalThis.canvas;
  const hadScenes = Object.hasOwn(globalThis.game, "scenes");
  const previousScenes = globalThis.game.scenes;
  const scene = { id: "scene-retired", name: "Retired Map", img: src, backgroundColor: "#112233" };
  globalThis.canvas = { scene };
  globalThis.game.scenes = { active: scene };
  return () => {
    if (hadCanvas) globalThis.canvas = previousCanvas;
    else delete globalThis.canvas;
    if (hadScenes) globalThis.game.scenes = previousScenes;
    else delete globalThis.game.scenes;
  };
}

function recordingImageFactory(loads) {
  return () => {
    const image = { onload: null, onerror: null, crossOrigin: null, decoding: null };
    let src = "";
    Object.defineProperty(image, "src", {
      get: () => src,
      set: value => { src = String(value); loads.push(src); }
    });
    return image;
  };
}

test("startup publishes shared interface from stored manual values without scene extraction", async () => {
  const gm = makeUser("GMPublication0001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  env.settings.set(`${MODULE_ID}.${SETTINGS.sharedInterface}`, envelope({
    mode: "light",
    roles: { base: literal("#445566") }
  }));
  const tracker = trackSettingsWrites(game);
  const imageLoads = [];
  const restoreScene = configureScene("worlds/scene-retired.webp");
  const runtimeModule = await importRuntime();
  try {
    const api = await runtimeModule.startAppearanceRuntime({
      createImage: recordingImageFactory(imageLoads)
    });
    await flush(12);

    assert.equal(imageLoads.some(src => src.includes("worlds/scene-retired.webp")), false,
      "startup must not load scene images");
    const interfaceWrites = tracker.writes.filter(entry => entry.key === SETTINGS.interfaceSnapshot);
    assert.equal(interfaceWrites.length, 1, "startup publishes exactly one shared-interface frame");
    const published = env.settings.get(`${MODULE_ID}.${SETTINGS.interfaceSnapshot}`);
    assert.equal(published.status, "ready");
    assert.equal(published.interface.tokens.base, "#445566");
    assert.equal(tracker.writes.some(entry => entry.key === SETTINGS.sceneSnapshot), false,
      "startup must not publish a scene snapshot");
    assert.equal(env.settings.has(`${MODULE_ID}.${SETTINGS.sceneSnapshot}`), false,
      "no scene snapshot setting is written");
    assert.equal(api.resolve({ target: { kind: "shared-interface" } }).value.tokens.base, "#445566");
  } finally {
    runtimeModule.disposeAppearanceRuntime();
    tracker.restore();
    restoreScene();
  }
});

test("a legacy stored scene snapshot stays untouched and is never consumed", async () => {
  const gm = makeUser("GMPublication0002", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const legacySnapshot = {
    version: 1,
    revision: 7,
    sceneId: "legacy-world",
    sourceKey: "0123456789abcdef",
    publisherId: gm.id,
    authorityEpoch: "epoch-legacy",
    status: "ready",
    palette: {
      version: 1,
      swatches: [{ id: "s0", color: "#112233", weight: 1 }],
      roles: { canvas: "#112233", surface: "#ff00ff", accent: "#00ff00" },
      extractionVersion: 1
    }
  };
  env.settings.set(`${MODULE_ID}.${SETTINGS.sceneSnapshot}`, structuredClone(legacySnapshot));
  env.settings.set(`${MODULE_ID}.${SETTINGS.sharedInterface}`, envelope({
    mode: "dark",
    live: { source: "viewer", surfaceRole: "surface", accentRole: "accent" },
    roles: { base: literal("#13579b") }
  }));
  const tracker = trackSettingsWrites(game);
  const runtimeModule = await importRuntime();
  try {
    const api = await runtimeModule.startAppearanceRuntime({ createImage: () => { throw new Error("no image loads"); } });
    await flush(12);

    assert.deepEqual(env.settings.get(`${MODULE_ID}.${SETTINGS.sceneSnapshot}`), legacySnapshot,
      "the stored legacy snapshot is preserved byte-for-byte");
    assert.equal(tracker.writes.some(entry => entry.key === SETTINGS.sceneSnapshot), false,
      "the legacy snapshot is never rewritten");
    assert.equal(tracker.writes.some(entry => entry.key === SETTINGS.interfaceSnapshot), true,
      "shared interface publication still runs");
    const published = env.settings.get(`${MODULE_ID}.${SETTINGS.interfaceSnapshot}`);
    assert.equal(published.interface.tokens.base, "#13579b",
      "retired live binding falls back to its stored manual color, not the old scene snapshot");
    assert.notEqual(published.interface.tokens.base, "#ff00ff");
    const resolved = api.resolve({ target: { kind: "shared-interface" } });
    assert.equal(resolved.value.tokens.base, "#13579b");
    assert.ok(resolved.diagnostics.some(entry => entry.code === "live-fallback"),
      "the retired live binding reports its stable fallback");

    Hooks.callAll("updateSetting", { key: `${MODULE_ID}.${SETTINGS.sceneSnapshot}` });
    await flush(12);
    assert.deepEqual(env.settings.get(`${MODULE_ID}.${SETTINGS.sceneSnapshot}`), legacySnapshot,
      "a legacy snapshot setting update is ignored and stays preserved");
    assert.equal(tracker.writes.some(entry => entry.key === SETTINGS.sceneSnapshot), false);
  } finally {
    runtimeModule.disposeAppearanceRuntime();
    tracker.restore();
  }
});

test("saved manual palettes resolve and update shared-interface publication with stable fallback", async () => {
  const gm = makeUser("GMPublication0003", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const tracker = trackSettingsWrites(game);
  const imageLoads = [];
  const restoreScene = configureScene("worlds/scene-retired.webp");
  const runtimeModule = await importRuntime();
  try {
    const api = await runtimeModule.startAppearanceRuntime({
      createImage: recordingImageFactory(imageLoads)
    });
    await flush(12);
    const paletteId = `user-${gm.id.toLowerCase()}:publication`;
    const saved = await api.palettes.save({
      id: paletteId,
      label: "Publication",
      palette: {
        version: 1,
        swatches: [{ id: "s0", color: "#2468ac", weight: 1 }],
        roles: { canvas: "#101010", surface: "#202020", accent: "#303030" }
      }
    });
    assert.equal(saved.ok, true);
    const applied = await api.settings.apply({
      target: { kind: "shared-interface" },
      expectedRevision: api.settings.read({ kind: "shared-interface" }).revision,
      patch: {
        set: {
          interface: {
            mode: "dark",
            roles: {
              base: { type: "palette", paletteId, swatchId: "s0", fallback: "#000000" }
            }
          }
        },
        unset: []
      }
    });
    assert.equal(applied.ok, true, applied.error?.message);
    await flush(12);
    assert.equal(env.settings.get(`${MODULE_ID}.${SETTINGS.interfaceSnapshot}`).interface.tokens.base,
      "#2468ac", "the saved swatch resolves for shared publication");

    const updated = await api.palettes.save({
      id: paletteId,
      label: "Publication",
      palette: {
        version: 1,
        swatches: [{ id: "s0", color: "#abcdef", weight: 1 }],
        roles: { canvas: "#101010", surface: "#202020", accent: "#303030" }
      }
    });
    assert.equal(updated.ok, true);
    await flush(12);
    assert.equal(env.settings.get(`${MODULE_ID}.${SETTINGS.interfaceSnapshot}`).interface.tokens.base,
      "#abcdef", "updating the saved swatch republishes the shared interface");

    const removed = await api.palettes.remove(paletteId);
    assert.equal(removed.ok, true);
    await flush(12);
    assert.equal(env.settings.get(`${MODULE_ID}.${SETTINGS.interfaceSnapshot}`).interface.tokens.base,
      "#000000", "removing the palette falls back to the stored swatch fallback");

    assert.equal(imageLoads.some(src => src.includes("worlds/scene-retired.webp")), false,
      "palette library operations never load scene images");
    assert.equal(tracker.writes.some(entry => entry.key === SETTINGS.sceneSnapshot), false,
      "palette library operations never write scene snapshots");
  } finally {
    runtimeModule.disposeAppearanceRuntime();
    tracker.restore();
    restoreScene();
  }
});
