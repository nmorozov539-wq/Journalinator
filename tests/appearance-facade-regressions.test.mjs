/**
 * Regression coverage for defects reproduced against the public runtime/facade.
 * These tests intentionally cross adapter, resolver and persistence boundaries.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hooks, JournalEntryPage, installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { emptyWorkspace } from "../scripts/store/private-store.mjs";
import { createFakeImageFactory, flush } from "./appearance/fake-images.mjs";

const MODULE_ID = "fvtt-journalinator";

function literal(value) { return { type: "literal", value }; }

async function setupRuntime({ user, users, options = {} } = {}) {
  const env = installFoundry({ user, users });
  const containers = await makeContainers(env);
  const runtimeModule = await import("../scripts/appearance/runtime.mjs");
  runtimeModule.disposeAppearanceRuntime();
  const api = await runtimeModule.startAppearanceRuntime(options);
  return { env, containers, api, runtime: runtimeModule.getAppearanceRuntime(), runtimeModule };
}

async function createPrivateWorkspace(containers, owner, workspace = emptyWorkspace()) {
  const privateEntry = containers.private;
  return JournalEntryPage.create({
    name: "Private workspace",
    type: "fvtt-journalinator.private",
    ownership: { [owner.id]: 3 },
    flags: {
      [MODULE_ID]: {
        private: {
          ownerUserId: owner.id,
          state: "active",
          rev: 0,
          workspace: JSON.stringify(workspace)
        }
      }
    }
  }, { parent: privateEntry });
}

function palette(swatches, roles = { canvas: "#101010", surface: "#202020", accent: "#304050" }) {
  return {
    version: 1,
    swatches: swatches.map(([id, color]) => ({ id, color, weight: 1 })),
    roles,
    source: { sceneId: null, sourceKey: null },
    extractionVersion: 1
  };
}

test("missing private workspace ids never fall back to the active workspace", async () => {
  const owner = makeUser("PublicOwner00001", { name: "Owner" });
  const { containers, api, runtimeModule } = await setupRuntime({ user: owner, users: [owner] });
  const workspacePage = await createPrivateWorkspace(containers, owner);
  const before = JSON.stringify(workspacePage.flags[MODULE_ID].private.workspace);
  const target = { kind: "private-background", workspaceId: "MissingPage00001" };

  const read = api.settings.read(target);
  assert.equal(read.stored, null);
  assert.equal(read.revision, 0);
  assert.ok(read.diagnostics.length > 0, "missing read is not silently satisfied by another page");

  const plan = api.settings.plan({
    target, expectedRevision: 0, expectedWorkspaceRevision: 0,
    patch: { set: { background: { color: literal("#123456") } }, unset: [] }
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.error.code, "missing-target");

  const applied = await api.settings.apply({
    target, expectedRevision: 0, expectedWorkspaceRevision: 0,
    patch: { set: { background: { color: literal("#123456") } }, unset: [] }
  });
  assert.equal(applied.ok, false);
  assert.equal(applied.error.code, "missing-target");
  assert.equal(JSON.stringify(workspacePage.flags[MODULE_ID].private.workspace), before);

  const preset = {
    version: 1, id: "public-test:background", label: "Background",
    values: { background: { color: literal("#abcdef") } }, unset: []
  };
  await api.presets.register(preset);
  const presetReceipt = await api.presets.apply({
    id: preset.id,
    destinations: { background: target },
    expectedRevisions: [{ target, revision: 0 }],
    expectedWorkspaceRevisions: [{ workspaceId: target.workspaceId, revision: 0 }]
  });
  assert.equal(presetReceipt.ok, false);
  assert.equal(JSON.stringify(workspacePage.flags[MODULE_ID].private.workspace), before);
  runtimeModule.disposeAppearanceRuntime();
});

test("saved palette references resolve, update, remove and restore through the facade", async () => {
  const owner = makeUser("PaletteOwner0001", { name: "Owner" });
  const { api, runtimeModule } = await setupRuntime({ user: owner, users: [owner] });
  const target = { kind: "viewer", userId: owner.id };
  const saved = await api.palettes.save({
    id: `user-${owner.id.toLowerCase()}:desk`, label: "Desk", palette: palette([["s0", "#123456"]])
  });
  assert.equal(saved.ok, true);
  const paletteId = saved.palette.id;

  const first = await api.settings.apply({
    target, expectedRevision: 0,
    patch: {
      set: {
        backgroundMode: "personal",
        personalBackground: {
          color: { type: "palette", paletteId, swatchId: "s0", fallback: "#ffffff" }
        }
      },
      unset: []
    }
  });
  assert.equal(first.ok, true);
  assert.equal(api.resolve({ target }).value.background.color, "#123456");

  const updated = await api.palettes.save({
    id: paletteId, label: "Desk", palette: palette([["s0", "#abcdef"]])
  });
  assert.equal(updated.ok, true);
  assert.equal(api.resolve({ target }).value.background.color, "#abcdef");

  const removed = await api.palettes.remove(paletteId);
  assert.equal(removed.ok, true);
  assert.equal(api.resolve({ target }).value.background.color, "#ffffff");

  await api.palettes.save({
    id: paletteId, label: "Desk", palette: palette([["s0", "#123456"]])
  });
  assert.equal(api.resolve({ target }).value.background.color, "#123456");
  runtimeModule.disposeAppearanceRuntime();
});

test("legacy persisted scene snapshots are ignored by viewer resolution and left intact", async () => {
  const player = makeUser("WorldPlayer00001", { name: "Player" });
  const gm = makeUser("WorldGM000000001", { isGM: true, name: "GM" });
  const env = installFoundry({ user: player, users: [player, gm] });
  await makeContainers(env);
  const legacySnapshot = {
    version: 1,
    revision: 3,
    sceneId: "world-a",
    sourceKey: "hash-world-a",
    publisherId: gm.id,
    authorityEpoch: "epoch-1",
    status: "ready",
    palette: palette([["s0", "#112233"]], { canvas: "#112233", surface: "#222222", accent: "#abcdef" })
  };
  await game.settings.set(MODULE_ID, "appearanceSceneSnapshot", structuredClone(legacySnapshot));
  const runtimeModule = await import("../scripts/appearance/runtime.mjs");
  runtimeModule.disposeAppearanceRuntime();
  const api = await runtimeModule.startAppearanceRuntime({ createImage: () => { throw new Error("clients must not load scene images"); } });
  const runtime = runtimeModule.getAppearanceRuntime();
  await flush();
  assert.equal(runtime.sceneService, undefined, "no viewer/world extraction service exists");
  assert.equal(runtime.publisher, undefined, "no scene snapshot publisher exists");
  assert.deepEqual(game.settings.get(MODULE_ID, "appearanceSceneSnapshot"), legacySnapshot,
    "legacy snapshot data is preserved untouched");

  const target = { kind: "viewer", userId: player.id };
  const applied = await api.settings.apply({
    target,
    expectedRevision: api.settings.read(target).revision,
    patch: {
      set: {
        backgroundMode: "personal",
        personalBackground: { color: literal("#445566") }
      },
      unset: []
    }
  });
  assert.equal(applied.ok, true, applied.error?.message);
  assert.equal(api.resolve({ target }).value.background.color, "#445566",
    "viewer resolution uses stored manual color, not the legacy scene snapshot");
  Hooks.callAll("updateSetting", { key: "appearanceSceneSnapshot" });
  await flush(12);
  assert.deepEqual(game.settings.get(MODULE_ID, "appearanceSceneSnapshot"), legacySnapshot,
    "legacy snapshot updates are ignored and never rewritten");
  runtimeModule.disposeAppearanceRuntime();
});

test("runtime resolves explicit, creator, note-author and neutral pin colours", async () => {
  const red = makeUser("PinRed0000000001", { name: "Red" });
  red.color = "#ff0000";
  const blue = makeUser("PinBlue000000001", { name: "Blue" });
  blue.color = "#0000ff";
  const { containers, api, runtimeModule } = await setupRuntime({ user: red, users: [red, blue] });
  const viewer = { kind: "viewer", userId: red.id };
  const read = api.settings.read(viewer);
  await api.settings.apply({
    target: viewer, expectedRevision: read.revision,
    patch: { set: { placement: { pin: { playerId: red.id } } }, unset: [] }
  });
  assert.equal(api.resolve({ target: viewer }).value.placement.pin.playerColor, "#ff0000");

  const note = await JournalEntryPage.create({
    name: "Pin note", type: `${MODULE_ID}.note`,
    system: {
      schemaVersion: 2, body: "", revision: 0, layout: "plain",
      skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
      attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
      links: [], authorId: blue.id, createdAt: 1, updatedAt: 1, deleted: null, lastSave: null
    }
  }, { parent: containers.shared });
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  layout.system.cards[note.id] = {
    x: 0, y: 0, sizing: { mode: "auto", width: null, minHeight: null },
    autoSizeOrigin: null, rotation: 0, ports: ["right"],
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: red.id } }
  };
  const sharedPin = { kind: "anchor-pin", board: "shared", noteId: note.id, anchorId: "main" };
  assert.equal(api.resolve({ target: sharedPin }).value.playerColor, "#ff0000");
  red.color = "#00ff00";
  assert.equal(api.resolve({ target: sharedPin }).value.playerColor, "#00ff00");
  layout.system.cards[note.id].anchors.main.createdBy = "DeletedUser00001";
  assert.equal(api.resolve({ target: sharedPin }).value.playerColor, "#8d8d97");

  red.color = "#ff0000";
  const workspace = emptyWorkspace();
  workspace.notes["private-note"] = {
    id: "private-note", body: "", revision: 0, layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    template: null, attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
    links: [], authorId: blue.id, createdAt: 1, updatedAt: 1, schemaVersion: 2, deleted: null, lastSave: null
  };
  workspace.layout.cards["private-note"] = {
    x: 0, y: 0, sizing: { mode: "auto", width: null, minHeight: null },
    autoSizeOrigin: null, rotation: 0, ports: ["right"],
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: red.id } }
  };
  const page = await createPrivateWorkspace(containers, red, workspace);
  const privatePin = {
    kind: "anchor-pin", board: "private", workspaceId: page.id,
    noteId: "private-note", anchorId: "main"
  };
  assert.equal(api.resolve({ target: privatePin }).value.playerColor, "#ff0000");
  runtimeModule.disposeAppearanceRuntime();
});

test("asset completion invalidates subscribed previews and explicit refresh retries failures", async () => {
  const owner = makeUser("AssetOwner000001", { name: "Owner" });
  const images = createFakeImageFactory();
  const { api, runtimeModule } = await setupRuntime({
    user: owner, users: [owner], options: { createImage: images.createImage }
  });
  const target = { kind: "viewer", userId: owner.id };
  const events = [];
  api.subscribe({ target }, event => events.push(event));
  const read = api.settings.read(target);
  const applied = await api.settings.apply({
    target, expectedRevision: read.revision,
    patch: {
      set: {
        backgroundMode: "personal",
        personalBackground: {
          picture: { enabled: true, asset: { src: "assets/pending.webp" } }
        }
      },
      unset: []
    }
  });
  assert.equal(applied.ok, true);
  await flush();
  const pendingIndex = () => images.images.findIndex(image => String(image.src).includes("pending.webp"));
  assert.ok(pendingIndex() >= 0, "settings apply starts a bounded preload");
  for (let index = 0; index < images.images.length; index += 1) {
    images.succeed(index, 320, 180);
  }
  await flush(12);
  assert.ok(events.some(event => event.types.includes("asset")),
    "a successful load invalidates subscribed previews");
  assert.equal(runtimeModule.getAppearanceRuntime().assets.getStatus({ src: "assets/pending.webp" }).status, "ready");

  const failedRead = api.settings.read(target);
  await api.settings.apply({
    target, expectedRevision: failedRead.revision,
    patch: {
      set: { personalBackground: { picture: { asset: { src: "assets/retry.webp" } } } },
      unset: []
    }
  });
  await flush();
  const retryIndex = () => images.images.findIndex(image => String(image.src).includes("retry.webp"));
  images.fail(retryIndex());
  await flush(8);
  assert.equal(runtimeModule.getAppearanceRuntime().assets.getStatus({ src: "assets/retry.webp" }).status, "failed");
  const before = images.images.length;
  const refresh = api.settings.refreshAssets(target);
  await flush();
  assert.ok(images.images.length > before, "explicit refresh forces a new image attempt");
  for (let index = before; index < images.images.length; index += 1) {
    images.succeed(index, 64, 64);
  }
  await refresh;
  await flush(8);
  assert.equal(runtimeModule.getAppearanceRuntime().assets.getStatus({ src: "assets/retry.webp" }).status, "ready");
  runtimeModule.disposeAppearanceRuntime();
});

test("private pin context never leaks another user's workspace metadata", async () => {
  const alice = makeUser("PrivateAlice0001", { name: "Alice" });
  const bob = makeUser("PrivateBob000001", { name: "Bob" }); bob.color = "#123456";
  const { containers, api, runtimeModule } = await setupRuntime({ user: alice, users: [alice, bob] });
  const workspace = emptyWorkspace();
  workspace.notes["bob-note"] = {
    id: "bob-note", body: "", revision: 0, layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    template: null, attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
    links: [], authorId: bob.id, createdAt: 1, updatedAt: 1, schemaVersion: 2, deleted: null, lastSave: null
  };
  workspace.layout.cards["bob-note"] = {
    x: 0, y: 0, sizing: { mode: "auto", width: null, minHeight: null },
    autoSizeOrigin: null, rotation: 0, ports: ["right"],
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: bob.id } }
  };
  const page = await createPrivateWorkspace(containers, bob, workspace);
  const target = {
    kind: "anchor-pin", board: "private", workspaceId: page.id,
    noteId: "bob-note", anchorId: "main"
  };
  const resolved = api.resolve({ target });
  assert.equal(resolved.value, null);
  assert.deepEqual(resolved.dependencies.players ?? [], []);
  assert.ok(resolved.diagnostics.length > 0);

  const background = api.resolve({
    target: { kind: "private-background", workspaceId: page.id }
  });
  assert.equal(background.value, null, "denied private backgrounds return no value");
  const missingPin = api.resolve({
    target: {
      kind: "board-pin", board: "private", workspaceId: page.id, pinId: "missing-pin"
    }
  });
  assert.equal(missingPin.value, null, "missing private targets do not return a default value");
  runtimeModule.disposeAppearanceRuntime();
});

test("startup and definition-selected assets preload without resolution I/O", async () => {
  const owner = makeUser("StartupOwner0001", { name: "Owner" });
  const images = createFakeImageFactory();
  const env = installFoundry({ user: owner, users: [owner] });
  await makeContainers(env);
  await game.settings.set(MODULE_ID, "appearancePreferences", {
    version: 1,
    users: {
      [owner.id]: {
        version: 1,
        revision: 1,
        values: {
          backgroundMode: "personal",
          personalBackground: {
            picture: { enabled: true, asset: { src: "assets/startup.webp" } }
          }
        },
        lastWrite: null
      }
    }
  });
  const runtimeModule = await import("../scripts/appearance/runtime.mjs");
  runtimeModule.disposeAppearanceRuntime();
  const api = await runtimeModule.startAppearanceRuntime({ createImage: images.createImage });
  await flush(12);
  assert.ok(images.images.some(image => String(image.src).includes("startup.webp")),
    "runtime startup preloads the saved viewer picture");

  const target = { kind: "viewer", userId: owner.id };
  const read = api.settings.read(target);
  await api.settings.apply({
    target, expectedRevision: read.revision,
    patch: {
      set: {
        personalBackground: {
          texture: { enabled: true, definitionId: "journalinator:texture-grain", scale: 1, strength: 0.4 }
        }
      },
      unset: []
    }
  });
  await flush(12);
  assert.ok(images.images.some(image => String(image.src).includes("grain.svg")),
    "definition-selected texture assets preload after a settings change");
  runtimeModule.disposeAppearanceRuntime();
});

function backgroundEnvelope(src) {
  return {
    version: 1,
    revision: 1,
    values: {
      background: {
        picture: { enabled: true, asset: { src } }
      }
    },
    lastWrite: null
  };
}

test("startup preloads authorized persisted private background assets", async () => {
  const owner = makeUser("PrivateAssetOwner1", { name: "Owner" });
  const env = installFoundry({ user: owner, users: [owner] });
  const containers = await makeContainers(env);
  const workspace = emptyWorkspace();
  workspace.layout.appearance = backgroundEnvelope("assets/private-background.webp");
  workspace.notes["private-placed"] = {
    id: "private-placed", body: "", revision: 0, layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    template: null, attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
    links: [], authorId: owner.id, createdAt: 1, updatedAt: 1, schemaVersion: 2, deleted: null, lastSave: null,
    appearance: {
      version: 1, revision: 1, lastWrite: null,
      values: { note: { material: { image: { enabled: true, asset: { src: "assets/private-note.webp" } } } } }
    }
  };
  await createPrivateWorkspace(containers, owner, workspace);
  const images = createFakeImageFactory();
  const runtimeModule = await import("../scripts/appearance/runtime.mjs");
  runtimeModule.disposeAppearanceRuntime();
  await runtimeModule.startAppearanceRuntime({ createImage: images.createImage });
  await flush(12);
  assert.ok(images.images.some(image => String(image.src).includes("private-background.webp")),
    "authorized private workspace background assets preload at startup");
  assert.ok(images.images.some(image => String(image.src).includes("private-note.webp")),
    "authorized private placed-note assets preload at startup");
  runtimeModule.disposeAppearanceRuntime();
});

test("external viewer and shared-document updates preload newly referenced assets", async () => {
  const owner = makeUser("ReloadOwner00001", { name: "Owner" });
  const images = createFakeImageFactory();
  const { containers, api, runtimeModule } = await setupRuntime({
    user: owner, users: [owner], options: { createImage: images.createImage }
  });

  await game.settings.set(MODULE_ID, "appearancePreferences", {
    version: 1,
    users: {
      [owner.id]: {
        version: 1,
        revision: 1,
        values: {
          backgroundMode: "personal",
          personalBackground: { picture: { enabled: true, asset: { src: "assets/viewer-update.webp" } } },
          placement: {
            note: { material: { image: { enabled: true, asset: { src: "assets/placed-object.webp" } } } }
          }
        },
        lastWrite: null
      }
    }
  });
  Hooks.callAll("updateSetting", { key: "appearancePreferences" });
  await flush(12);
  assert.ok(images.images.some(image => String(image.src).includes("viewer-update.webp")),
    "external viewer settings preload their new picture");
  assert.ok(images.images.some(image => String(image.src).includes("placed-object.webp")),
    "persisted placed-object assets preload as well");
  for (let index = 0; index < images.images.length; index += 1) images.succeed(index, 64, 64);

  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  layout.system.appearance = backgroundEnvelope("assets/shared-update.webp");
  Hooks.callAll("updateJournalEntryPage", layout);
  await flush(12);
  assert.ok(images.images.some(image => String(image.src).includes("shared-update.webp")),
    "remote shared-document updates preload their appearance assets");
  for (let index = 0; index < images.images.length; index += 1) images.succeed(index, 64, 64);

  const placed = await JournalEntryPage.create({
    name: "Placed note", type: `${MODULE_ID}.note`,
    system: {
      schemaVersion: 2, body: "", revision: 0, layout: "plain",
      skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
      attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
      links: [], authorId: owner.id, createdAt: 1, updatedAt: 1, deleted: null, lastSave: null,
      appearance: {
        version: 1, revision: 1, lastWrite: null,
        values: { note: { material: { image: { enabled: true, asset: { src: "assets/placed-note.webp" } } } } }
      }
    }
  }, { parent: containers.shared });
  Hooks.callAll("updateJournalEntryPage", placed);
  await flush(12);
  assert.ok(images.images.some(image => String(image.src).includes("placed-note.webp")),
    "remote updates to a persisted placed note preload its appearance assets");
  void api;
  runtimeModule.disposeAppearanceRuntime();
});

test("unauthorized private targets never start asset loads", async () => {
  const alice = makeUser("NoLeakAlice00001", { name: "Alice" });
  const bob = makeUser("NoLeakBob0000001", { name: "Bob" });
  const env = installFoundry({ user: alice, users: [alice, bob] });
  const containers = await makeContainers(env);
  const workspace = emptyWorkspace();
  workspace.layout.appearance = backgroundEnvelope("assets/secret-bob.webp");
  await createPrivateWorkspace(containers, bob, workspace);
  const images = createFakeImageFactory();
  const runtimeModule = await import("../scripts/appearance/runtime.mjs");
  runtimeModule.disposeAppearanceRuntime();
  await runtimeModule.startAppearanceRuntime({ createImage: images.createImage });
  await flush(12);
  Hooks.callAll("updateJournalEntryPage", containers.shared.pages.get(containers.ids.layoutPage));
  await flush(12);
  assert.equal(images.images.some(image => String(image.src).includes("secret-bob.webp")), false,
    "another user's private assets are never fetched");
  runtimeModule.disposeAppearanceRuntime();
});
