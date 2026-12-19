import { test } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  FakePage, JournalEntryPage, installFoundry, makeContainers, makeUser
} from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import {
  MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING
} from "../scripts/store/write-mode.mjs";
import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { privateStore as basePrivateStore } from "../scripts/store/private-store.mjs";
import { normalizeSaveClaims } from "../scripts/editor/save-claims.mjs";

let moduleSequence = 0;
let worldSequence = 0;

class MemoryStorage {
  constructor() { this.map = new Map(); }
  get length() { return this.map.size; }
  key(index) { return [...this.map.keys()][index] ?? null; }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
}

class ValueMap extends Map {
  [Symbol.iterator]() { return this.values(); }
}

function detachedSnapshot(page, parent = page?.parent ?? null) {
  return {
    id: page.id,
    _id: page._id,
    name: page.name,
    type: page.type,
    parent,
    ownership: structuredClone(page.ownership ?? {}),
    flags: structuredClone(page.flags ?? {}),
    system: structuredClone(page.system ?? {}),
    async update() { throw new Error("detached snapshot must not be updated"); }
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

async function waitFor(predicate, label = "condition") {
  for (let index = 0; index < 5000; index += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`${label} was not reached`);
}

const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};

function noteSystem(body = "base", authorId = "Round15Alice001") {
  return {
    schemaVersion: 2, body, revision: 0, layout: "plain", skin: { ...SKIN },
    attachment: {
      mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
    },
    links: [], authorId, createdAt: 1, updatedAt: 1, deleted: null, lastSave: null,
    saveClaims: {}
  };
}

/**
 * Two independent private profiles of the same user share one server container and one
 * database hook, but have separate local caches, separate storage and custom module queues.
 * AsyncLocalStorage routes `game` and `localStorage` to the profile that owns the active call,
 * so an awaited operation keeps its own cache even while another profile interleaves.
 */
async function setupPrivateProfiles() {
  worldSequence += 1;
  const suffix = String(worldSequence).padStart(2, "0");
  const gm = makeUser(`R15GM${suffix}0000000000`.slice(0, 16), { isGM: true, name: "GM" });
  const alice = makeUser(`R15Alice${suffix}000000`.slice(0, 16), { name: "Alice" });
  const bob = makeUser(`R15Bob${suffix}00000000`.slice(0, 16), { name: "Bob" });
  const env = installFoundry({ user: gm, users: [gm, alice, bob] });
  const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
  containers.private.ownership = { default: 0 };
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  assert.equal((await reconcileDirectPermissions()).ok, true);
  assert.deepEqual((await basePrivateStore.provisionEligible()).failures, []);

  game.user = bob;
  const bobPage = basePrivateStore.activeFor(bob.id);
  const bobStatus = basePrivateStore.inspectWorkspace(bobPage);
  const made = basePrivateStore.makeNote({
    body: "# Round 15 offer body", layout: "plain", x: 140, y: 160,
    cards: bobStatus.workspace.layout.cards,
    subBoards: bobStatus.workspace.layout.subBoards
  });
  bobStatus.workspace.notes[made.note.id] = made.note;
  bobStatus.workspace.layout.cards[made.note.id] = made.card;
  await basePrivateStore.save(bobPage, bobStatus.workspace, bobStatus.rev, { local: true });

  gm.active = false;
  const socket = await import("../scripts/socket.mjs");
  const sent = await socket.requestEditReply({
    type: "sendPrivateTransfer",
    toUserId: alice.id,
    noteIds: [made.note.id],
    operationId: `R15Offer${suffix}000000`
  });
  assert.equal(sent.type, "privateTransferApplied");
  game.user = alice;
  const item = basePrivateStore.directInbox()[0];
  assert.ok(item, "the direct offer is visible to the recipient");

  const workspacePage = basePrivateStore.activeFor(alice.id);
  const workspaceStatus = basePrivateStore.inspectWorkspace(workspacePage);
  const workspaceRev = workspaceStatus.rev;
  const workspace = workspaceStatus.workspace;

  const baseGame = globalThis.game;
  const baseStorage = globalThis.localStorage;
  const originalGameDescriptor = Object.getOwnPropertyDescriptor(globalThis, "game");
  const originalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const originalFakeDatabase = Object.getOwnPropertyDescriptor(FakePage, "database");
  const originalJournalDatabase = Object.getOwnPropertyDescriptor(JournalEntryPage, "database");
  let originalLocksDescriptor = null;
  let locksOverridden = false;
  try {
    originalLocksDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, "locks");
    Object.defineProperty(globalThis.navigator, "locks", {
      configurable: true, writable: true, value: undefined
    });
    locksOverridden = true;
  } catch { locksOverridden = false; }
  const als = new AsyncLocalStorage();

  const database = {
    async get(_DocumentClass, { query } = {}) {
      const context = als.getStore();
      const id = query?._id;
      if (context?.onDatabaseGet) {
        const outcome = await context.onDatabaseGet({ id, context });
        if (outcome !== undefined) return outcome;
      }
      const page = containers.private.pages.get(id)
        ?? [...containers.private.pages.values()].find(candidate =>
          candidate.id === id) ?? null;
      return page ? [detachedSnapshot(page)] : [];
    }
  };

  // Import each module asynchronously before creating its profile.
  const make = async label => {
    moduleSequence += 1;
    const module = await import(`../scripts/store/private-store.mjs?round15=${moduleSequence}`);
    const profile = {
      label, module, local: null, storage: new MemoryStorage(), game: null,
      onDatabaseGet: null, beforePageUpdate: null
    };
    const local = {
      id: containers.private.id, name: containers.private.name,
      flags: structuredClone(containers.private.flags ?? {}),
      ownership: structuredClone(containers.private.ownership ?? {}),
      pages: new ValueMap()
    };
    profile.local = local;
    const originalJournal = baseGame.journal;
    const localJournal = {
      get(id) {
        if (id === containers.private.id) return local;
        return originalJournal.get?.(id);
      }
    };
    profile.game = new Proxy(baseGame, {
      get(target, property) {
        if (property === "journal") return localJournal;
        return Reflect.get(target, property, target);
      },
      set(target, property, value) {
        return Reflect.set(target, property, value, target);
      }
    });
    for (const serverPage of containers.private.pages.values()) {
      const live = new FakePage({
        _id: serverPage.id, name: serverPage.name, type: serverPage.type,
        ownership: structuredClone(serverPage.ownership ?? {}),
        flags: structuredClone(serverPage.flags ?? {}),
        system: structuredClone(serverPage.system ?? {})
      }, local);
      const baseUpdate = live.update.bind(live);
      live.update = async function update(changes, options = {}) {
        if (profile.beforePageUpdate) {
          const outcome = await profile.beforePageUpdate({
            changes, live, serverPage: containers.private.pages.get(serverPage.id), options
          });
          if (outcome !== undefined) return outcome;
        }
        const serverPageNow = containers.private.pages.get(serverPage.id) ?? null;
        if (!serverPageNow) return null;
        const result = await serverPageNow.update(changes, options);
        await baseUpdate(changes, options);
        return result === null || result === false ? result : live;
      };
      local.pages.set(serverPage.id, live);
    }
    return profile;
  };

  Object.defineProperty(globalThis, "game", {
    configurable: true,
    get() { return als.getStore()?.game ?? baseGame; },
    set(value) {
      Object.defineProperty(globalThis, "game", {
        configurable: true, writable: true, value
      });
    }
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() { return als.getStore()?.storage ?? baseStorage; }
  });
  FakePage.database = database;
  JournalEntryPage.database = database;

  function run(profile, action) { return als.run(profile, action); }
  function restore() {
    for (const [target, key, descriptor] of [
      [globalThis, "game", originalGameDescriptor],
      [globalThis, "localStorage", originalStorageDescriptor]
    ]) {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else delete target[key];
    }
    if (originalFakeDatabase) Object.defineProperty(FakePage, "database", originalFakeDatabase);
    else delete FakePage.database;
    if (originalJournalDatabase) {
      Object.defineProperty(JournalEntryPage, "database", originalJournalDatabase);
    } else delete JournalEntryPage.database;
    if (locksOverridden) {
      if (originalLocksDescriptor) {
        Object.defineProperty(globalThis.navigator, "locks", originalLocksDescriptor);
      } else delete globalThis.navigator.locks;
    }
  }
  return {
    env, gm, alice, bob, containers, item, workspacePage, workspaceRev, workspace,
    make, run, restore
  };
}

