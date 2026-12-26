/**
 * Retirement regressions for automatic scene colour extraction.
 *
 * The legacy scene-palette module and scene-service module are superseded and
 * pending coordinator deletion; production must not import, sample or publish them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hooks, installFoundry, makeUser } from "./fake-foundry.mjs";

const MODULE_ID = "fvtt-journalinator";

async function flush(turns = 12) {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

test("runtime startup and scene hooks never sample scene images or publish scene snapshots", async () => {
  const gm = makeUser("RetiredGM00000001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const scene = {
    id: "scene-retired",
    name: "Map",
    initialLevel: { background: { src: "worlds/map.webp" } },
    backgroundColor: "#112233"
  };
  const hadCanvas = Object.hasOwn(globalThis, "canvas");
  const previousCanvas = globalThis.canvas;
  globalThis.canvas = { scene };
  globalThis.game.scenes = { active: scene };
  globalThis.game.scenes.get = id => (id === scene.id ? scene : null);

  const imageLoads = [];
  const runtimeModule = await import("../scripts/appearance/runtime.mjs");
  runtimeModule.disposeAppearanceRuntime();
  try {
    const api = await runtimeModule.startAppearanceRuntime({
      createImage: () => {
        const image = { onload: null, onerror: null, crossOrigin: null, decoding: null };
        let src = "";
        Object.defineProperty(image, "src", {
          get: () => src,
          set: value => { src = String(value); imageLoads.push(src); }
        });
        return image;
      }
    });
    await flush();
    const runtime = runtimeModule.getAppearanceRuntime();
    const sceneLoads = () => imageLoads.filter(src => src.includes("worlds/map"));

    assert.equal(sceneLoads().length, 0, "startup must not sample the scene image");
    assert.equal(runtime.sceneService, undefined, "no viewer/world extraction service is exposed");
    assert.equal(runtime.publisher, undefined, "no scene snapshot publisher is exposed");
    assert.equal(env.settings.has(`${MODULE_ID}.appearanceSceneSnapshot`), false,
      "startup must not publish a scene snapshot");

    Hooks.callAll("canvasReady", {});
    Hooks.callAll("updateScene", scene, { img: "worlds/map-2.webp" });
    await flush();
    assert.equal(sceneLoads().length, 0, "legacy scene hooks no longer sample scene images");
    assert.equal(env.settings.has(`${MODULE_ID}.appearanceSceneSnapshot`), false,
      "scene hooks must not publish scene snapshots");

    assert.equal(typeof api.palettes.extract, "undefined", "public palette extraction is retired");
    assert.equal(typeof api.palettes.refresh, "undefined", "scene palette refresh is retired");
    assert.deepEqual(api.palettes.status(), {
      viewer: { status: "retired", hasPalette: false },
      world: { status: "retired", hasPalette: false }
    });
  } finally {
    runtimeModule.disposeAppearanceRuntime();
    if (hadCanvas) globalThis.canvas = previousCanvas;
    else delete globalThis.canvas;
  }
});
