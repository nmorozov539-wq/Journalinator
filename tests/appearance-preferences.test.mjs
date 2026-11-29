import test from "node:test";
import assert from "node:assert/strict";

import { createPreferencesAdapter } from "../scripts/appearance/adapters/preferences.mjs";
import { SETTINGS } from "../scripts/appearance/types.mjs";
import { literalColor } from "../scripts/appearance/schema.mjs";
import { CATEGORY_DEFAULTS } from "../scripts/appearance/defaults.mjs";

const VIEWER = Object.freeze({ kind: "viewer", userId: "u1" });

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function createHarness({ userId = "u1", preferences, library } = {}) {
  const state = {
    preferences: clone(preferences),
    library: clone(library)
  };
  const writes = [];
  let sequence = 0;
  const adapter = createPreferencesAdapter({
    getSetting(name) {
      return clone(name === SETTINGS.preferences ? state.preferences : state.library);
    },
    setSetting(name, value) {
      writes.push(name);
      if (name === SETTINGS.preferences) state.preferences = clone(value);
      else state.library = clone(value);
    },
    currentUserId: () => userId,
    randomID: () => `request-${++sequence}`
  });
  return { adapter, state, writes };
}

function viewerValuesFor(userId = "u1") {
  return {
    version: 1,
    revision: 4,
    values: {
      backgroundMode: "personal",
      personalBackground: { color: literalColor("#102030") }
    },
    lastWrite: { requestId: "existing", actorId: userId }
  };
}

test("viewer read is absent and revision zero without stored data", () => {
  const { adapter } = createHarness();
  const read = adapter.read(VIEWER);
  assert.equal(read.revision, 0);
  assert.equal(read.stored, null);
  assert.deepEqual(read.effectiveInput, {});
  assert.deepEqual(read.diagnostics, []);
});

test("viewer apply writes one current-user envelope with a material revision", async () => {
  const { adapter, state, writes } = createHarness();
  const patch = {
    set: {
      backgroundMode: "personal",
      personalBackground: { color: literalColor("#314a46") }
    },
    unset: []
  };
  const receipt = await adapter.apply({ target: VIEWER, expectedRevision: 0, patch });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.changed, true);
  assert.equal(receipt.revision, 1);
  assert.deepEqual(writes, [SETTINGS.preferences]);
  assert.equal(state.preferences.version, 1);
  const envelope = state.preferences.users.u1;
  assert.equal(envelope.version, 1);
  assert.equal(envelope.revision, 1);
  assert.equal(envelope.values.backgroundMode, "personal");
  assert.deepEqual(envelope.values.personalBackground.color, literalColor("#314a46"));
  assert.equal(envelope.lastWrite.actorId, "u1");

  const read = adapter.read(VIEWER);
  assert.equal(read.revision, 1);
  assert.equal(read.stored.backgroundMode, "personal");
});

test("viewer writes preserve other users and unknown top-level fields", async () => {
  const other = viewerValuesFor("other");
  const { adapter, state } = createHarness({
    preferences: {
      version: 1,
      retained: { note: "keep" },
      users: { other, u1: null }
    }
  });
  const beforeOther = clone(other);
  const receipt = await adapter.apply({
    target: VIEWER,
    expectedRevision: 0,
    patch: { set: { interface: { roles: { accent: literalColor("#dba95a") } } }, unset: [] }
  });
  assert.equal(receipt.ok, true);
  assert.deepEqual(state.preferences.users.other, beforeOther);
  assert.deepEqual(state.preferences.retained, { note: "keep" });
  assert.equal(state.preferences.users.u1.revision, 1);
});

test("viewer revision mismatch rejects without writing", async () => {
  const existing = viewerValuesFor();
  const { adapter, state, writes } = createHarness({
    preferences: { version: 1, users: { u1: existing } }
  });
  const before = clone(state.preferences);
  const receipt = await adapter.apply({
    target: VIEWER,
    expectedRevision: 0,
    patch: { set: { backgroundMode: "follow-shared" }, unset: [] }
  });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error.code, "staleRevision");
  assert.equal(writes.length, 0);
  assert.deepEqual(state.preferences, before);
});

