import test from "node:test";
import assert from "node:assert/strict";
import {
  applyDirectSharedBackground, planDirectSharedBackground
} from "../scripts/app/journal-app/appearance-bridge.mjs";
import { createSharedAdapter } from "../scripts/appearance/adapters/shared.mjs";
import { applyDefaultWood, WOOD_DEFAULT_SETTING } from "../scripts/appearance/default-background.mjs";

const GM = "DirectBgGM000001";
const PLAYER = "DirectBgPlayer1";
const TARGET = Object.freeze({ kind: "shared-background" });
const AUTHORIZED = Object.freeze({ isGM: true, isBoundLayoutPage: () => true });

function makeLayoutPage({
  id = "LayoutBg00000001",
  system = { schemaVersion: 2, appearance: null, cards: {}, pins: {}, pinLinks: {} },
  update = null
} = {}) {
  return {
    id,
    type: "fvtt-journalinator.layout",
    system: structuredClone(system),
    updates: [],
    async update(changes) {
      this.updates.push(structuredClone(changes));
      if (update) return update.call(this, changes);
      if (Object.hasOwn(changes, "system.appearance")) {
        this.system = { ...this.system, appearance: structuredClone(changes["system.appearance"]) };
      }
      return this;
    }
  };
}

const colorPatch = value => ({
  set: { background: { color: { type: "literal", value } } },
  unset: []
});

async function quietly(action) {
  const original = console.error;
  console.error = () => {};
  try { return await action(); } finally { console.error = original; }
}

function makeAdapter({
  page = makeLayoutPage(), gm = true, activeGM = false, direct = true,
  writable = true, schema = true, bound = true, missingLayout = false,
  missingBindingPredicate = false
} = {}) {
  let relayed = 0;
  const adapter = createSharedAdapter({
    getLayoutPage: () => (missingLayout ? null : page),
    getNotePage: () => null,
    getTheme: () => null,
    legacyThemeId: () => "stylized",
    requestEditReply: async () => {
      relayed += 1;
      return { type: "appearanceApplied", changed: true, revision: 1, diagnostics: [] };
    },
    currentUserId: () => (gm ? GM : PLAYER),
    isGM: () => gm,
    hasActiveGM: () => activeGM,
    randomID: () => "direct-bg-request",
    isDirectWriteMode: () => direct,
    directModeWritable: () => writable,
    isSharedSchemaCurrent: () => schema,
    ...(missingBindingPredicate
      ? {}
      : { isBoundLayoutPage: candidate => (bound ? candidate === page : false) })
  });
  return { adapter, relayed: () => relayed };
}

