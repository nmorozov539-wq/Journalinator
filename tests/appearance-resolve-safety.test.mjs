import { test } from "node:test";
import assert from "node:assert/strict";
import { createAppearanceApi } from "../scripts/appearance/api.mjs";
import { createRegistry } from "../scripts/appearance/registry.mjs";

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