test("unknown user envelope version rejects edits but is preserved byte-for-byte", async () => {
  const unknown = { version: 2, revision: 9, values: { backgroundMode: "personal" }, future: true };
  const { adapter, state, writes } = createHarness({
    preferences: { version: 1, users: { u1: unknown } }
  });
  const before = clone(state.preferences);
  const planned = adapter.plan({
    target: VIEWER,
    expectedRevision: 9,
    patch: { set: { backgroundMode: "follow-shared" }, unset: [] }
  });
  assert.equal(planned.ok, false);
  assert.equal(planned.error.code, "unsupported-version");
  const receipt = await adapter.apply({
    target: VIEWER,
    expectedRevision: 9,
    patch: { set: { backgroundMode: "follow-shared" }, unset: [] }
  });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error.code, "unsupported-version");
  assert.equal(writes.length, 0);
  assert.deepEqual(state.preferences, before);
});

test("unknown preferences root version rejects edits and preserves the setting", async () => {
  const root = { version: 3, users: { u1: viewerValuesFor() }, future: "data" };
  const { adapter, state, writes } = createHarness({ preferences: root });
  const before = clone(state.preferences);
  const receipt = await adapter.apply({
    target: VIEWER,
    expectedRevision: 4,
    patch: { set: { backgroundMode: "follow-shared" }, unset: [] }
  });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error.code, "unsupported-version");
  assert.equal(writes.length, 0);
  assert.deepEqual(state.preferences, before);
});

test("concurrent viewer applies are serialized per adapter instance", async () => {
  const { adapter, state } = createHarness();
  const firstPatch = { set: { backgroundMode: "personal", personalBackground: { color: literalColor("#112211") } }, unset: [] };
  const secondPatch = { set: { interface: { roles: { accent: literalColor("#223322") } } }, unset: [] };
  const receipts = await Promise.all([
    adapter.apply({ target: VIEWER, expectedRevision: 0, patch: firstPatch }),
    adapter.apply({ target: VIEWER, expectedRevision: 0, patch: secondPatch })
  ]);
  assert.equal(receipts.filter(receipt => receipt.ok).length, 1);
  assert.equal(receipts.filter(receipt => receipt.error?.code === "staleRevision").length, 1);
  assert.equal(state.preferences.users.u1.revision, 1);
  assert.equal(state.preferences.users.u1.values.backgroundMode, "personal");
  assert.equal(state.preferences.users.u1.values.interface, undefined);
});

test("empty viewer patch is a no-op without a setting write", async () => {
  const { adapter, writes } = createHarness();
  const receipt = await adapter.apply({
    target: VIEWER,
    expectedRevision: 0,
    patch: { set: {}, unset: [] }
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.changed, false);
  assert.equal(receipt.revision, 0);
  assert.equal(writes.length, 0);
});

test("viewer group writer merges background and interface into one setting write", async () => {
  const { adapter, state, writes } = createHarness();
  const receipt = await adapter.applyGroup({
    key: "viewer:u1",
    aggregate: "viewer",
    targets: [VIEWER],
    writes: [
      {
        target: VIEWER,
        patch: {
          set: { backgroundMode: "personal", personalBackground: { color: literalColor("#445566") } },
          unset: []
        },
        expectedRevision: 0
      },
      {
        target: VIEWER,
        patch: { set: { interface: { roles: { accent: literalColor("#dba95a") } } }, unset: [] },
        expectedRevision: 0
      }
    ]
  }, { requestId: "group-request" });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.changed, true);
  assert.equal(writes.length, 1);
  assert.equal(state.preferences.users.u1.revision, 1);
  assert.equal(state.preferences.users.u1.values.backgroundMode, "personal");
  assert.deepEqual(state.preferences.users.u1.values.interface.roles.accent, literalColor("#dba95a"));
});

