import { test } from "node:test";
import assert from "node:assert/strict";
import { Hooks, installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const gm = makeUser("GMRuntime0000001", { isGM: true });

function fresh() {
  const env = installFoundry({ user: gm, users: [gm] });
  return env;
}

test("init augments game.journalinator and ready fires the registration hook once", async () => {
  fresh();
  const existing = { register() {}, list: () => [], get: () => null, marker: "kept" };
  game.journalinator = { themes: existing };
  const { installAppearanceRuntime, startAppearanceRuntime, disposeAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  disposeAppearanceRuntime();
  const runtime = installAppearanceRuntime();
  assert.equal(game.journalinator.themes, existing);
  assert.equal(game.journalinator.themes.marker, "kept");
  assert.equal(game.journalinator.appearance.apiVersion, 1);
  assert.equal(runtime.ready, false);

  let calls = 0;
  let received = null;
  Hooks.on("journalinatorRegisterAppearance", api => { calls += 1; received = api; });
  const api = await startAppearanceRuntime();
  assert.equal(calls, 1);
  assert.equal(received, api);
  assert.equal(runtime.ready, true);
  assert.ok(api.definitions.list({ kind: "background" }).length >= 8);
  assert.ok(api.definitions.list({ kind: "stamp" }).length >= 15);
  disposeAppearanceRuntime();
});

test("built-in themes API coexists and late theme registrations do not break it", async () => {
  fresh();
  const { installAppearanceRuntime, startAppearanceRuntime, disposeAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  disposeAppearanceRuntime();
  let registrations = 0;
  const themes = {
    register(id, theme) { registrations += 1; return { id, theme }; },
    list: () => [],
    get: () => null
  };
  game.journalinator = { themes };
  installAppearanceRuntime();
  await startAppearanceRuntime();
  const result = game.journalinator.themes.register("late-theme", { board: {} });
  assert.deepEqual(result, { id: "late-theme", theme: { board: {} } });
  assert.equal(registrations, 1);
  disANY();
});

function disANY() {
  // Dynamic import is cached; use the exported disposer without another import.
  return import("../scripts/appearance/runtime.mjs").then(mod => mod.disposeAppearanceRuntime());
}

test("definitions register, resolve, unregister and recover through the public facade", async () => {
  fresh();
  const { installAppearanceRuntime, startAppearanceRuntime, disposeAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  disposeAppearanceRuntime();
  const api = await startAppearanceRuntime();
  api.definitions.register({
    schemaVersion: 1, id: "runtime-test:paper", provider: "runtime-test",
    kind: "note-material", label: "Runtime paper", labelKey: null, preview: null,
    defaults: { color: { type: "literal", value: "#102030" }, ink: { type: "literal", value: "#405060" } }
  });
  const viewerTarget = { kind: "viewer", userId: gm.id };
  const read = api.settings.read(viewerTarget);
  const applied = await api.settings.apply({
    target: viewerTarget,
    expectedRevision: read.revision,
    patch: {
      set: { placement: { note: { material: { definitionId: "runtime-test:paper" } } } },
      unset: []
    }
  });
  assert.equal(applied.ok, true, JSON.stringify(applied.error));
  const resolved = api.resolve({ target: viewerTarget });
  assert.equal(resolved.value.placement.note.material.color, "#102030");
  assert.equal(resolved.value.placement.note.material.ink, "#405060");
  assert.equal(api.definitions.unregister("note-material", "runtime-test:paper"), true);
  const missing = api.resolve({ target: viewerTarget });
  assert.ok(missing.diagnostics.some(diagnostic => diagnostic.code === "missing-definition"));
  assert.equal(missing.value.placement.note.material.definitionId, "journalinator:paper-amber");
  assert.equal(missing.requestedIds["/placement/note/material/definitionId"], "runtime-test:paper");
  disposeAppearanceRuntime();
});

test("subscriptions coalesce, isolate exceptions and dispose with the runtime", async () => {
  fresh();
  const { installAppearanceRuntime, startAppearanceRuntime, disposeAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  disposeAppearanceRuntime();
  const api = await startAppearanceRuntime();
  const events = [];
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  const unsub = api.subscribe({}, event => events.push(event));
  api.subscribe({}, () => { throw new Error("listener boom"); });
  api.definitions.register({
    schemaVersion: 1, id: "runtime-test:swatch", provider: "runtime-test", kind: "swatch",
    label: "Runtime swatch", labelKey: null, preview: null,
    defaults: { color: "#abcdef" }
  });
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(events.length, 1, "same-microtask invalidations coalesce");
  assert.ok(errors.length >= 1, "a throwing listener is isolated");
  unsub();
  const before = events.length;
  api.definitions.register({
    schemaVersion: 1, id: "runtime-test:swatch-2", provider: "runtime-test", kind: "swatch",
    label: "Runtime swatch 2", labelKey: null, preview: null,
    defaults: { color: "#fedcba" }
  });
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(events.length, before, "unsubscribe stops delivery");
  console.error = originalError;
  disposeAppearanceRuntime();
});

test("runtime never binds or styles the current application root", async () => {
  fresh();
  const { installAppearanceRuntime, startAppearanceRuntime, disposeAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  disposeAppearanceRuntime();
  await startAppearanceRuntime();
  assert.equal(globalThis.document, undefined, "no document is touched in fake Foundry");
  disposeAppearanceRuntime();
});

test("settings, document and definition invalidations reach subscribers and hooks", async () => {
  fresh();
  const { installAppearanceRuntime, startAppearanceRuntime, disposeAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  disposeAppearanceRuntime();
  const api = await startAppearanceRuntime();
  const events = [];
  api.subscribe({}, event => events.push(event));
  const hookEvents = [];
  Hooks.on("journalinatorAppearanceDefinitionChanged", event => hookEvents.push(event));

  const target = { kind: "viewer", userId: gm.id };
  await api.settings.apply({
    target, expectedRevision: api.settings.read(target).revision,
    patch: { set: { backgroundMode: "personal" }, unset: [] }
  });
  await new Promise(resolve => queueMicrotask(resolve));
  assert.ok(events.some(event => event.types.includes("change") && event.targets.length === 1),
    "a targeted write emits a targeted change, not a global settings invalidation");
  Hooks.callAll("updateJournalEntryPage", {});
  api.definitions.register({
    schemaVersion: 1, id: "runtime-test:late-swatch", provider: "runtime-test", kind: "swatch",
    label: "Late swatch", labelKey: null, preview: null, defaults: { color: "#123456" }
  });
  await new Promise(resolve => queueMicrotask(resolve));
  assert.ok(events.some(event => event.types.includes("settings")));
  assert.ok(events.some(event => event.types.includes("definition")));
  assert.ok(hookEvents.length >= 1);
  disposeAppearanceRuntime();
});

test("Markdown saves do not invalidate global appearance or preload state", async () => {
  const env = fresh();
  const containers = await makeContainers(env);
  const { startAppearanceRuntime, disposeAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  disposeAppearanceRuntime();
  const api = await startAppearanceRuntime();
  const events = [];
  api.subscribe({}, event => events.push(event));
  const note = { type: "fvtt-journalinator.note" };
  Hooks.callAll("updateJournalEntryPage", note, { _id: "TestNote00000001",
    _stats: { modifiedTime: 123 }, system: { body: "# Saved", revision: 1,
      updatedAt: 123, lastSave: { at: 123 }, saveClaims: {}, directHistory: [] } });
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(events.length, 0, "body-only updates need no global appearance refresh");
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  Hooks.callAll("updateJournalEntryPage", layout, {
    _id: layout.id,
    "flags.fvtt-journalinator.boardGeometryReservations.claim.kind": "geometry",
    "flags.fvtt-journalinator.boardGeometryReservations.claim.by": gm.id,
    "flags.fvtt-journalinator.boardGeometryReservations.claim.at": 100,
    "flags.fvtt-journalinator.boardGeometryReservations.claim.expires": 12100,
    "flags.fvtt-journalinator.boardGeometryReservations.claim.members":
      [{ kind: "cards", id: "TestNote00000001" }],
    "_stats.modifiedTime": 124,
    "_stats.lastModifiedBy": gm.id
  });
  Hooks.callAll("updateJournalEntryPage", layout, {
    _id: layout.id,
    "flags.fvtt-journalinator.boardGeometryReservations.-=claim": null
  });
  await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(events.length, 0, "reservation metadata needs no global appearance refresh");
  Hooks.callAll("updateJournalEntryPage", note, { system: { appearance: { revision: 1 } } });
  await new Promise(resolve => queueMicrotask(resolve));
  assert.ok(events.some(event => event.types.includes("settings")));
  disposeAppearanceRuntime();
});

test("appearance hook wiring skips shared layout metadata before emitting settings or preload", async () => {
  const env = fresh();
  const containers = await makeContainers(env);
  const { createHookBridge } = await import("../scripts/appearance/runtime/hooks.mjs");
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  const emitted = [];
  let preloads = 0;
  const bridge = createHookBridge({
    moduleId: "fvtt-journalinator",
    events: { emit: (type, payload) => emitted.push([type, payload]) },
    refreshSources: () => {},
    publishSharedInterface: () => Promise.resolve(),
    schedulePreload: () => { preloads += 1; }
  });
  bridge.connect();
  try {
    Hooks.callAll("updateJournalEntryPage", layout, {
      _id: layout.id,
      "flags.fvtt-journalinator.boardGeometryReservations.claim.kind": "geometry",
      "flags.fvtt-journalinator.boardGeometryReservations.claim.by": gm.id,
      "flags.fvtt-journalinator.boardGeometryReservations.claim.at": 100,
      "flags.fvtt-journalinator.boardGeometryReservations.claim.expires": 12100,
      "_stats.modifiedTime": 125,
      "_stats.lastModifiedBy": gm.id
    });
    Hooks.callAll("updateJournalEntryPage", layout, {
      "flags.fvtt-journalinator.boardGeometryReservations.-=claim": null
    });
    Hooks.callAll("updateJournalEntryPage", layout, {
      flags: {
        "fvtt-journalinator": {
          clipboardReceipts: { key_1: { type: "clipboardPasteApplied" } }
        }
      }
    });
    assert.equal(emitted.length, 0, "metadata-only shared layout updates emit no appearance event");
    assert.equal(preloads, 0, "metadata-only shared layout updates schedule no preload");

    Hooks.callAll("updateJournalEntryPage", layout, {
      "system.cards.note.x": 10,
      "flags.fvtt-journalinator.boardGeometryReservations.-=claim": null
    });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0][0], "settings");
    assert.equal(preloads, 1, "mixed system and claim release falls back to settings/preload");

    Hooks.callAll("updateJournalEntryPage", layout, {
      "flags.fvtt-journalinator.boardGeometryReservations.claim.unexpected": true
    });
    assert.equal(emitted.length, 2);
    assert.equal(preloads, 2, "an unsupported metadata shape falls back to settings/preload");

    Hooks.callAll("updateJournalEntryPage", { type: "fvtt-journalinator.note" }, {
      system: { body: "# Still skipped" }
    });
    assert.equal(emitted.length, 2);
    assert.equal(preloads, 2, "note content changes remain non-appearance updates");
  } finally {
    bridge.dispose();
  }
});

test("late legacy theme registration bridges compatibility definitions", async () => {
  fresh();
  const { installAppearanceRuntime, startAppearanceRuntime, disposeAppearanceRuntime, getAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  disposeAppearanceRuntime();
  await startAppearanceRuntime();
  const runtime = getAppearanceRuntime();
  const theme = {
    id: "late-companion",
    colors: { bg: "#101010", panel: "#202020", text: "#eeeeee", muted: "#999999", line: "#333333", acc: "#aa55cc", danger: "#bb4444" },
    board: { color: "bg" },
    links: { colors: { link1: "#aa55cc" } }
  };
  await runtime.bridgeTheme(theme);
  const definitions = runtime.registry.list({ kind: "background" });
  const bridged = definitions.find(definition => definition.id.startsWith("journalinator:legacy-"));
  assert.ok(bridged, "a legacy theme gets a namespaced background definition");
  assert.equal(runtime.provenance.get(bridged.id), "late-companion");
  disposeAppearanceRuntime();
});

test("resolve reuses a cached context for an unchanged key while live context changes re-resolve", async () => {
  const { createAppearanceApi } = await import("../scripts/appearance/api.mjs");
  const { createRegistry } = await import("../scripts/appearance/registry.mjs");
  let contextBuilds = 0;
  let contextKey = "theme:stylized|players:red";
  let adapterReads = 0;
  const api = createAppearanceApi({
    registry: createRegistry(),
    assets: { revision: 0, get: () => null },
    palettesService: { revision: 0, get: () => null },
    presetsService: { list: () => [] },
    events: { emit() {}, subscribe() { return () => {}; } },
    adapters: {
      shared: {
        read: () => {
          adapterReads += 1;
          return { stored: null, effectiveInput: {}, revision: 0, diagnostics: [] };
        },
        plan() {},
        apply() {}
      }
    },
    getContext: () => {
      contextBuilds += 1;
      return { legacyThemeId: contextKey };
    },
    getContextKey: () => contextKey,
    currentUserId: () => "Player0000000001"
  });
  const target = { kind: "shared-background" };
  const first = api.resolve({ target });
  assert.equal(contextBuilds, 1);
  const second = api.resolve({ target });
  assert.equal(second, first, "an unchanged cached result is returned by identity");
  assert.equal(contextBuilds, 1,
    "the cache hit validates the cheap context key without rebuilding full context");
  assert.equal(adapterReads, 2, "the stored target is still re-read for revisions and diagnostics");

  contextKey = "theme:classic|players:red";
  const third = api.resolve({ target });
  assert.equal(contextBuilds, 2, "a live context change rebuilds context and misses the cache");
  assert.notEqual(third, first);
});

test("private resolution shares one normalized workspace read across target reads and context", async () => {
  const env = installFoundry({ user: gm, users: [gm] });
  const containers = await makeContainers(env);
  const { JournalEntryPage } = await import("./fake-foundry.mjs");
  const { privateStore, emptyWorkspace } = await import("../scripts/store/private-store.mjs");
  const { startAppearanceRuntime, disposeAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  disposeAppearanceRuntime();
  const workspace = emptyWorkspace();
  workspace.notes["private-note"] = {
    id: "private-note", body: "", revision: 0, layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    template: null,
    attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
    links: [], authorId: gm.id, createdAt: 1, updatedAt: 1, schemaVersion: 2,
    deleted: null, lastSave: null
  };
  const page = await JournalEntryPage.create({
    name: "Private workspace", type: "fvtt-journalinator.private",
    ownership: { [gm.id]: 3 },
    flags: {
      "fvtt-journalinator": {
        private: {
          ownerUserId: gm.id, state: "active", rev: 0,
          workspace: JSON.stringify(workspace)
        }
      }
    }
  }, { parent: containers.private });
  const api = await startAppearanceRuntime();

  const originalInspect = privateStore.inspectWorkspace;
  let inspections = 0;
  privateStore.inspectWorkspace = function inspected(...args) {
    inspections += 1;
    return originalInspect.apply(this, args);
  };
  try {
    const target = {
      kind: "note", board: "private", workspaceId: page.id, noteId: "private-note"
    };
    const first = api.resolve({ target });
    assert.ok(first.value?.note);
    assert.equal(inspections, 1,
      "the target snapshot and runtime context share one normalized workspace read");
    const second = api.resolve({ target });
    assert.equal(second, first, "an unchanged cached result is returned by identity");
    assert.equal(inspections, 1,
      "a cached resolve checks context without re-inspecting the stored workspace");
  } finally {
    privateStore.inspectWorkspace = originalInspect;
    disposeAppearanceRuntime();
  }
});

test("unrelated setting hooks do not refresh or notify appearance subscribers", async () => {
  fresh();
  const { startAppearanceRuntime, disposeAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  disposeAppearanceRuntime();
  const api = await startAppearanceRuntime();
  const events = [];
  const unsubscribe = api.subscribe({}, event => events.push(event));
  try {
    const before = events.length;
    Hooks.callAll("updateSetting", { key: "some-other-module.setting" });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(events.length, before, "an unrelated setting emits no appearance event");
    Hooks.callAll("updateSetting", { key: "another-module.appearancePreferences" });
    await Promise.resolve();
    assert.equal(events.length, before,
      "another namespace ending in an own key is still unrelated");

    Hooks.callAll("updateSetting", { key: "fvtt-journalinator.appearancePreferences" });
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    const afterOwnSetting = events.length;
    assert.ok(afterOwnSetting > before, "this module's setting still invalidates appearance");
    Hooks.callAll("updateSetting", { key: "fvtt-journalinator.boardTheme" });
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    assert.ok(events.length > afterOwnSetting,
      "qualified boardTheme updates invalidate appearance resolution");
  } finally {
    unsubscribe();
    disposeAppearanceRuntime();
  }
});
