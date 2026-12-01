/**
 * Stage 0 runtime contracts for the shared-interface target, active-GM
 * publication, follower resolution, no-GM retention and permission denial.
 *
 * This suite is offline: fake Foundry settings/hooks only, no images, network
 * or timers (publication is flushed through microtasks).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { Hooks, installFoundry, makeUser } from "./fake-foundry.mjs";
import { SETTINGS } from "../scripts/appearance/types.mjs";
import { CORE_TOKENS } from "../scripts/appearance/interface.mjs";
import { resolveAppearance } from "../scripts/appearance/resolve.mjs";
import { hashInterfaceKey } from "../scripts/appearance/shared-interface.mjs";
import { createSharedInterfaceAdapter } from "../scripts/appearance/adapters/shared-interface.mjs";
import {
  disposeAppearanceRuntime, getAppearanceRuntime, installAppearanceRuntime, startAppearanceRuntime
} from "../scripts/appearance/runtime.mjs";
import { makeRegistry } from "./appearance/fixtures.mjs";

const MODULE_ID = "fvtt-journalinator";
const sharedInterfaceTarget = { kind: "shared-interface" };
const literal = value => ({ type: "literal", value });

const { registry: interfaceFixtureRegistry } = makeRegistry();
const INTERFACE_ROLES = ["base", "panel", "raised", "control", "text", "mutedText", "border", "accent"];
const OLD_INTERFACE_TOKEN_KEYS = [
  "base", "panel", "raised", "control", "text", "mutedText", "border", "accent",
  "onBase", "onPanel", "onRaised", "onControl", "onAccent"
];

/**
 * Builds a genuinely complete resolved interface from the real pure resolver,
 * so fixtures match the hardened snapshot contract instead of a hand-written
 * subset.
 */
function resolvedInterface({ definitionId = "journalinator:interface-stylized", mode = "dark", color = "#101010" } = {}) {
  const resolved = resolveAppearance({
    target: { kind: "shared-interface" },
    settings: {
      effectiveInput: {
        interface: {
          definitionId,
          mode,
          roles: Object.fromEntries(INTERFACE_ROLES.map(role => [role, literal(color)]))
        }
      }
    },
    registry: interfaceFixtureRegistry
  });
  return JSON.parse(JSON.stringify(resolved.value));
}

/** A ready snapshot with metadata the hardened reader accepts. */
function readySnapshot({
  interface: value = resolvedInterface(),
  revision = 2,
  publisherId = "gm-fixture",
  authorityEpoch = null,
  interfaceKey = hashInterfaceKey("fixture-key")
} = {}) {
  return {
    version: 1,
    revision,
    source: { kind: "shared-interface" },
    publisherId,
    authorityEpoch,
    status: "ready",
    interface: value,
    interfaceKey
  };
}

/** Flushes the adapter onChanged -> publisher promise chain without timers. */
async function flush() {
  for (let turn = 0; turn < 80; turn += 1) await Promise.resolve();
}

function setting(env, name) {
  return env.settings.get(`${MODULE_ID}.${name}`);
}

function setSetting(env, name, value) {
  env.settings.set(`${MODULE_ID}.${name}`, structuredClone(value));
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

test.afterEach(() => {
  disposeAppearanceRuntime();
});

test("active GM writes the shared interface envelope and publishes a ready, monotonic snapshot", async () => {
  const gm = makeUser("GMShared000000001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();

  // begin() publishes the initial resolved interface (built-in defaults).
  const initial = setting(env, SETTINGS.interfaceSnapshot);
  assert.ok(initial, "initial publication exists only after begin()");
  assert.equal(initial.version, 1);
  assert.equal(initial.revision, 1);
  assert.deepEqual(initial.source, { kind: "shared-interface" });
  assert.equal(initial.publisherId, gm.id);
  assert.equal(initial.status, "ready");
  assert.equal(typeof initial.interface.definitionId, "string");
  assert.equal(typeof initial.interface.tokens.base, "string");

  const plan = api.settings.plan({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(plan.ok, true, plan.error?.message);
  assert.equal(plan.target.kind, "shared-interface");
  assert.equal(plan.aggregateKey, "shared-interface");
  assert.equal(plan.expectedRevision, 0);
  assert.equal(plan.noop, false);
  assert.ok(Array.isArray(plan.changes));
  assert.ok(Array.isArray(plan.diagnostics));

  const applied = await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { mode: "light", roles: { base: literal("#123456") } } }, unset: [] }
  });
  assert.equal(applied.ok, true, applied.error?.message);
  assert.equal(applied.changed, true);
  assert.equal(applied.revision, 1);
  assert.equal(applied.target.kind, "shared-interface");
  assert.equal(typeof applied.requestId, "string");
  await flush();

  const envelope = setting(env, SETTINGS.sharedInterface);
  assert.ok(envelope, "the world envelope is written");
  assert.equal(envelope.revision, 1);
  assert.deepEqual(envelope.values.interface, {
    mode: "light",
    roles: { base: literal("#123456") }
  });

  const published = setting(env, SETTINGS.interfaceSnapshot);
  assert.ok(published.revision > initial.revision, "publication revision is monotonic");
  assert.equal(published.publisherId, gm.id);
  assert.equal(published.status, "ready");
  assert.equal(published.version, 1);
  assert.equal(published.interface.mode, "light");
  assert.equal(published.interface.roles.base, "#123456");
  assert.equal(typeof published.interface.tokens.base, "string");

  const second = await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 1,
    patch: { set: { interface: { mode: "dark" } }, unset: [] }
  });
  assert.equal(second.ok, true, second.error?.message);
  assert.equal(second.revision, 2);
  await flush();

  const republished = setting(env, SETTINGS.interfaceSnapshot);
  assert.ok(republished.revision > published.revision);
  assert.equal(republished.interface.mode, "dark");
  assert.equal(republished.interface.roles.base, "#123456", "an update preserves untouched roles");
});

