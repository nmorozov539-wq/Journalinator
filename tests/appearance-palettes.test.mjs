import test from "node:test";
import assert from "node:assert/strict";

import {
  PALETTE_PROFILE, analyzePalettePixels, copyPalette, createLruCache,
  createPaletteCache, extractPalette
} from "../scripts/appearance/palettes.mjs";
import { buildSourceKey, createSceneService } from "../scripts/appearance/scene-service.mjs";
import { hexToLab } from "../scripts/appearance/color.mjs";
import { buildPixels, createFakeScheduler, deferred, flush, solidPixels } from "./appearance/fake-images.mjs";

const labDistance = (a, b) => {
  const x = hexToLab(a), y = hexToLab(b);
  return Math.hypot(x.L - y.L, x.a - y.a, x.b - y.b);
};

test("palette extraction merges near-duplicate clusters deterministically", () => {
  const pixels = buildPixels([
    [[122, 106, 85], 2300],
    [[123, 107, 86], 1100],
    [[43, 43, 43], 900],
    [[210, 120, 40], 80]
  ]);
  const first = analyzePalettePixels(pixels);
  const second = analyzePalettePixels(pixels);

  assert.deepEqual(second, first);
  assert.equal(first.version, 1);
  assert.equal(first.extractionVersion, 1);
  assert.ok(first.swatches.length > 0 && first.swatches.length <= PALETTE_PROFILE.clusters);
  assert.deepEqual(first.swatches.map(swatch => swatch.id), first.swatches.map((_, index) => `s${index}`));
  assert.ok(first.swatches.every((swatch, index) => index === 0 || first.swatches[index - 1].weight >= swatch.weight));
  const total = first.swatches.reduce((sum, swatch) => sum + swatch.weight, 0);
  assert.ok(Math.abs(total - 1) < 1e-9);
  for (let i = 0; i < first.swatches.length; i += 1) {
    for (let j = i + 1; j < first.swatches.length; j += 1) {
      assert.ok(
        labDistance(first.swatches[i].color, first.swatches[j].color) >= PALETTE_PROFILE.mergeDistance,
        `swatches ${i}/${j} should have merged`
      );
    }
  }
  assert.deepEqual(Object.keys(first.roles), ["canvas", "surface", "accent"]);
  for (const color of Object.values(first.roles)) assert.match(color, /^#[0-9a-f]{6}$/);
  assert.deepEqual(first.source, { sceneId: null, sourceKey: null });
});

test("all-transparent and unparseable buffers return null with diagnostics", () => {
  const transparent = extractPalette(new Uint8ClampedArray(64 * 64 * 4));
  assert.equal(transparent.palette, null);
  assert.equal(transparent.diagnostics.length, 1);
  assert.equal(transparent.diagnostics[0].code, "invalid-input");

  const unparseable = extractPalette("not pixels");
  assert.equal(unparseable.palette, null);
  assert.equal(unparseable.diagnostics[0].code, "invalid-input");

  const partlyTransparent = buildPixels([
    [[255, 0, 0, 255], 2048],
    [[0, 0, 0, 0], 2048]
  ]);
  const extracted = extractPalette(partlyTransparent);
  assert.ok(extracted.palette);
  assert.equal(extracted.palette.swatches.length, 1);
  assert.equal(extracted.palette.swatches[0].color, "#ff0000");
});

test("extractPalette attaches informational source metadata", () => {
  const result = extractPalette(solidPixels(10, 20, 30), {
    source: { sceneId: "scene-a", sourceKey: "key-a" }
  });
  assert.ok(result.palette);
  assert.deepEqual(result.palette.source, { sceneId: "scene-a", sourceKey: "key-a" });
});

test("saved palette copy stays independent after its source scene is removed", () => {
  const live = analyzePalettePixels(solidPixels(90, 120, 60));
  live.source = { sceneId: "scene-live", sourceKey: "raw-key" };
  const saved = copyPalette(live);

  live.swatches[0].color = "#000000";
  live.roles.canvas = "#000000";
  live.source = null;
  delete live.source;

  assert.equal(saved.source.sceneId, "scene-live");
  assert.notEqual(saved.swatches[0].color, "#000000");
  assert.notEqual(saved.roles.canvas, "#000000");
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), saved);
});

test("palette LRU is bounded and in-flight loads are deduplicated", async () => {
  const lru = createLruCache(2);
  lru.set("a", 1);
  lru.set("b", 2);
  lru.get("a");
  lru.set("c", 3);
  assert.equal(lru.has("b"), false);
  assert.deepEqual(lru.keys(), ["a", "c"]);

  const cache = createPaletteCache({ max: 8 });
  let calls = 0;
  const pending = deferred();
  const first = cache.load("scene-a", () => {
    calls += 1;
    return pending.promise;
  });
  const second = cache.load("scene-a", () => {
    calls += 1;
    return "unexpected";
  });
  await flush();
  assert.equal(calls, 1);
  assert.equal(cache.inFlightSize, 1);
  pending.resolve({ marker: "palette" });
  assert.deepEqual(await first, { marker: "palette" });
  assert.deepEqual(await second, { marker: "palette" });
  assert.equal(cache.inFlightSize, 0);
  assert.deepEqual(cache.get("scene-a"), { marker: "palette" });

  calls = 0;
  await cache.load("scene-a", () => { calls += 1; return { refreshed: true }; });
  assert.equal(calls, 0);
  await cache.load("scene-a", () => { calls += 1; return { refreshed: true }; }, { force: true });
  assert.equal(calls, 1);

  for (let i = 0; i < 8; i += 1) {
    cache.set(`extra-${i}`, i);
  }
  assert.equal(cache.size, 8);
  assert.equal(cache.has("scene-a"), false);
});