test("personal library read exposes only the current user and isolates writes", async () => {
  const other = {
    revision: 8,
    presets: [{ version: 1, id: "user-other:desk", label: "Other", values: {}, unset: [] }],
    palettes: []
  };
  const { adapter, state } = createHarness({
    library: { version: 1, users: { other } }
  });
  const empty = adapter.readLibrary();
  assert.equal(empty.ok, true);
  assert.equal(empty.revision, 0);
  assert.deepEqual(empty.presets, []);
  assert.deepEqual(empty.palettes, []);

  const preset = { version: 1, id: "user-u1:desk", label: "Desk", values: {}, unset: [] };
  const receipt = await adapter.upsertPreset(preset);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.changed, true);
  assert.equal(receipt.revision, 1);
  assert.deepEqual(state.library.users.other, other);
  assert.equal(state.library.users.u1.revision, 1);
  assert.deepEqual(state.library.users.u1.presets, [preset]);

  const updated = { ...preset, label: "Renamed" };
  const second = await adapter.upsertPreset(updated);
  assert.equal(second.ok, true);
  assert.equal(second.revision, 2);
  assert.equal(state.library.users.u1.presets.length, 1);
  assert.equal(state.library.users.u1.presets[0].label, "Renamed");
  assert.deepEqual(state.library.users.other, other);

  const removed = await adapter.removePreset(preset.id);
  assert.equal(removed.ok, true);
  assert.equal(removed.revision, 3);
  assert.deepEqual(state.library.users.u1.presets, []);
  assert.deepEqual(state.library.users.other, other);
});

test("personal library revision conflicts reject without writing", async () => {
  const existing = { revision: 3, presets: [], palettes: [] };
  const { adapter, state, writes } = createHarness({
    library: { version: 1, users: { u1: existing } }
  });
  const before = clone(state.library);
  const receipt = await adapter.upsertPreset(
    { version: 1, id: "user-u1:desk", label: "Desk", values: {}, unset: [] },
    { expectedRevision: 2 }
  );
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error.code, "staleRevision");
  assert.equal(writes.length, 0);
  assert.deepEqual(state.library, before);
});

test("personal library enforces preset count, palette count and 1 MiB bounds", async () => {
  const { adapter, state } = createHarness();

  const tooManyPresets = await adapter.updateLibrary(section => ({
    presets: Array.from({ length: 101 }, (_, index) => ({ id: `p${index}` })),
    palettes: []
  }));
  assert.equal(tooManyPresets.ok, false);
  assert.equal(tooManyPresets.error.code, "invalid");
  assert.equal(state.library, undefined);

  const tooManyPalettes = await adapter.updateLibrary(section => ({
    presets: [],
    palettes: Array.from({ length: 101 }, (_, index) => ({ id: `p${index}` }))
  }));
  assert.equal(tooManyPalettes.ok, false);
  assert.equal(tooManyPalettes.error.code, "invalid");
  assert.equal(state.library, undefined);

  const oversized = await adapter.updateLibrary(() => ({
    presets: [{ id: "big", blob: "x".repeat(1024 * 1024 + 32) }],
    palettes: []
  }));
  assert.equal(oversized.ok, false);
  assert.equal(oversized.error.code, "invalid");
  assert.match(oversized.error.message, /1 MiB/);
  assert.equal(state.library, undefined);

  const hundred = await adapter.updateLibrary(() => ({
    presets: Array.from({ length: 100 }, (_, index) => ({ id: `p${index}` })),
    palettes: Array.from({ length: 100 }, (_, index) => ({ id: `q${index}` }))
  }));
  assert.equal(hundred.ok, true);
  assert.equal(hundred.revision, 1);
  const overflow = await adapter.upsertPreset({ id: "p-overflow" });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.error.code, "invalid");
  assert.equal(state.library.users.u1.revision, 1);
});

test("unknown library root version rejects edits and preserves other users", async () => {
  const root = {
    version: 2,
    users: { u1: { revision: 1, presets: [], palettes: [] }, other: { revision: 7, presets: [], palettes: [] } },
    future: true
  };
  const { adapter, state, writes } = createHarness({ library: root });
  const before = clone(state.library);
  const read = adapter.readLibrary();
  assert.equal(read.ok, false);
  assert.equal(read.unknownVersion, true);
  const receipt = await adapter.upsertPreset({ id: "user-u1:desk" });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error.code, "unsupported-version");
  assert.equal(writes.length, 0);
  assert.deepEqual(state.library, before);
});

test("a retried viewer request replays instead of failing the stale revision", async () => {
  const { adapter, writes } = createHarness();
  const request = {
    target: VIEWER,
    expectedRevision: 0,
    requestId: "retry-1",
    patch: { set: { backgroundMode: "personal" }, unset: [] }
  };
  const first = await adapter.apply(request);
  assert.equal(first.ok, true);
  assert.equal(first.revision, 1);
  const retry = await adapter.apply(request);
  assert.equal(retry.ok, true);
  assert.equal(retry.replayed, true);
  assert.equal(retry.revision, 1);
  assert.equal(writes.length, 1);
});
