import { test } from "node:test";
import assert from "node:assert/strict";
import { createAppearanceApi } from "../scripts/appearance/api.mjs";
import { createRegistry } from "../scripts/appearance/registry.mjs";
import { installGeneratedBuiltins } from "../scripts/appearance/builtins.mjs";

function makeApi(adapter) {
  return createAppearanceApi({
    registry: createRegistry(),
    assets: { revision: 0, get: () => null, list: () => [] },
    palettesService: { revision: 0, get: () => null, list: () => [] },
    presetsService: { list: () => [] },
    events: { emit() {}, subscribe() { return () => {}; } },
    adapters: { shared: adapter },
    currentUserId: () => "Player0000000001"
  });
}

const TARGET = { kind: "note", board: "shared", noteId: "note-1" };

test("a throwing appearance read is isolated instead of breaking the card", () => {
  const api = makeApi({
    read() { throw new Error("corrupt workspace"); },
    plan() {},
    apply() {}
  });
  let result;
  assert.doesNotThrow(() => { result = api.resolve({ target: TARGET }); });
  assert.equal(result.value, null);
  assert.equal(result.key, "invalid");
  assert.ok(result.diagnostics.some(item => item.code === "invalid-input"));
});

test("a throwing resolver is isolated and reported as an unavailable appearance", () => {
  const api = makeApi({
    read: () => ({ stored: null, effectiveInput: {}, revision: 0, diagnostics: [] }),
    plan() {},
    apply() {}
  });
  let result;
  assert.doesNotThrow(() => {
    result = api.resolve({ target: TARGET, context: { get broken() { throw new Error("bad context"); } } });
  });
  assert.equal(result.value, null);
  assert.equal(result.key, "invalid");
  assert.ok(result.diagnostics.some(item => item.code === "invalid-input"));
});

test("shared missing or forbidden targets do not resolve to plausible defaults", () => {
  for (const code of ["missing-target", "forbidden"]) {
    const api = makeApi({
      read: () => ({
        stored: null, effectiveInput: {}, revision: 0,
        diagnostics: [{ code, message: `${code} target` }]
      }),
      plan() {},
      apply() {}
    });
    const result = api.resolve({ target: TARGET });
    assert.equal(result.value, null, `${code} has no appearance value`);
    assert.equal(result.key, "unavailable");
    assert.ok(result.diagnostics.some(item => item.code === code));
  }
});

test("disabled appearance assets are not preloaded or refreshed", async () => {
  const preloaded = [];
  const refreshed = [];
  const api = createAppearanceApi({
    registry: createRegistry(),
    assets: {
      revision: 1,
      get: () => null,
      preload: ref => { preloaded.push(ref.src); return Promise.resolve(); },
      refresh: ref => { refreshed.push(ref.src); return Promise.resolve(); }
    },
    palettesService: { revision: 0, get: () => null },
    presetsService: { list: () => [] },
    events: { emit() {}, subscribe() { return () => {}; } },
    adapters: {
      shared: {
        read: () => ({
          stored: null,
          effectiveInput: {
            // `enabled` is omitted: the schema default disables the picture.
            background: { picture: { asset: { src: "assets/unused.webp" } } }
          },
          revision: 0,
          diagnostics: []
        }),
        plan() {},
        apply() {}
      }
    },
    currentUserId: () => "Player0000000001"
  });
  const target = { kind: "shared-background" };
  await api.settings.refreshAssets(target);
  assert.deepEqual(preloaded, []);
  assert.deepEqual(refreshed, []);
});

test("an identical second resolve hits the cache before resolver work", () => {
  const registry = createRegistry();
  installGeneratedBuiltins(registry);
  let assetReads = 0;
  const assets = { revision: 1, get: () => { assetReads += 1; return null; } };
  const api = createAppearanceApi({
    registry,
    assets,
    palettesService: { revision: 0, get: () => null },
    presetsService: { list: () => [] },
    events: { emit() {}, subscribe() { return () => {}; } },
    adapters: {
      shared: {
        read: () => ({ stored: null, effectiveInput: {}, revision: 0, diagnostics: [] }),
        plan() {},
        apply() {}
      }
    },
    currentUserId: () => "Player0000000001"
  });
  const target = { kind: "shared-background" };
  const first = api.resolve({ target });
  const readsAfterFirst = assetReads;
  assert.ok(readsAfterFirst > 0, "the first resolve reads its asset dependencies");
  const second = api.resolve({ target });
  assert.equal(second, first, "the cached object is returned by identity");
  assert.equal(assetReads, readsAfterFirst, "the second resolve performs no resolver work");

  assets.revision += 1;
  const third = api.resolve({ target });
  assert.notEqual(third, first, "an asset revision invalidates the cached result");
  assert.ok(assetReads > readsAfterFirst, "the fresh resolve reads its dependencies again");
});