test("repeated refresh for the same in-flight source shares one loader job", async () => {
  const scheduler = createFakeScheduler();
  let loads = 0;
  const pending = deferred();
  const source = { sceneId: "same", src: "same.png", color: null };
  const service = createSceneService({
    sourceReader: { readViewer: () => source },
    loader: () => {
      loads += 1;
      return pending.promise;
    },
    scheduler
  });

  const first = service.refreshViewer();
  const second = service.refreshViewer();
  await flush();
  assert.equal(loads, 1);
  pending.resolve(solidPixels(20, 40, 60));
  const [, b] = await Promise.all([first, second]);
  assert.equal(b.status, "ready");
  assert.equal(service.getViewerState().status, "ready");
  assert.equal(service.getViewerState().generation, 2);
  service.dispose();
});

test("slow A -> fast B -> slow A completions cannot overwrite the latest A generation", async () => {
  const scheduler = createFakeScheduler();
  const calls = [];
  const loader = source => {
    const job = deferred();
    calls.push({ source, ...job });
    return job.promise;
  };
  const current = { viewer: { sceneId: "A", src: "a.png", color: null } };
  const service = createSceneService({
    sourceReader: { readViewer: () => current.viewer },
    loader,
    scheduler
  });

  const p1 = service.refreshViewer();
  current.viewer = { sceneId: "B", src: "b.png", color: null };
  const p2 = service.refreshViewer();
  current.viewer = { sceneId: "A", src: "a.png", color: null };
  const p3 = service.refreshViewer();

  await flush();
  assert.equal(calls.length, 3);
  calls[0].resolve(solidPixels(255, 0, 0));
  calls[1].resolve(solidPixels(0, 0, 255));
  calls[2].resolve(solidPixels(255, 0, 0));
  await Promise.all([p1, p2, p3]);
  await flush();

  const state = service.getViewerState();
  assert.equal(state.status, "ready");
  assert.equal(state.generation, 3);
  assert.equal(state.palette.source.sceneId, "A");
  assert.equal(state.palette.swatches[0].color, "#ff0000");
  assert.equal(state.sourceKey, buildSourceKey({ sceneId: "A", src: "a.png", color: null }));
  service.dispose();
});

test("an 8s scheduler timeout aborts the loader and falls back to scene colour", async () => {
  const scheduler = createFakeScheduler();
  let signal = null;
  const loader = (_source, options) => {
    signal = options.signal;
    return new Promise(() => {});
  };
  const service = createSceneService({
    sourceReader: {
      readViewer: () => ({ sceneId: "timed", src: "slow.png", color: "#336699" })
    },
    loader,
    scheduler,
    timeoutMs: 8000
  });

  const pending = service.refreshViewer();
  await flush();
  assert.equal(scheduler.pending, 1);
  scheduler.runAll();
  await pending;

  const state = service.getViewerState();
  assert.equal(state.status, "ready");
  assert.ok(state.palette);
  assert.equal(state.palette.source.sceneId, "timed");
  assert.ok(state.diagnostics.some(entry => entry.code === "missing-asset"));
  assert.equal(signal.aborted, true);
  service.dispose();
});

test("terminal image failure without a scene colour yields a fallback state", async () => {
  const scheduler = createFakeScheduler();
  const service = createSceneService({
    sourceReader: {
      readViewer: () => ({ sceneId: "broken", src: "broken.png", color: null })
    },
    loader: async () => { throw new Error("unavailable"); },
    scheduler
  });

  const state = await service.refreshViewer();
  assert.equal(state.status, "fallback");
  assert.equal(state.palette, null);
  assert.ok(state.diagnostics.some(entry => entry.code === "missing-asset"));
  assert.ok(state.diagnostics.some(entry => entry.code === "invalid-input"));
  service.dispose();
});

test("completed palettes are reused; explicit refresh retries", async () => {
  const scheduler = createFakeScheduler();
  let loads = 0;
  const source = { sceneId: "cached", src: "cached.png", color: null };
  const service = createSceneService({
    sourceReader: { readViewer: () => source },
    loader: async () => {
      loads += 1;
      return solidPixels(40, 80, 120);
    },
    scheduler
  });

  const first = await service.refreshViewer();
  const second = await service.refreshViewer();
  assert.equal(loads, 1);
  assert.equal(first.palette.source.sceneId, "cached");
  assert.deepEqual(second.palette.swatches, first.palette.swatches);

  await service.refreshViewer({ force: true });
  assert.equal(loads, 2);
  service.dispose();
});