test("direct shared background writes only system.appearance and reloads", async () => {
  const page = makeLayoutPage();
  const planned = planDirectSharedBackground({
    ...AUTHORIZED,
    page,
    target: TARGET,
    patch: colorPatch("#102030"),
    expectedRevision: 0,
    actorId: GM,
    requestId: "PlanBg0000001"
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.changed, true);
  assert.equal(planned.revision, 1);
  assert.equal(page.system.appearance, null, "planning never writes");
  assert.deepEqual(page.updates, []);

  const result = await applyDirectSharedBackground(page, {
    ...AUTHORIZED,
    target: TARGET,
    patch: colorPatch("#102030"),
    expectedRevision: 0,
    actorId: GM,
    requestId: "ApplyBg000001"
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.revision, 1);
  assert.deepEqual(page.updates.map(update => Object.keys(update)), [["system.appearance"]]);
  const stored = page.system.appearance;
  assert.equal(stored.version, 1);
  assert.equal(stored.revision, 1);
  assert.equal(stored.values.background.color.value, "#102030");
  assert.equal(stored.lastWrite.requestId, "ApplyBg000001");
  assert.equal(stored.lastWrite.actorId, GM);

  const reloaded = JSON.parse(JSON.stringify(page.system));
  assert.equal(reloaded.appearance.values.background.color.value, "#102030");
});

test("direct shared background fails stale revisions instead of resubmitting", async () => {
  const page = makeLayoutPage({
    system: {
      schemaVersion: 2,
      appearance: {
        version: 1,
        revision: 1,
        values: {
          background: {
            color: { type: "literal", value: "#111111" },
            texture: {
              enabled: true,
              definitionId: "journalinator:texture-cork",
              scale: 1,
              strength: 1
            }
          }
        },
        lastWrite: { requestId: "OtherBg000001", actorId: "OtherUser" }
      },
      cards: {},
      pins: {},
      pinLinks: {}
    }
  });
  const staleRejected = await applyDirectSharedBackground(page, {
    ...AUTHORIZED,
    target: TARGET,
    patch: colorPatch("#222222"),
    expectedRevision: 0,
    actorId: GM,
    requestId: "StaleBg000001"
  });
  assert.equal(staleRejected.ok, false);
  assert.equal(staleRejected.reason, "staleRevision");
  assert.deepEqual(page.updates, []);
  assert.equal(page.system.appearance.revision, 1);
  assert.equal(page.system.appearance.values.background.color.value, "#111111");

  const merged = await applyDirectSharedBackground(page, {
    ...AUTHORIZED,
    target: TARGET,
    patch: colorPatch("#333333"),
    expectedRevision: 1,
    actorId: GM,
    requestId: "RetryBg000001"
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.revision, 2);
  assert.equal(page.system.appearance.values.background.color.value, "#333333");
  assert.equal(page.system.appearance.values.background.texture.enabled, true);
  assert.equal(page.system.appearance.values.background.texture.definitionId,
    "journalinator:texture-cork");

  const invalid = planDirectSharedBackground({
    ...AUTHORIZED,
    page,
    target: TARGET,
    patch: { set: { interface: { mode: "light" } }, unset: [] },
    expectedRevision: 2
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, "invalid");
});

test("direct shared background validates target, GM, binding, schema and persistence", async () => {
  const page = makeLayoutPage();
  assert.equal(planDirectSharedBackground({
    ...AUTHORIZED,
    page,
    target: { kind: "note", board: "shared", noteId: "Note00000000001" },
    patch: colorPatch("#101010")
  }).reason, "invalid");
  assert.equal(planDirectSharedBackground({
    ...AUTHORIZED,
    page: { ...page, type: "fvtt-journalinator.note" },
    target: TARGET,
    patch: colorPatch("#101010")
  }).reason, "invalid");
  assert.equal(planDirectSharedBackground({
    page, target: TARGET, patch: colorPatch("#101010"), isBoundLayoutPage: () => true
  }).reason, "forbidden", "missing positive GM predicate is refused");
  assert.equal(planDirectSharedBackground({
    page, target: TARGET, patch: colorPatch("#101010"), isGM: false,
    isBoundLayoutPage: () => true
  }).reason, "forbidden");
  assert.equal(planDirectSharedBackground({
    page, target: TARGET, patch: colorPatch("#101010"), isGM: true
  }).reason, "forbidden", "missing binding predicate is refused");
  assert.equal(planDirectSharedBackground({
    ...AUTHORIZED, page, target: TARGET, patch: colorPatch("#101010"),
    isBoundLayoutPage: () => false
  }).reason, "forbidden");

  const future = makeLayoutPage({
    system: { schemaVersion: 2, appearance: { version: 99, revision: 2, values: {} } }
  });
  assert.equal(planDirectSharedBackground({
    ...AUTHORIZED,
    page: future, target: TARGET, patch: colorPatch("#101010"), expectedRevision: 2
  }).reason, "unsupported-version");

  const denied = makeLayoutPage({
    update: async function update() { throw new Error("not authorized to update this document"); }
  });
  const forbidden = await quietly(() => applyDirectSharedBackground(denied, {
    ...AUTHORIZED,
    target: TARGET,
    patch: colorPatch("#101010"),
    expectedRevision: 0,
    actorId: GM,
    requestId: "DeniedBg000001"
  }));
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.reason, "forbidden");
  assert.equal(denied.system.appearance, null);

  const uncertainPage = makeLayoutPage({ update: async function update() { return this; } });
  const uncertain = await applyDirectSharedBackground(uncertainPage, {
    ...AUTHORIZED,
    target: TARGET,
    patch: colorPatch("#101010"),
    expectedRevision: 0,
    actorId: GM,
    requestId: "UncertainBg01"
  });
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.reason, "uncertain");
  assert.equal(uncertainPage.system.appearance, null);
});

test("shared adapter directs GM background writes locally without a relay or online GM", async () => {
  const page = makeLayoutPage();
  const { adapter, relayed } = makeAdapter({ page, gm: true, activeGM: false });
  const before = adapter.read(TARGET);
  assert.equal(before.revision, 0);
  assert.equal(before.diagnostics.some(item => item.code === "forbidden"), false);

  const planned = adapter.plan(TARGET, { patch: colorPatch("#101010"), expectedRevision: 0 });
  assert.equal(planned.ok, true, planned.error?.message);

  const first = await adapter.apply(TARGET, {
    patch: colorPatch("#101010"),
    expectedRevision: 0
  });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.revision, 1);
  assert.equal(relayed(), 0, "no relay message is emitted");
  assert.equal(page.system.appearance.values.background.color.value, "#101010");
  assert.deepEqual(page.updates.map(update => Object.keys(update)), [["system.appearance"]]);
  const after = adapter.read(TARGET);
  assert.equal(after.revision, 1);
  assert.equal(after.stored.background.color.value, "#101010");

  const stale = await adapter.apply(TARGET, {
    patch: colorPatch("#303030"),
    expectedRevision: 0
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "staleRevision");
  assert.equal(page.system.appearance.values.background.color.value, "#101010");
  assert.equal(page.updates.length, 1, "stale write is not resubmitted");

  const second = await adapter.apply(TARGET, {
    patch: colorPatch("#202020"),
    expectedRevision: 1
  });
  assert.equal(second.ok, true);
  assert.equal(second.revision, 2);
  assert.equal(page.system.appearance.values.background.color.value, "#202020");
  assert.equal(relayed(), 0);
});

test("shared adapter preserves player, relay, schema, binding and writable denials", async () => {
  const playerNoGmPage = makeLayoutPage();
  const playerNoGm = makeAdapter({ page: playerNoGmPage, gm: false, activeGM: false });
  const noActive = await playerNoGm.adapter.apply(TARGET, {
    patch: colorPatch("#101010"), expectedRevision: 0
  });
  assert.equal(noActive.ok, false);
  assert.equal(noActive.error.code, "no-active-gm");
  assert.equal(playerNoGmPage.updates.length, 0);
  assert.equal(playerNoGm.relayed(), 0);

  const playerPage = makeLayoutPage();
  const player = makeAdapter({ page: playerPage, gm: false, activeGM: true });
  const playerDenied = await player.adapter.apply(TARGET, {
    patch: colorPatch("#101010"), expectedRevision: 0
  });
  assert.equal(playerDenied.ok, false);
  assert.equal(playerDenied.error.code, "forbidden");
  assert.equal(playerPage.updates.length, 0);
  assert.equal(player.relayed(), 0);

  const relayNoGmPage = makeLayoutPage();
  const relayNoGm = makeAdapter({
    page: relayNoGmPage, gm: true, activeGM: false, direct: false
  });
  const relayDenied = await relayNoGm.adapter.apply(TARGET, {
    patch: colorPatch("#101010"), expectedRevision: 0
  });
  assert.equal(relayDenied.ok, false);
  assert.equal(relayDenied.error.code, "no-active-gm");
  assert.equal(relayNoGmPage.updates.length, 0);
  assert.equal(relayNoGm.relayed(), 0);

  const relayPage = makeLayoutPage();
  const relay = makeAdapter({ page: relayPage, gm: true, activeGM: true, direct: false });
  const relayed = await relay.adapter.apply(TARGET, {
    patch: colorPatch("#101010"), expectedRevision: 0
  });
  assert.equal(relayed.ok, true);
  assert.equal(relay.relayed(), 1, "relay mode keeps using the existing GM relay");
  assert.equal(relayPage.updates.length, 0);

  for (const [options, code] of [
    [{ writable: false }, "forbidden"],
    [{ schema: false }, "incompatible"],
    [{ bound: false }, "forbidden"],
    [{ missingBindingPredicate: true }, "forbidden"],
    [{ missingLayout: true }, "missing-target"]
  ]) {
    const blockedPage = makeLayoutPage();
    const blocked = makeAdapter({ page: blockedPage, gm: true, ...options });
    const result = await blocked.adapter.apply(TARGET, {
      patch: colorPatch("#101010"), expectedRevision: 0
    });
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.equal(result.error.code, code, JSON.stringify(options));
    assert.equal(blockedPage.updates.length, 0);
    assert.equal(blocked.relayed(), 0);
  }

  const invalidPage = makeLayoutPage();
  const invalid = makeAdapter({ page: invalidPage, gm: true });
  const rejected = await invalid.adapter.apply(TARGET, {
    patch: { set: { background: { unknownField: true } }, unset: [] },
    expectedRevision: 0
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "invalid");
  assert.equal(invalidPage.updates.length, 0);
});

test("startup default wood write failure stays quiet", async () => {
  const state = new Map([["boardTheme", "stylized"]]);
  const settings = {
    get: (_moduleId, key) => state.get(key),
    set: async (_moduleId, key, value) => state.set(key, value)
  };
  const appearance = {
    definitions: {
      get: () => ({
        id: "journalinator:background-dark-wood",
        defaults: {
          texture: {
            enabled: true,
            definitionId: "journalinator:texture-board-dark-wood",
            scale: 1,
            strength: 1
          }
        }
      })
    },
    settings: {
      read: () => ({ revision: 2, diagnostics: [] }),
      apply: async () => { throw new Error("direct background unavailable"); }
    }
  };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    const result = await applyDefaultWood({
      settings,
      user: { id: "gm", isGM: true },
      activeGM: { id: "gm" },
      appearance
    });
    assert.equal(result, false);
    assert.equal(warnings.length, 0);
    assert.equal(state.get(WOOD_DEFAULT_SETTING), undefined);
  } finally {
    console.warn = originalWarn;
  }
});

test("startup default wood never overwrites an explicitly saved shared background", async () => {
  const state = new Map([["boardTheme", "stylized"]]);
  const settings = {
    get: (_moduleId, key) => state.get(key),
    set: async (_moduleId, key, value) => state.set(key, value)
  };
  let applies = 0;
  const savedBackground = { definitionId: "journalinator:background-cork-photo" };
  const appearance = {
    definitions: { get: () => ({ id: "journalinator:background-dark-wood", defaults: {} }) },
    settings: {
      read: () => ({
        revision: 4,
        stored: { background: savedBackground },
        diagnostics: []
      }),
      apply: async () => { applies += 1; return { ok: true }; }
    }
  };
  assert.equal(await applyDefaultWood({
    settings,
    user: { id: "gm", isGM: true },
    activeGM: { id: "gm" },
    appearance
  }), true);
  assert.equal(applies, 0, "an existing explicit shared background is preserved");
  assert.equal(state.get(WOOD_DEFAULT_SETTING), true);
});