test("a player cannot plan or apply the shared interface and nothing is written", async () => {
  const gm = makeUser("GMPlayerDeny000001", { isGM: true });
  const player = makeUser("PlayerDenied000001");
  const env = installFoundry({ user: player, users: [gm, player] });
  const api = await startAppearanceRuntime();

  assert.equal(env.settings.has(`${MODULE_ID}.${SETTINGS.sharedInterface}`), false);
  assert.equal(env.settings.has(`${MODULE_ID}.${SETTINGS.interfaceSnapshot}`), false);

  const plan = api.settings.plan({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.error.code, "forbidden");

  const applied = await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.changed, false);
  assert.equal(applied.error.code, "forbidden");

  assert.equal(env.settings.has(`${MODULE_ID}.${SETTINGS.sharedInterface}`), false);
  assert.equal(env.settings.has(`${MODULE_ID}.${SETTINGS.interfaceSnapshot}`), false);
});

test("a GM that is not the active GM is forbidden and cannot rewrite the envelope or snapshot", async () => {
  const activeGM = makeUser("GMActive0000000001", { isGM: true });
  const otherGM = makeUser("GMOther00000000001", { isGM: true });
  const env = installFoundry({ user: otherGM, users: [activeGM, otherGM] });

  const envelope = {
    version: 1,
    revision: 3,
    values: { interface: { mode: "dark", roles: { base: literal("#222222") } } },
    lastWrite: { requestId: "prior", actorId: activeGM.id }
  };
  const snapshot = readySnapshot({
    revision: 7,
    publisherId: activeGM.id,
    authorityEpoch: 4,
    interface: resolvedInterface({ color: "#222222" }),
    interfaceKey: hashInterfaceKey("prior-key")
  });
  setSetting(env, SETTINGS.sharedInterface, envelope);
  setSetting(env, SETTINGS.interfaceSnapshot, snapshot);

  const api = await startAppearanceRuntime();

  const plan = api.settings.plan({
    target: sharedInterfaceTarget,
    expectedRevision: 3,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.error.code, "forbidden");
  assert.match(plan.error.message, /active GM/);

  const applied = await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 3,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.changed, false);
  assert.equal(applied.error.code, "forbidden");

  assert.deepEqual(setting(env, SETTINGS.sharedInterface), envelope);
  assert.deepEqual(setting(env, SETTINGS.interfaceSnapshot), snapshot);
});

test("a stale expectedRevision rejects with staleRevision and writes nothing", async () => {
  const gm = makeUser("GMStale00000000001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();
  const before = clone(setting(env, SETTINGS.interfaceSnapshot));

  const applied = await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 5,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.changed, false);
  assert.equal(applied.error.code, "staleRevision");
  assert.equal(env.settings.has(`${MODULE_ID}.${SETTINGS.sharedInterface}`), false);
  assert.deepEqual(setting(env, SETTINGS.interfaceSnapshot), before);
});

test("a follower resolves the published interface instead of the personal interface", async () => {
  const gm = makeUser("GMFollow0000000001", { isGM: true });
  const player = makeUser("PlayerFollow000001");
  const env = installFoundry({ user: gm, users: [gm, player] });

  const gmApi = await startAppearanceRuntime();
  const applied = await gmApi.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: {
      set: { interface: { mode: "light", roles: { base: literal("#0a0b0c") } } },
      unset: []
    }
  });
  assert.equal(applied.ok, true, applied.error?.message);
  await flush();
  const published = clone(setting(env, SETTINGS.interfaceSnapshot));
  assert.equal(published.interface.roles.base, "#0a0b0c");

  disposeAppearanceRuntime();
  game.user = player;
  const playerApi = await startAppearanceRuntime();
  const viewerTarget = { kind: "viewer", userId: player.id };
  const personal = await playerApi.settings.apply({
    target: viewerTarget,
    expectedRevision: 0,
    patch: {
      set: {
        followGM: true,
        interface: { mode: "dark", roles: { base: literal("#fefefe") } }
      },
      unset: []
    }
  });
  assert.equal(personal.ok, true, personal.error?.message);

  const resolved = playerApi.resolve({ target: viewerTarget });
  assert.deepEqual(resolved.value.interface, published.interface);
  assert.notEqual(resolved.value.interface.roles.base, "#fefefe");
  assert.ok(!resolved.diagnostics.some(diagnostic => diagnostic.code === "live-fallback"));
});