function workspaceWithBody(workspace, body) {
  const copy = structuredClone(workspace);
  let hash = 0x811c9dc5;
  for (let index = 0; index < body.length; index += 1) {
    hash ^= body.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const noteId = `R15Saved${(hash >>> 0).toString(16).padStart(8, "0")}`;
  const card = {
    x: 260, y: 220, boardId: "default",
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: { x: 380, y: 220 }, rotation: 0,
    ports: ["left", "right"], anchors: {}
  };
  copy.notes[noteId] = {
    schemaVersion: 2, id: noteId, body, revision: 0, layout: "plain",
    skin: { ...SKIN }, attachment: {
      mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
    },
    links: [], authorId: "Round15Alice001", createdAt: 1, updatedAt: 1,
    deleted: null, lastSave: null
  };
  copy.layout.cards[noteId] = card;
  return copy;
}

async function setupSharedProfiles() {
  worldSequence += 1;
  const suffix = String(worldSequence).padStart(2, "0");
  const gm = makeUser(`R15SGM${suffix}000000000`.slice(0, 16), { isGM: true, name: "GM" });
  const alice = makeUser(`R15SAlice${suffix}00000`.slice(0, 16), { name: "Alice" });
  const env = installFoundry({ user: gm, users: [gm, alice] });
  const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  assert.equal((await reconcileDirectPermissions()).ok, true);
  game.user = alice;
  gm.active = false;
  const serverShared = containers.shared;
  const serverNote = await JournalEntryPage.create({
    _id: "R15SharedNote001", name: "jn-note-R15SharedNote001",
    type: `${MODULE_ID}.note`,
    ownership: { default: -1, [alice.id]: 3, [gm.id]: 3 },
    system: noteSystem("base", alice.id)
  }, { parent: serverShared, keepId: true });

  const originalDatabase = Object.getOwnPropertyDescriptor(JournalEntryPage, "database");
  JournalEntryPage.database = {
    async get(_DocumentClass, { query } = {}) {
      const id = query?._id;
      const page = id === serverNote.id ? serverNote
        : serverShared.pages.get(id) ?? null;
      return page ? [detachedSnapshot(page, serverShared)] : [];
    }
  };

  const createClient = async label => {
    moduleSequence += 1;
    const module = await import(`../scripts/socket/direct-editor.mjs?round15=${moduleSequence}`);
    module.setDirectSaveSettleMsForTests(0);
    const shared = {
      id: serverShared.id, name: serverShared.name,
      flags: structuredClone(serverShared.flags ?? {}),
      ownership: structuredClone(serverShared.ownership ?? {}),
      pages: new Map()
    };
    const live = new FakePage({
      _id: serverNote.id, name: serverNote.name, type: serverNote.type,
      ownership: structuredClone(serverNote.ownership ?? {}),
      flags: structuredClone(serverNote.flags ?? {}),
      system: structuredClone(serverNote.system ?? {})
    }, shared);
    const baseUpdate = live.update.bind(live);
    live.update = async changes => {
      const result = await serverNote.update(changes);
      await baseUpdate(changes);
      return result === null || result === false ? result : live;
    };
    shared.pages.set(live.id, live);
    return { label, shared, live, module };
  };
  function restore() {
    if (originalDatabase) Object.defineProperty(JournalEntryPage, "database", originalDatabase);
    else delete JournalEntryPage.database;
  }
  return { env, gm, alice, containers, serverNote, createClient, restore };
}

test("private independent profiles: delayed save stops before overwriting an acknowledged accept", async () => {
  const world = await setupPrivateProfiles();
  try {
    const acceptProfile = await world.make("accept");
    const saveProfile = await world.make("save");
    const parked = deferred();
    const release = deferred();
    let gated = false;
    let workspaceReads = 0;
    acceptProfile.onDatabaseGet = async ({ id }) => {
      if (id === world.workspacePage.id) workspaceReads += 1;
      if (!gated && workspaceReads >= 3 && id !== world.workspacePage.id) {
        gated = true;
        parked.resolve();
        await release.promise;
      }
    };
    const acceptPromise = world.run(acceptProfile, () =>
      acceptProfile.module.privateStore.acceptDirectTransfer(
        world.item.id, world.item.fingerprint, world.alice.id
      ));
    await parked.promise;
    const savePage = saveProfile.local.pages.get(world.workspacePage.id);
    const saveResult = await world.run(saveProfile, () =>
      saveProfile.module.privateStore.save(
        savePage, workspaceWithBody(world.workspace, "# Saved while accept waited"),
        world.workspaceRev, { origin: "client" }
      ));
    assert.equal(saveResult.rev, world.workspaceRev + 1);
    release.resolve();
    await assert.rejects(acceptPromise, /changed in another tab|another session|conflict/i);
    const serverPage = world.containers.private.pages.get(world.workspacePage.id);
    assert.equal(serverPage.flags[MODULE_ID].private.rev, world.workspaceRev + 1,
      "the accepted page never advances the workspace revision twice");
    const persisted = basePrivateStore.inspectWorkspace(serverPage).workspace;
    assert.equal(Object.values(persisted.notes)
      .some(note => note.body === "# Saved while accept waited"), true,
    "the acknowledged save text must survive the delayed accept");
    assert.equal((serverPage.flags[MODULE_ID].private.acceptedTransfers ?? [])
      .includes(world.item.fingerprint), false, "a rejected accept writes no receipt");
    assert.deepEqual(basePrivateStore.directInbox().map(entry => entry.id), [world.item.id],
      "the unaccepted offer remains retryable");

    // Reload fresh profiles and retry: the import lands on top of the acknowledged save.
    const retryProfile = await world.make("retry");
    const retried = await world.run(retryProfile, () =>
      retryProfile.module.privateStore.acceptDirectTransfer(
        world.item.id, world.item.fingerprint, world.alice.id
      ));
    assert.equal(retried.alreadyAccepted, false);
    const reloaded = basePrivateStore.inspectWorkspace(serverPage).workspace;
    assert.equal(Object.values(reloaded.notes)
      .some(note => note.body === "# Saved while accept waited"), true,
    "retry keeps the saved text");
    assert.equal(Object.values(reloaded.notes)
      .some(note => note.body === "# Round 15 offer body"), true,
    "retry imports the offered copy");
    assert.equal(serverPage.flags[MODULE_ID].private.acceptedTransfers
      .includes(world.item.fingerprint), true);
  } finally {
    world.restore();
  }
});

test("private independent profiles: delayed save cannot overwrite an acknowledged accept", async () => {
  const world = await setupPrivateProfiles();
  try {
    const acceptProfile = await world.make("accept");
    const saveProfile = await world.make("save");
    const parked = deferred();
    const release = deferred();
    let gated = false;
    saveProfile.onDatabaseGet = async ({ id }) => {
      if (!gated && id === world.workspacePage.id) {
        gated = true;
        const snapshot = containersSnapshot(world, id);
        parked.resolve();
        await release.promise;
        return [snapshot];
      }
    };
    const savePage = saveProfile.local.pages.get(world.workspacePage.id);
    const savePromise = world.run(saveProfile, () =>
      saveProfile.module.privateStore.save(
        savePage, workspaceWithBody(world.workspace, "# Delayed save after accept"),
        world.workspaceRev, { origin: "client" }
      ));
    await parked.promise;
    const accepted = await world.run(acceptProfile, () =>
      acceptProfile.module.privateStore.acceptDirectTransfer(
        world.item.id, world.item.fingerprint, world.alice.id
      ));
    assert.equal(accepted.alreadyAccepted, false);
    release.resolve();
    await assert.rejects(savePromise, /changed in another tab|another session|conflict/i);
    const serverPage = world.containers.private.pages.get(world.workspacePage.id);
    const persisted = basePrivateStore.inspectWorkspace(serverPage).workspace;
    assert.equal(Object.values(persisted.notes)
      .some(note => note.body === "# Round 15 offer body"), true,
    "the accepted copy stays durable");
    assert.equal(Object.values(persisted.notes)
      .some(note => note.body === "# Delayed save after accept"), false,
    "the stale save never lands after its rejection");
    assert.equal(serverPage.flags[MODULE_ID].private.acceptedTransfers
      .includes(world.item.fingerprint), true);
    assert.equal(serverPage.flags[MODULE_ID].private.rev, world.workspaceRev + 1);
    // Reload and retry the rejected save from fresh state: its text is preserved.
    const reloadProfile = await world.make("reload");
    const reloadPage = reloadProfile.local.pages.get(world.workspacePage.id);
    const reloadStatus = reloadProfile.module.privateStore.inspectWorkspace(reloadPage);
    const saved = await world.run(reloadProfile, () =>
      reloadProfile.module.privateStore.save(
        reloadPage, workspaceWithBody(reloadStatus.workspace, "# Delayed save after accept"),
        reloadStatus.rev, { origin: "client" }
      ));
    assert.equal(saved.rev, world.workspaceRev + 2);
    const final = basePrivateStore.inspectWorkspace(serverPage).workspace;
    assert.equal(Object.values(final.notes)
      .some(note => note.body === "# Delayed save after accept"), true);
    assert.equal(Object.values(final.notes)
      .some(note => note.body === "# Round 15 offer body"), true);
  } finally {
    world.restore();
  }
});

function containersSnapshot(world, id) {
  const page = world.containers.private.pages.get(id);
  return detachedSnapshot(page, page?.parent ?? null);
}

test("private independent profiles: delayed accept cannot import after a decline ack", async () => {
  const world = await setupPrivateProfiles();
  try {
    const acceptProfile = await world.make("accept");
    const declineProfile = await world.make("decline");
    const parked = deferred();
    const release = deferred();
    let gated = false;
    acceptProfile.onDatabaseGet = async ({ id }) => {
      if (!gated && id === world.workspacePage.id) {
        gated = true;
        parked.resolve();
        await release.promise;
      }
    };
    const acceptPromise = world.run(acceptProfile, () =>
      acceptProfile.module.privateStore.acceptDirectTransfer(
        world.item.id, world.item.fingerprint, world.alice.id
      ));
    await parked.promise;
    const declined = await world.run(declineProfile, () =>
      declineProfile.module.privateStore.declineDirectTransfer(
        world.item.id, world.item.fingerprint, world.alice.id
      ));
    assert.equal(declined.alreadyDeclined, false);
    release.resolve();
    await assert.rejects(acceptPromise, /stale|no longer|changed/i);
    const serverPage = world.containers.private.pages.get(world.workspacePage.id);
    const persisted = basePrivateStore.inspectWorkspace(serverPage).workspace;
    assert.equal(Object.values(persisted.notes)
      .some(note => note.body === "# Round 15 offer body"), false,
    "a declined offer is never imported by a delayed accept");
    assert.equal((serverPage.flags[MODULE_ID].private.acceptedTransfers ?? [])
      .includes(world.item.fingerprint), false);
    const outboxPage = world.containers.private.pages.get(
      basePrivateStore.provisioningRegistry()[world.alice.id].outboxPageId
    );
    const decisions = outboxPage.flags[MODULE_ID].directTransferOutbox?.decisions ?? {};
    assert.equal(decisions[world.item.id]?.decision, "declined");
    assert.deepEqual(basePrivateStore.directInbox(), []);
  } finally {
    world.restore();
  }
});

test("private independent profiles: competing save blocked by a concurrent accept keeps its work recoverable", async () => {
  const world = await setupPrivateProfiles();
  try {
    const first = await world.make("first-save");
    const second = await world.make("second-save");
    const parked = deferred();
    const release = deferred();
    let gated = false;
    second.onDatabaseGet = async ({ id }) => {
      if (!gated && id === world.workspacePage.id) {
        gated = true;
        const snapshot = containersSnapshot(world, id);
        parked.resolve();
        await release.promise;
        return [snapshot];
      }
    };
    const firstPage = first.local.pages.get(world.workspacePage.id);
    const secondPage = second.local.pages.get(world.workspacePage.id);
    const firstSave = world.run(first, () =>
      first.module.privateStore.save(
        firstPage, workspaceWithBody(world.workspace, "# First acknowledged save"),
        world.workspaceRev, { origin: "client" }
      ));
    assert.equal((await firstSave).rev, world.workspaceRev + 1);
    const staleSave = world.run(second, () =>
      second.module.privateStore.save(
        secondPage, workspaceWithBody(world.workspace, "# Stale competing save"),
        world.workspaceRev, { origin: "client" }
      ));
    await parked.promise;
    release.resolve();
    await assert.rejects(staleSave, /changed in another tab|another session|conflict/i);
    const serverPage = world.containers.private.pages.get(world.workspacePage.id);
    const persisted = basePrivateStore.inspectWorkspace(serverPage).workspace;
    assert.equal(Object.values(persisted.notes)
      .some(note => note.body === "# First acknowledged save"), true);
    assert.equal(Object.values(persisted.notes)
      .some(note => note.body === "# Stale competing save"), false);
    assert.equal(serverPage.flags[MODULE_ID].private.rev, world.workspaceRev + 1);
  } finally {
    world.restore();
  }
});

test("private independent profiles: decline delayed past an accept ack repairs consent without losing notes", async () => {
  const world = await setupPrivateProfiles();
  try {
    const acceptProfile = await world.make("accept");
    const declineProfile = await world.make("decline");
    const parked = deferred();
    const release = deferred();
    let gated = false;
    declineProfile.onDatabaseGet = async ({ id }) => {
      if (!gated && id === world.workspacePage.id) {
        gated = true;
        parked.resolve();
        await release.promise;
      }
    };
    const declinePromise = world.run(declineProfile, () =>
      declineProfile.module.privateStore.declineDirectTransfer(
        world.item.id, world.item.fingerprint, world.alice.id
      ));
    await parked.promise;
    const accepted = await world.run(acceptProfile, () =>
      acceptProfile.module.privateStore.acceptDirectTransfer(
        world.item.id, world.item.fingerprint, world.alice.id
      ));
    assert.equal(accepted.alreadyAccepted, false);
    release.resolve();
    await assert.rejects(declinePromise, /stale|no longer|changed/i);
    const serverPage = world.containers.private.pages.get(world.workspacePage.id);
    const persisted = basePrivateStore.inspectWorkspace(serverPage).workspace;
    assert.equal(Object.values(persisted.notes)
      .some(note => note.body === "# Round 15 offer body"), true);
    assert.equal(serverPage.flags[MODULE_ID].private.acceptedTransfers
      .includes(world.item.fingerprint), true);
    const outboxPage = world.containers.private.pages.get(
      basePrivateStore.provisioningRegistry()[world.alice.id].outboxPageId
    );
    const decisions = outboxPage.flags[MODULE_ID].directTransferOutbox?.decisions ?? {};
    assert.equal(decisions[world.item.id]?.decision, "accepted",
      "the accepted decision remains authoritative after the delayed decline");
  } finally {
    world.restore();
  }
});

test("private independent profiles: save and decline keep receipts and text in both orderings", async () => {
  for (const ordering of ["save-first", "decline-first"]) {
    const world = await setupPrivateProfiles();
    try {
      const saveProfile = await world.make("save");
      const declineProfile = await world.make("decline");
      const savePage = saveProfile.local.pages.get(world.workspacePage.id);
      const runSave = () => world.run(saveProfile, () =>
        saveProfile.module.privateStore.save(
          savePage, workspaceWithBody(world.workspace, `# ${ordering} saved text`),
          world.workspaceRev, { origin: "client" }
        ));
      if (ordering === "save-first") {
        assert.equal((await runSave()).rev, world.workspaceRev + 1);
        const declined = await world.run(declineProfile, () =>
          declineProfile.module.privateStore.declineDirectTransfer(
            world.item.id, world.item.fingerprint, world.alice.id
          ));
        assert.equal(declined.alreadyDeclined, false);
      } else {
        const parked = deferred();
        const release = deferred();
        let gated = false;
        saveProfile.onDatabaseGet = async ({ id }) => {
          if (!gated && id === world.workspacePage.id) {
            gated = true;
            const snapshot = containersSnapshot(world, id);
            parked.resolve();
            await release.promise;
            return [snapshot];
          }
        };
        const savePromise = runSave();
        await parked.promise;
        const declined = await world.run(declineProfile, () =>
          declineProfile.module.privateStore.declineDirectTransfer(
            world.item.id, world.item.fingerprint, world.alice.id
          ));
        assert.equal(declined.alreadyDeclined, false);
        release.resolve();
        assert.equal((await savePromise).rev, world.workspaceRev + 1);
      }
      const serverPage = world.containers.private.pages.get(world.workspacePage.id);
      const persisted = basePrivateStore.inspectWorkspace(serverPage).workspace;
      assert.equal(Object.values(persisted.notes)
        .some(note => note.body === `# ${ordering} saved text`), true);
      assert.equal((serverPage.flags[MODULE_ID].private.acceptedTransfers ?? [])
        .includes(world.item.fingerprint), false);
      const outboxPage = world.containers.private.pages.get(
        basePrivateStore.provisioningRegistry()[world.alice.id].outboxPageId
      );
      const decisions = outboxPage.flags[MODULE_ID].directTransferOutbox?.decisions ?? {};
      assert.equal(decisions[world.item.id]?.decision, "declined");
      assert.deepEqual(basePrivateStore.directInbox(), []);
    } finally {
      world.restore();
    }
  }
});

test("shared direct editor: ordinary saves make zero database reads", async () => {
  const world = await setupSharedProfiles();
  try {
    const client = await world.createClient("zero-read");
    const grant = await client.module.handleDirectBegin(client.shared,
      { noteId: world.serverNote.id, clientSessionId: "zero-read" },
      "begin-zero", world.alice.id);
    assert.equal(grant.type, "noteEditGranted");
    let reads = 0;
    JournalEntryPage.database.get = async () => { reads += 1; throw new Error("unexpected read"); };
    const saved = await client.module.handleDirectSave(client.shared, {
      noteId: world.serverNote.id, lease: grant.lease, sequence: 1,
      baseRevision: 0, baseBody: "base", body: "Saved without read",
      geometry: null, eventIds: []
    }, "save-zero", world.alice.id);
    assert.equal(saved.type, "noteSaveAck");
    assert.equal(reads, 0);
    assert.equal(world.serverNote.system.body, "Saved without read");
  } finally { world.restore(); }
});

test("shared direct editor: equal revision but different base text preserves losing draft", async () => {
  const world = await setupSharedProfiles();
  try {
    const client = await world.createClient("equal-revision");
    const grant = await client.module.handleDirectBegin(client.shared,
      { noteId: world.serverNote.id, clientSessionId: "equal-revision" },
      "begin-equal", world.alice.id);
    assert.equal(grant.type, "noteEditGranted");
    client.live.system.body = "peer text";
    const saved = await client.module.handleDirectSave(client.shared, {
      noteId: world.serverNote.id, lease: grant.lease, sequence: 1,
      baseRevision: 0, baseBody: "base", body: "local draft",
      geometry: null, eventIds: []
    }, "save-equal", world.alice.id);
    assert.equal(saved.type, "noteSaveRejected");
    assert.equal(saved.reason, "staleRevision");
    assert.equal(world.serverNote.system.body, "base");
    const claim = Object.values(world.serverNote.system.saveClaims ?? {})
      .find(entry => entry?.requestId === "save-equal");
    assert.equal(claim?.body, "local draft");
    assert.equal(claim?.unresolved, true);
  } finally { world.restore(); }
});

test("shared direct editor: independent stale replicas retain claims but cannot prevent overwrite", async () => {
  const world = await setupSharedProfiles();
  try {
    const first = await world.createClient("first");
    const second = await world.createClient("second");
    const a = await first.module.handleDirectBegin(first.shared,
      { noteId: world.serverNote.id, clientSessionId: "race-first" }, "begin-a", world.alice.id);
    const b = await second.module.handleDirectBegin(second.shared,
      { noteId: world.serverNote.id, clientSessionId: "race-second" }, "begin-b", world.alice.id);
    assert.equal(a.type, "noteEditGranted");
    assert.equal(b.type, "noteEditGranted");
    const firstSave = await first.module.handleDirectSave(first.shared, {
      noteId: world.serverNote.id, lease: a.lease, sequence: 1,
      baseRevision: 0, baseBody: "base", body: "first body", geometry: null, eventIds: []
    }, "save-a", world.alice.id);
    assert.equal(firstSave.type, "noteSaveAck");
    const secondSave = await second.module.handleDirectSave(second.shared, {
      noteId: world.serverNote.id, lease: b.lease, sequence: 1,
      baseRevision: 0, baseBody: "base", body: "second body", geometry: null, eventIds: []
    }, "save-b", world.alice.id);
    assert.equal(secondSave.type, "noteSaveAck");
    assert.equal(world.serverNote.system.body, "second body");
    assert.equal(world.serverNote.system.saveClaims["race-first"]?.body, "first body");
    assert.equal(world.serverNote.system.saveClaims["race-second"]?.body, "second body");
  } finally { world.restore(); }
});

test("shared direct editor: disconnect invalidates lease and checks fresh state before reacquisition", async () => {
  const world = await setupSharedProfiles();
  try {
    const client = await world.createClient("handoff");
    const grant = await client.module.handleDirectBegin(client.shared,
      { noteId: world.serverNote.id, clientSessionId: "handoff" },
      "begin-handoff", world.alice.id);
    assert.equal(grant.type, "noteEditGranted");
    client.module.invalidateDirectEditSessions();
    const blocked = await client.module.handleDirectSave(client.shared, {
      noteId: world.serverNote.id, lease: grant.lease, sequence: 1,
      baseRevision: 0, baseBody: "base", body: "offline draft", geometry: null, eventIds: []
    }, "save-offline", world.alice.id);
    assert.equal(blocked.reason, "leaseLost");
    const offline = await client.module.handleDirectBegin(client.shared,
      { noteId: world.serverNote.id, clientSessionId: "handoff-2" },
      "begin-offline", world.alice.id);
    assert.equal(offline.type, "noteEditDenied");
    client.module.restoreDirectEditConnection();
    await world.serverNote.update({ "system.body": "peer handoff text", "system.revision": 1 });
    const stale = await client.module.handleDirectBegin(client.shared,
      { noteId: world.serverNote.id, clientSessionId: "handoff-2" },
      "begin-stale", world.alice.id);
    assert.equal(stale.type, "noteEditDenied");
    assert.equal(stale.reason, "uncertain");
    assert.equal(world.serverNote.system.body, "peer handoff text");
    client.live.system.body = "peer handoff text";
    client.live.system.revision = 1;
    const fresh = await client.module.handleDirectBegin(client.shared,
      { noteId: world.serverNote.id, clientSessionId: "handoff-3" },
      "begin-fresh", world.alice.id);
    assert.equal(fresh.type, "noteEditGranted");
  } finally { world.restore(); }
});

test("shared direct editor: competing active owners stop local writes without replying", async () => {
  const world = await setupSharedProfiles();
  try {
    const client = await world.createClient("collision");
    const grant = await client.module.handleDirectBegin(client.shared,
      { noteId: world.serverNote.id, clientSessionId: "collision" },
      "begin-collision", world.alice.id);
    assert.equal(grant.type, "noteEditGranted");
    let echoes = 0;
    const oldEmit = game.socket.emit;
    game.socket.emit = () => { echoes += 1; };
    try {
      client.module.receiveDirectEditSession({
        action: "active", noteId: world.serverNote.id,
        userId: world.alice.id, clientSessionId: "competing",
        token: "0123456789abcdef0123456789abcdef"
      }, world.alice.id);
      assert.equal(echoes, 0);
      const stopped = await client.module.handleDirectSave(client.shared, {
        noteId: world.serverNote.id, lease: grant.lease, sequence: 1,
        baseRevision: 0, baseBody: "base", body: "must stay draft",
        geometry: null, eventIds: []
      }, "save-collision", world.alice.id);
      assert.equal(stopped.reason, "leaseLost");
      assert.equal(world.serverNote.system.body, "base");
    } finally { game.socket.emit = oldEmit; }
  } finally { world.restore(); }
});

test("shared direct editor: reconnect checks a note that was not open at disconnect", async () => {
  const world = await setupSharedProfiles();
  try {
    const client = await world.createClient("unopened");
    client.module.invalidateDirectEditSessions();
    client.module.restoreDirectEditConnection();
    await world.serverNote.update({ "system.body": "missed while offline", "system.revision": 1 });
    const denied = await client.module.handleDirectBegin(client.shared,
      { noteId: world.serverNote.id, clientSessionId: "unopened" },
      "begin-unopened", world.alice.id);
    assert.equal(denied.type, "noteEditDenied");
    assert.equal(denied.reason, "uncertain");
    assert.equal(client.live.system.body, "base");
  } finally { world.restore(); }
});

test("shared direct editor: reconnect during exceptional read cannot grant an old candidate", async () => {
  const world = await setupSharedProfiles();
  try {
    const client = await world.createClient("second-disconnect");
    client.module.invalidateDirectEditSessions();
    client.module.restoreDirectEditConnection();
    const database = JournalEntryPage.database;
    const originalGet = database.get;
    const reached = deferred();
    const release = deferred();
    database.get = async (...args) => {
      reached.resolve();
      await release.promise;
      return originalGet(...args);
    };
    try {
      const pending = client.module.handleDirectBegin(client.shared,
        { noteId: world.serverNote.id, clientSessionId: "second-disconnect" },
        "begin-second-disconnect", world.alice.id);
      await reached.promise;
      client.module.invalidateDirectEditSessions();
      client.module.restoreDirectEditConnection();
      release.resolve();
      const denied = await pending;
      assert.equal(denied.type, "noteEditDenied");
      assert.equal(denied.reason, "uncertain");
      assert.equal(client.module.directEditOwner(world.serverNote.id), null);
    } finally { database.get = originalGet; release.resolve(); }
  } finally { world.restore(); }
});