test("the last persisted snapshot survives when no GM is active", async () => {
  const gm = makeUser("GMRetain0000000001", { isGM: true });
  const player = makeUser("PlayerRetain000001");
  const env = installFoundry({ user: gm, users: [gm, player] });

  const gmApi = await startAppearanceRuntime();
  await gmApi.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: {
      set: { interface: { mode: "light", roles: { base: literal("#334455") } } },
      unset: []
    }
  });
  await flush();
  const published = clone(setting(env, SETTINGS.interfaceSnapshot));
  assert.equal(published.interface.roles.base, "#334455");

  disposeAppearanceRuntime();
  gm.active = false;
  assert.equal(game.users.activeGM, null);
  game.user = player;
  const playerApi = await startAppearanceRuntime();

  const viewerTarget = { kind: "viewer", userId: player.id };
  await playerApi.settings.apply({
    target: viewerTarget,
    expectedRevision: 0,
    patch: { set: { followGM: true }, unset: [] }
  });

  const resolved = playerApi.resolve({ target: viewerTarget });
  assert.deepEqual(resolved.value.interface, published.interface);
  assert.deepEqual(setting(env, SETTINGS.interfaceSnapshot), published,
    "a follower must never clear the durable snapshot");
});

test("following without a snapshot falls back with a live-fallback diagnostic, not the personal interface", async () => {
  const player = makeUser("PlayerNoSnap0000001");
  const env = installFoundry({ user: player, users: [player] });
  const api = await startAppearanceRuntime();
  assert.equal(env.settings.has(`${MODULE_ID}.${SETTINGS.interfaceSnapshot}`), false);

  const viewerTarget = { kind: "viewer", userId: player.id };
  const personal = await api.settings.apply({
    target: viewerTarget,
    expectedRevision: 0,
    patch: {
      set: { followGM: true, interface: { mode: "dark", roles: { base: literal("#010203") } } },
      unset: []
    }
  });
  assert.equal(personal.ok, true, personal.error?.message);

  const fallback = api.resolve({ target: { kind: "shared-interface" } });
  const resolved = api.resolve({ target: viewerTarget });
  assert.deepEqual(resolved.value.interface, fallback.value);
  assert.notEqual(resolved.value.interface.roles.base, "#010203",
    "a follower must not silently use the personal interface");
  assert.ok(resolved.diagnostics.some(diagnostic =>
    diagnostic.code === "live-fallback" && diagnostic.path === "/interface"));
});

test("an unpublished shared envelope never reaches a follower before publication", async () => {
  const gm = makeUser("GMUnpublished00001", { isGM: true });
  const player = makeUser("PlayerUnpub0000001");
  const env = installFoundry({ user: player, users: [gm, player] });

  setSetting(env, SETTINGS.sharedInterface, {
    version: 1,
    revision: 9,
    values: { interface: { mode: "light", roles: { base: literal("#aa00aa") } } },
    lastWrite: null
  });
  setSetting(env, SETTINGS.interfaceSnapshot, readySnapshot({
    revision: 2,
    publisherId: gm.id,
    interface: resolvedInterface({ color: "#101010" }),
    interfaceKey: hashInterfaceKey("published-key")
  }));

  const api = await startAppearanceRuntime();
  const viewerTarget = { kind: "viewer", userId: player.id };
  await api.settings.apply({
    target: viewerTarget,
    expectedRevision: 0,
    patch: { set: { followGM: true }, unset: [] }
  });

  const resolved = api.resolve({ target: viewerTarget });
  assert.equal(resolved.value.interface.tokens.base, "#101010");
  assert.notEqual(resolved.value.interface.roles.base, "#aa00aa");
});

test("the published snapshot contains only shared publication fields and no personal values or source URLs", async () => {
  const gm = makeUser("GMPrivacy000000001", { isGM: true });
  const player = makeUser("PlayerPrivacy000001");
  const env = installFoundry({ user: gm, users: [gm, player] });

  // A retained personal follow preference must never be copied into the snapshot.
  setSetting(env, SETTINGS.preferences, {
    version: 1,
    users: {
      [player.id]: {
        version: 1,
        revision: 1,
        values: {
          followGM: true,
          interface: { mode: "dark", roles: { base: literal("#dd00ee") } }
        },
        lastWrite: null
      }
    }
  });

  const api = await startAppearanceRuntime();
  await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: {
      set: { interface: { mode: "light", roles: { base: literal("#123456") } } },
      unset: []
    }
  });
  await flush();

  const snapshot = setting(env, SETTINGS.interfaceSnapshot);
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "authorityEpoch", "interface", "interfaceKey", "publisherId",
    "revision", "source", "status", "version"
  ]);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(player.id), false, "no viewer identity");
  assert.equal(serialized.includes("#dd00ee"), false, "no personal interface values");
  assert.equal(serialized.includes("https://"), false, "no source URLs");
  assert.equal(serialized.includes("\"src\""), false, "no asset sources");
});

test("the adapter replays the latest request id, skips no-op writes and reports storage failure", async () => {
  let envelope = null;
  let writes = 0;
  let changes = 0;
  let sequence = 0;
  const deps = {
    readEnvelope: () => envelope,
    writeEnvelope: async value => { writes += 1; envelope = structuredClone(value); },
    currentUserId: () => "gm-1",
    isGM: () => true,
    hasActiveGM: () => true,
    isActiveGM: () => true,
    randomID: () => `req-${++sequence}`,
    onChanged: () => { changes += 1; }
  };
  const adapter = createSharedInterfaceAdapter(deps);

  const first = await adapter.apply(sharedInterfaceTarget, {
    expectedRevision: 0,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.revision, 1);
  assert.equal(writes, 1);
  assert.equal(changes, 1);

  const replay = await adapter.apply(sharedInterfaceTarget, {
    expectedRevision: 0,
    requestId: first.requestId,
    patch: { set: { interface: { mode: "dark" } }, unset: [] }
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.changed, false);
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 1);
  assert.equal(writes, 1);
  assert.equal(changes, 1);

  const noop = await adapter.apply(sharedInterfaceTarget, {
    expectedRevision: 1,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(noop.ok, true);
  assert.equal(noop.changed, false);
  assert.equal(noop.revision, 1);
  assert.equal(writes, 1);
  assert.equal(changes, 1);

  const failing = createSharedInterfaceAdapter({
    ...deps,
    writeEnvelope: async () => { throw new Error("disk full"); }
  });
  const failed = await failing.apply(sharedInterfaceTarget, {
    expectedRevision: 1,
    patch: { set: { interface: { mode: "dark" } }, unset: [] }
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.changed, false);
  assert.equal(failed.revision, 1);
  assert.equal(failed.error.code, "storage-failed");
});

test("the runtime remaps only the shared-interface target to the new adapter", async () => {
  const gm = makeUser("GMRouting000000001", { isGM: true });
  installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();

  const read = api.settings.read(sharedInterfaceTarget);
  assert.equal(read.revision, 0, "a fresh world has no shared interface envelope");

  const invalid = api.settings.plan({
    target: { kind: "shared-interface", workspaceId: "not-allowed" },
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "invalid");
});

test("an interface preset targets the shared interface, keeps viewer mapping and rejects unrelated targets", async () => {
  const gm = makeUser("GMPresetShared000001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();

  // Pre-existing stored values prove the preset's unset pointer is remapped to
  // the shared-interface root rather than a viewer placement path.
  setSetting(env, SETTINGS.sharedInterface, {
    version: 1,
    revision: 0,
    values: { interface: { semantic: { danger: literal("#aa0000") } } },
    lastWrite: null
  });

  const preset = {
    version: 1,
    id: "test:interface-look",
    label: "Interface look",
    values: { interface: { mode: "light", roles: { base: literal("#13579b") } } },
    unset: ["/interface/semantic/danger"]
  };
  await api.presets.register(preset);

  const applied = await api.presets.apply({
    id: preset.id,
    destinations: { interface: { target: { kind: "shared-interface" } } }
  });
  assert.equal(applied.ok, true, applied.error?.message);
  assert.equal(applied.applied.length, 1);
  assert.equal(applied.applied[0].aggregate, "shared-interface");
  assert.equal(applied.applied[0].key, "shared-interface");
  await flush();

  const envelope = setting(env, SETTINGS.sharedInterface);
  assert.ok(envelope, "the shared interface envelope is written");
  assert.equal(envelope.revision, 1);
  assert.equal(envelope.values.interface.mode, "light");
  assert.deepEqual(envelope.values.interface.roles.base, literal("#13579b"));
  assert.equal(Object.hasOwn(envelope.values.interface.semantic, "danger"), false,
    "the preset unset pointer is applied to the shared-interface root");

  const published = setting(env, SETTINGS.interfaceSnapshot);
  assert.equal(published.status, "ready");
  assert.equal(published.interface.mode, "light");
  assert.equal(published.interface.roles.base, "#13579b");

  // The same preset targets a viewer's personal interface with no placement flag.
  const viewerTarget = { kind: "viewer", userId: gm.id };
  const personal = await api.presets.apply({
    id: preset.id,
    destinations: { interface: { target: viewerTarget } }
  });
  assert.equal(personal.ok, true, personal.error?.message);
  assert.equal(personal.applied.length, 1);
  assert.equal(personal.applied[0].aggregate, "viewer");

  const viewerRead = api.settings.read(viewerTarget);
  assert.equal(viewerRead.stored.interface.mode, "light");
  assert.deepEqual(viewerRead.stored.interface.roles.base, literal("#13579b"));
  assert.equal(Object.hasOwn(viewerRead.stored, "placement"), false);

  const before = [...env.settings.entries()].map(([key, value]) => [key, structuredClone(value)]);
  const rejected = await api.presets.apply({
    id: preset.id,
    destinations: { interface: { target: { kind: "shared-background" } } }
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, "invalid");
  assert.equal(rejected.applied.length, 0);
  assert.equal(rejected.failed.length, 0);
  assert.deepEqual(
    [...env.settings.entries()].map(([key, value]) => [key, structuredClone(value)]),
    before,
    "an incompatible preset destination performs no writes"
  );
});

test("a corrupt or unreadable shared-interface read does not replace the last good snapshot", async () => {
  const gm = makeUser("GMRetainLast0000001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();

  await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { mode: "light", roles: { base: literal("#224466") } } }, unset: [] }
  });
  await flush();
  const before = clone(setting(env, SETTINGS.interfaceSnapshot));
  assert.equal(before.status, "ready");
  assert.equal(before.interface.roles.base, "#224466");

  setSetting(env, SETTINGS.sharedInterface, { version: 1, values: null });
  Hooks.callAll("updateSetting", { key: `${MODULE_ID}.${SETTINGS.sharedInterface}` });
  await flush();
  assert.deepEqual(setting(env, SETTINGS.interfaceSnapshot), before,
    "a corrupt envelope must not overwrite the last good snapshot");

  // A readable change that would otherwise publish.
  setSetting(env, SETTINGS.sharedInterface, {
    version: 1,
    revision: 1,
    values: { interface: { mode: "light", roles: { base: literal("#557799") } } },
    lastWrite: null
  });
  const originalGet = game.settings.get;
  game.settings.get = (mod, key) => {
    if (mod === MODULE_ID && key === SETTINGS.sharedInterface) throw new Error("read boom");
    return originalGet(mod, key);
  };
  try {
    Hooks.callAll("updateSetting", { key: `${MODULE_ID}.${SETTINGS.sharedInterface}` });
    await flush();
    assert.deepEqual(setting(env, SETTINGS.interfaceSnapshot), before,
      "a throwing envelope read must not overwrite the last good snapshot");
  } finally {
    game.settings.get = originalGet;
  }
});

test("a missing interface definition retains the last snapshot and republishes when it returns", async () => {
  const gm = makeUser("GMMissingDef00000001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();

  const definition = color => ({
    schemaVersion: 1,
    id: "runtime-test:shared-interface",
    provider: "runtime-test",
    kind: "interface",
    label: "Runtime shared interface",
    labelKey: null,
    preview: null,
    defaults: { mode: "light", roles: { base: literal(color) } }
  });

  api.definitions.register(definition("#abcdef"));
  const applied = await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { definitionId: "runtime-test:shared-interface" } }, unset: [] }
  });
  assert.equal(applied.ok, true, applied.error?.message);
  await flush();
  const retained = clone(setting(env, SETTINGS.interfaceSnapshot));
  assert.equal(retained.interface.definitionId, "runtime-test:shared-interface");
  assert.equal(retained.interface.roles.base, "#abcdef");

  assert.equal(api.definitions.unregister("interface", "runtime-test:shared-interface"), true);
  Hooks.callAll("updateSetting", { key: `${MODULE_ID}.${SETTINGS.preferences}` });
  await flush();
  assert.deepEqual(setting(env, SETTINGS.interfaceSnapshot), retained,
    "an unresolved interface definition keeps the last good snapshot");

  api.definitions.register(definition("#fedcba"));
  await flush();
  const republished = setting(env, SETTINGS.interfaceSnapshot);
  assert.ok(republished.revision > retained.revision, "re-registering republishes");
  assert.equal(republished.interface.definitionId, "runtime-test:shared-interface");
  assert.equal(republished.interface.roles.base, "#fedcba");
});

test("a malformed ready snapshot resolves as a diagnosed fallback instead of a partial interface", async () => {
  const player = makeUser("PlayerMalformed00001");
  const env = installFoundry({ user: player, users: [player] });
  const malformed = resolvedInterface({ color: "#101010" });
  malformed.roles = { base: "#101010" };
  setSetting(env, SETTINGS.interfaceSnapshot, readySnapshot({
    revision: 4,
    publisherId: "gm-1",
    interface: malformed,
    interfaceKey: hashInterfaceKey("malformed")
  }));

  const api = await startAppearanceRuntime();
  const viewerTarget = { kind: "viewer", userId: player.id };
  await api.settings.apply({
    target: viewerTarget,
    expectedRevision: 0,
    patch: { set: { followGM: true }, unset: [] }
  });

  const resolved = api.resolve({ target: viewerTarget });
  assert.equal(resolved.value.interface.definitionId, "journalinator:interface-stylized");
  assert.equal(Object.keys(resolved.value.interface.roles).length, INTERFACE_ROLES.length);
  assert.ok(CORE_TOKENS.every(key => /^#[0-9a-f]{6}$/.test(resolved.value.interface.tokens[key])),
    "the fallback carries complete core tokens");
  assert.ok(resolved.diagnostics.some(diagnostic =>
    diagnostic.code === "invalid-input" && diagnostic.path === "/interface"));
  assert.ok(resolved.diagnostics.some(diagnostic =>
    diagnostic.code === "live-fallback" && diagnostic.path === "/interface"));
  assert.notEqual(resolved.value.interface.roles.base, "#101010");
});

test("the shared-interface target and publication resolve live values from the world palette", async () => {
  const gm = makeUser("GMWorldPalette000001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();
  const runtime = getAppearanceRuntime();

  const viewerPalette = {
    version: 1,
    swatches: [{ id: "s0", color: "#111111", weight: 1 }],
    roles: { canvas: "#000000", surface: "#111111", accent: "#222222" },
    extractionVersion: 1
  };
  const worldPalette = {
    version: 1,
    swatches: [{ id: "s0", color: "#eeeeee", weight: 1 }],
    roles: { canvas: "#ffffff", surface: "#eeeeee", accent: "#dddddd" },
    extractionVersion: 1
  };
  runtime.sceneService.getViewerState = () => ({ status: "ready", palette: viewerPalette });
  runtime.sceneService.getWorldState = () => ({ status: "ready", palette: worldPalette });

  setSetting(env, SETTINGS.sharedInterface, {
    version: 1,
    revision: 1,
    values: {
      interface: {
        mode: "dark",
        live: { source: "viewer", surfaceRole: "surface", accentRole: "accent" },
        roles: { base: literal("#112233") }
      }
    },
    lastWrite: null
  });

  const resolved = api.resolve({ target: sharedInterfaceTarget });
  assert.equal(resolved.value.tokens.base, "#eeeeee",
    "the shared interface resolves the world surface, not the GM view");
  assert.notEqual(resolved.value.tokens.base, "#111111");

  runtime.events.emit("palette", []);
  await flush();
  const published = setting(env, SETTINGS.interfaceSnapshot);
  assert.deepEqual(published.interface, resolved.value);
  assert.equal(published.interface.tokens.base, "#eeeeee");
});

test("viewer-target subscribers receive the broadcast settings event after a shared-interface publication", async () => {
  const gm = makeUser("GMSubscribe00000001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();

  setSetting(env, SETTINGS.sharedInterface, {
    version: 1,
    revision: 1,
    values: { interface: { mode: "light", roles: { base: literal("#445566") } } },
    lastWrite: null
  });

  const events = [];
  const unsubscribe = api.subscribe(
    { target: { kind: "viewer", userId: gm.id } },
    event => events.push(event)
  );
  Hooks.callAll("canvasReady");
  await flush();
  unsubscribe();

  assert.ok(events.some(event => event.types.includes("settings")),
    "the broadcast settings event reaches viewer-target subscribers");
  assert.equal(setting(env, SETTINGS.interfaceSnapshot).interface.roles.base, "#445566");
});

test("no active GM is reported to plan and apply without writes", async () => {
  const player = makeUser("PlayerNoActiveGM0001");
  const env = installFoundry({ user: player, users: [player] });
  const api = await startAppearanceRuntime();

  const plan = api.settings.plan({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.error.code, "no-active-gm");

  const applied = await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.changed, false);
  assert.equal(applied.error.code, "no-active-gm");
  assert.equal(env.settings.has(`${MODULE_ID}.${SETTINGS.sharedInterface}`), false);
  assert.equal(env.settings.has(`${MODULE_ID}.${SETTINGS.interfaceSnapshot}`), false);
});

test("a shared-interface envelope with an extra category is rejected by plan and apply without a write", async () => {
  const gm = makeUser("GMCorruptEnvelope0001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();

  const corrupt = {
    version: 1,
    revision: 0,
    values: {
      interface: { mode: "light" },
      background: { color: literal("#000000") }
    },
    lastWrite: null
  };
  setSetting(env, SETTINGS.sharedInterface, corrupt);
  const snapshotBefore = clone(setting(env, SETTINGS.interfaceSnapshot));

  const plan = api.settings.plan({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { mode: "dark" } }, unset: [] }
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.error.code, "invalid");

  const applied = await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { mode: "dark" } }, unset: [] }
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.changed, false);
  assert.equal(applied.error.code, "invalid");
  assert.deepEqual(setting(env, SETTINGS.sharedInterface), corrupt);
  assert.deepEqual(setting(env, SETTINGS.interfaceSnapshot), snapshotBefore);
});

test("a queued shared-interface apply loses authority before its queue turn and writes nothing", async () => {
  let active = true;
  let writes = 0;
  let envelope = null;
  let release;
  let started;
  const gate = new Promise(resolve => { release = resolve; });
  const firstWriteStarted = new Promise(resolve => { started = resolve; });
  const adapter = createSharedInterfaceAdapter({
    readEnvelope: () => envelope,
    writeEnvelope: async value => {
      writes += 1;
      started();
      await gate;
      envelope = structuredClone(value);
    },
    currentUserId: () => "gm-1",
    isGM: () => true,
    hasActiveGM: () => true,
    isActiveGM: () => active,
    randomID: () => `req-${writes + 1}`
  });

  const first = adapter.apply(sharedInterfaceTarget, {
    expectedRevision: 0,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  await firstWriteStarted;
  active = false;
  const second = adapter.apply(sharedInterfaceTarget, {
    expectedRevision: 0,
    patch: { set: { interface: { mode: "dark" } }, unset: [] }
  });
  release();

  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.ok, true);
  assert.equal(firstResult.changed, true);
  assert.equal(writes, 1);
  assert.equal(envelope.revision, 1);
  assert.equal(secondResult.ok, false);
  assert.equal(secondResult.changed, false);
  assert.equal(secondResult.error.code, "forbidden");
});

test("disposal before a queued publication runs prevents a post-disposal snapshot write", async () => {
  const gm = makeUser("GMDisposePublish0001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  await startAppearanceRuntime();
  const runtime = getAppearanceRuntime();
  const before = clone(setting(env, SETTINGS.interfaceSnapshot));

  setSetting(env, SETTINGS.sharedInterface, {
    version: 1,
    revision: 1,
    values: { interface: { mode: "light", roles: { base: literal("#778899") } } },
    lastWrite: null
  });

  runtime.events.emit("palette", []);
  queueMicrotask(() => disposeAppearanceRuntime());
  await flush();

  assert.deepEqual(setting(env, SETTINGS.interfaceSnapshot), before,
    "the disposed runtime must not write a queued publication");
});

test("missing swatch and palette color references publish their stored fallbacks", async () => {
  const gm = makeUser("GMFallbackColor000001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();

  const applied = await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: {
      set: {
        interface: {
          roles: {
            base: { type: "swatch", id: "missing:swatch", fallback: "#abcdef" },
            accent: { type: "palette", paletteId: "missing:palette", swatchId: "s0", fallback: "#fedcba" }
          }
        }
      },
      unset: []
    }
  });
  assert.equal(applied.ok, true, applied.error?.message);
  await flush();

  const envelope = setting(env, SETTINGS.sharedInterface);
  assert.deepEqual(envelope.values.interface.roles.base,
    { type: "swatch", id: "missing:swatch", fallback: "#abcdef" },
    "the stored swatch reference is retained");
  assert.deepEqual(envelope.values.interface.roles.accent,
    { type: "palette", paletteId: "missing:palette", swatchId: "s0", fallback: "#fedcba" },
    "the stored palette reference is retained");

  const snapshot = setting(env, SETTINGS.interfaceSnapshot);
  assert.equal(snapshot.status, "ready");
  assert.ok(snapshot.revision > 1, "fallback-only color references still publish");
  assert.equal(snapshot.interface.roles.base, "#abcdef");
  assert.equal(snapshot.interface.roles.accent, "#fedcba");
});

test("definition registration during startup does not publish before the world palette refresh", async () => {
  const gm = makeUser("GMStartupSources0001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  disposeAppearanceRuntime();
  const runtime = installAppearanceRuntime();

  const worldPalette = {
    version: 1,
    swatches: [{ id: "s0", color: "#eeeeee", weight: 1 }],
    roles: { canvas: "#ffffff", surface: "#eeeeee", accent: "#dddddd" },
    extractionVersion: 1
  };
  let refreshed = false;
  let releaseRefresh;
  let markRefreshStarted;
  const refreshStarted = new Promise(resolve => { markRefreshStarted = resolve; });
  const refreshReleased = new Promise(resolve => { releaseRefresh = resolve; });
  runtime.sceneService.getViewerState = () => ({
    status: refreshed ? "ready" : "idle",
    palette: refreshed ? worldPalette : null
  });
  runtime.sceneService.getWorldState = () => ({
    status: refreshed ? "ready" : "idle",
    palette: refreshed ? worldPalette : null
  });
  runtime.sceneService.refresh = () => {
    markRefreshStarted();
    return refreshReleased;
  };

  setSetting(env, SETTINGS.sharedInterface, {
    version: 1,
    revision: 0,
    values: {
      interface: {
        mode: "dark",
        live: { source: "viewer", surfaceRole: "surface", accentRole: "accent" },
        roles: { base: literal("#112233") }
      }
    },
    lastWrite: null
  });

  const writes = [];
  const originalSet = game.settings.set;
  game.settings.set = async (mod, key, value) => {
    if (mod === MODULE_ID && key === SETTINGS.interfaceSnapshot) {
      writes.push(structuredClone(value));
    }
    return originalSet(mod, key, value);
  };

  Hooks.on("journalinatorRegisterAppearance", api => {
    api.definitions.register({
      schemaVersion: 1,
      id: "runtime-test:startup-interface",
      provider: "runtime-test",
      kind: "interface",
      label: "Startup interface",
      labelKey: null,
      preview: null,
      defaults: { mode: "light", roles: { base: literal("#abcdef") } }
    });
  });

  try {
    const beginning = runtime.begin();
    await refreshStarted;
    await flush();
    assert.deepEqual(writes, [],
      "definition events must not publish a pre-refresh snapshot frame");

    refreshed = true;
    releaseRefresh([]);
    await beginning;

    assert.equal(writes.length, 1, "startup publishes exactly one post-refresh frame");
    assert.equal(writes[0].interface.tokens.base, "#eeeeee",
      "the startup frame uses the post-refresh world palette");
    assert.notEqual(writes[0].interface.tokens.base, "#112233");
  } finally {
    game.settings.set = originalSet;
  }
});

test("a malformed snapshot invalidates the cached no-snapshot follower result", async () => {
  const player = makeUser("PlayerDiagKey0000001");
  const env = installFoundry({ user: player, users: [player] });
  const api = await startAppearanceRuntime();
  const viewerTarget = { kind: "viewer", userId: player.id };
  await api.settings.apply({
    target: viewerTarget,
    expectedRevision: 0,
    patch: { set: { followGM: true }, unset: [] }
  });

  const before = api.resolve({ target: viewerTarget });
  assert.equal(before.diagnostics.some(diagnostic => diagnostic.code === "invalid-input"), false);

  // Deliberately invalid revision/key so only the diagnostics signature changes.
  setSetting(env, SETTINGS.interfaceSnapshot, {
    version: 1,
    revision: null,
    source: { kind: "shared-interface" },
    publisherId: "gm-1",
    authorityEpoch: null,
    status: "ready",
    interface: { definitionId: "journalinator:interface-stylized", mode: "dark" },
    interfaceKey: "malformed"
  });
  Hooks.callAll("updateSetting", { key: `${MODULE_ID}.${SETTINGS.interfaceSnapshot}` });
  await flush();

  const after = api.resolve({ target: viewerTarget });
  assert.ok(after.diagnostics.some(diagnostic =>
    diagnostic.code === "invalid-input" && diagnostic.path === "/interface"),
  "the malformed snapshot is resolved instead of the cached no-snapshot result");
});

test("a thrown snapshot read degrades to a diagnosed fallback without breaking viewer resolution", async () => {
  const player = makeUser("PlayerThrowRead00001");
  installFoundry({ user: player, users: [player] });
  const api = await startAppearanceRuntime();
  const viewerTarget = { kind: "viewer", userId: player.id };
  await api.settings.apply({
    target: viewerTarget,
    expectedRevision: 0,
    patch: { set: { followGM: true }, unset: [] }
  });

  const originalGet = game.settings.get;
  game.settings.get = (mod, key) => {
    if (mod === MODULE_ID && key === SETTINGS.interfaceSnapshot) throw new Error("snapshot boom");
    return originalGet(mod, key);
  };
  try {
    const resolved = api.resolve({ target: viewerTarget });
    assert.equal(resolved.value.interface.definitionId, "journalinator:interface-stylized");
    assert.ok(CORE_TOKENS.every(key =>
      /^#[0-9a-f]{6}$/.test(resolved.value.interface.tokens[key])),
    "the thrown read still resolves a complete fallback interface");
    assert.ok(resolved.diagnostics.some(diagnostic =>
      diagnostic.code === "invalid-input" && diagnostic.path === "/interface"));
  } finally {
    game.settings.get = originalGet;
  }
});

test("a snapshot holding only the old 13-token subset is a diagnosed fallback", async () => {
  const player = makeUser("PlayerLegacyTokens0001");
  const env = installFoundry({ user: player, users: [player] });
  const legacy = resolvedInterface({ color: "#123456" });
  legacy.tokens = Object.fromEntries(OLD_INTERFACE_TOKEN_KEYS.map(key => [key, legacy.tokens[key]]));
  setSetting(env, SETTINGS.interfaceSnapshot, readySnapshot({
    revision: 3,
    publisherId: "gm-legacy",
    interface: legacy,
    interfaceKey: hashInterfaceKey("legacy")
  }));

  const api = await startAppearanceRuntime();
  const viewerTarget = { kind: "viewer", userId: player.id };
  await api.settings.apply({
    target: viewerTarget,
    expectedRevision: 0,
    patch: { set: { followGM: true }, unset: [] }
  });

  const resolved = api.resolve({ target: viewerTarget });
  assert.ok(resolved.diagnostics.some(diagnostic =>
    diagnostic.code === "invalid-input" && diagnostic.path === "/interface"),
  "the 13-token subset is not a complete published interface");
  assert.equal(resolved.value.interface.definitionId, "journalinator:interface-stylized");
  assert.ok(CORE_TOKENS.every(key => /^#[0-9a-f]{6}$/.test(resolved.value.interface.tokens[key])));
  assert.notEqual(resolved.value.interface.roles.base, "#123456");
});

test("a shared-interface apply before the source refresh cannot publish a pre-refresh frame", async () => {
  const gm = makeUser("GMPrerefreshApply01", { isGM: true });
  installFoundry({ user: gm, users: [gm] });
  disposeAppearanceRuntime();
  const runtime = installAppearanceRuntime();

  const worldPalette = {
    version: 1,
    swatches: [{ id: "s0", color: "#eeeeee", weight: 1 }],
    roles: { canvas: "#ffffff", surface: "#eeeeee", accent: "#dddddd" },
    extractionVersion: 1
  };
  let refreshed = false;
  let releaseRefresh;
  let markRefreshStarted;
  const refreshStarted = new Promise(resolve => { markRefreshStarted = resolve; });
  const refreshReleased = new Promise(resolve => { releaseRefresh = resolve; });
  runtime.sceneService.getViewerState = () => ({
    status: refreshed ? "ready" : "idle",
    palette: refreshed ? worldPalette : null
  });
  runtime.sceneService.getWorldState = () => ({
    status: refreshed ? "ready" : "idle",
    palette: refreshed ? worldPalette : null
  });
  runtime.sceneService.refresh = () => {
    markRefreshStarted();
    return refreshReleased;
  };

  const writes = [];
  const originalSet = game.settings.set;
  game.settings.set = async (mod, key, value) => {
    if (mod === MODULE_ID && key === SETTINGS.interfaceSnapshot) {
      writes.push(structuredClone(value));
    }
    return originalSet(mod, key, value);
  };

  let applyPromise = null;
  Hooks.on("journalinatorRegisterAppearance", api => {
    applyPromise = api.settings.apply({
      target: sharedInterfaceTarget,
      expectedRevision: 0,
      patch: {
        set: {
          interface: {
            mode: "dark",
            live: { source: "viewer", surfaceRole: "surface", accentRole: "accent" },
            roles: { base: literal("#13579b") }
          }
        },
        unset: []
      }
    });
  });

  try {
    const beginning = runtime.begin();
    await refreshStarted;
    assert.ok(applyPromise, "the registration hook started a shared-interface apply");
    const applied = await applyPromise;
    assert.equal(applied.ok, true, applied.error?.message);
    await flush();
    assert.deepEqual(writes, [],
      "a direct apply before the source refresh must not publish a fallback frame");

    refreshed = true;
    releaseRefresh([]);
    await beginning;

    assert.equal(writes.length, 1, "only the post-refresh publication writes");
    assert.equal(writes[0].revision, 1, "no pre-refresh revision was consumed");
    assert.equal(writes[0].interface.tokens.base, "#eeeeee",
      "the final frame uses the post-refresh world palette");
  } finally {
    game.settings.set = originalSet;
  }
});

test("corrupt stored shared-interface values never replace the last good snapshot", async () => {
  const gm = makeUser("GMCorruptValues00001", { isGM: true });
  const env = installFoundry({ user: gm, users: [gm] });
  const api = await startAppearanceRuntime();

  await api.settings.apply({
    target: sharedInterfaceTarget,
    expectedRevision: 0,
    patch: { set: { interface: { mode: "light", roles: { base: literal("#335577") } } }, unset: [] }
  });
  await flush();
  const before = clone(setting(env, SETTINGS.interfaceSnapshot));
  assert.equal(before.status, "ready");
  assert.equal(before.interface.roles.base, "#335577");

  setSetting(env, SETTINGS.sharedInterface, {
    version: 1,
    revision: 2,
    values: { interface: { mode: "purple" } },
    lastWrite: null
  });
  Hooks.callAll("updateSetting", { key: `${MODULE_ID}.${SETTINGS.sharedInterface}` });
  await flush();

  assert.deepEqual(setting(env, SETTINGS.interfaceSnapshot), before,
    "invalid stored values must not be published as built-in defaults");
  const resolved = api.resolve({ target: sharedInterfaceTarget });
  assert.ok(resolved.diagnostics.some(item => item.code === "invalid-input"),
    "the corrupt look is reported, not silently applied");
});
