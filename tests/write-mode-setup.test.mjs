import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultWriteMode, initializeWriteMode, offerDirectMode
} from "../scripts/store/write-mode-setup.mjs";
import {
  MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT, WRITE_MODE_RELAY, readWriteMode
} from "../scripts/store/write-mode.mjs";
import { noGmBannerHTML } from "../scripts/app/notices.mjs";
import { Hooks, installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { privateStore } from "../scripts/store/private-store.mjs";

function world(values = {}) {
  const settings = {
    storage: new Map([["world", { getSetting: key => key === MODULE_ID + ".sharedWriteMode" && values.sharedWriteMode }]]),
    get: (_, key) => values[key] ?? (key === "sharedWriteMode" ? defaultWriteMode(settings) : null),
    set: async (_, key, value) => { values[key] = value; }
  };
  return { settings, journal: new Map(), canConfigure: () => true };
}

test("fresh install starts independent and stays independent after creating containers", async () => {
  const values = {};
  const w = world(values);
  assert.equal(readWriteMode(w.settings), "direct");
  assert.equal(await initializeWriteMode(w), "new");
  values.containerIds = { shared: "s" };
  assert.equal(await initializeWriteMode(w), "saved");
  assert.equal(readWriteMode(w.settings), "direct");
  assert.match(noGmBannerHTML(k => k, true), /SetupNeeded/);
});

test("saved choices survive startup and skip the upgrade prompt", async () => {
  for (const sharedWriteMode of ["direct", "gm-relay"]) {
    const w = world({ sharedWriteMode, containerIds: { shared: "s" } });
    assert.equal(await initializeWriteMode(w), "saved");
    await offerDirectMode({ ...w, confirm: () => assert.fail() });
    assert.equal(readWriteMode(w.settings), sharedWriteMode);
  }
});

test("legacy installations stay on relay until a GM opts in", async () => {
  for (const answer of [true, false, null]) {
    const w = world({ containerIds: { shared: "s" } });
    assert.equal(await initializeWriteMode(w), "upgrade");
    assert.equal(readWriteMode(w.settings), "gm-relay");
    await offerDirectMode({ ...w, confirm: () => answer });
    assert.equal(readWriteMode(w.settings), answer ? "direct" : "gm-relay");
    assert.equal(await initializeWriteMode(w), answer == null ? "upgrade" : "saved");
  }
});

test("a stale prompt cannot override a newer choice or a GM handover", async () => {
  const values = { containerIds: { shared: "s" } };
  const w = world(values);
  await offerDirectMode({ ...w, confirm: () => { w.canConfigure = () => false; return true; },
    canConfigure: () => w.canConfigure() });
  assert.equal(values.sharedWriteMode, undefined);
  await offerDirectMode({ ...w, canConfigure: () => true, confirm: () => {
    values.sharedWriteMode = "gm-relay";
    return true;
  } });
  assert.equal(values.sharedWriteMode, "gm-relay");
});

test("orphaned journal or backup cannot silently grant access", async () => {
  const w = world();
  w.journal.set("s", { flags: { [MODULE_ID]: { container: "shared" } } });
  assert.equal(await initializeWriteMode(w), "recovered");
  assert.equal(readWriteMode(w.settings), "gm-relay");
  assert.equal(defaultWriteMode(world({directModeOwnershipBackup:{}}).settings), "gm-relay");
});

async function flushTasks() {
  for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve));
}

test("write-mode change reconciles outboxes independently and fails closed with localized notices", async () => {
  const gm = makeUser("InitModeGM00001", { isGM: true, name: "Mode GM" });
  const alice = makeUser("InitModeAlice001", { name: "Mode Alice" });
  const bob = makeUser("InitModeBob000001", { name: "Mode Bob" });
  const env = installFoundry({ user: gm, users: [gm, alice, bob] });
  const containers = await makeContainers(env);
  containers.private.ownership = { default: 0 };
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  const registrations = new Map();
  game.settings.register = (mod, key, config) => { registrations.set(key, config); };
  game.settings.storage = {
    get: () => ({
      getSetting: key => key === `${MODULE_ID}.${WRITE_MODE_SETTING}`
        ? game.settings.get(MODULE_ID, WRITE_MODE_SETTING) : null
    })
  };
  globalThis.CONFIG = { JournalEntryPage: { dataModels: {} } };
  const Field = class {};
  globalThis.foundry.abstract = { TypeDataModel: class {} };
  globalThis.foundry.data = {
    fields: {
      StringField: Field, DocumentIdField: Field, NumberField: Field,
      BooleanField: Field, ObjectField: Field, SchemaField: Field,
      ArrayField: Field, TypedObjectField: Field
    }
  };
  globalThis.foundry.applications = {
    api: {
      ApplicationV2: class {},
      DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
    }
  };
  await import("../scripts/init.mjs");
  Hooks.callAll("init");
  const onChange = registrations.get(WRITE_MODE_SETTING)?.onChange;
  assert.equal(typeof onChange, "function");

  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const outbox = userId => {
    const binding = privateStore.provisioningRegistry()[userId];
    return containers.private.pages.get(binding.outboxPageId);
  };
  const aliceOutbox = outbox(alice.id);
  const bobOutbox = outbox(bob.id);
  assert.deepEqual(aliceOutbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2
  });

  // Shared rollback refuses a mismatched backup, but stale outbox reader grants are still reduced.
  await game.settings.set(MODULE_ID, "directModeOwnershipBackup", {
    version: 2, status: "active", identity: { sharedId: "another-world" }
  });
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);
  env.notifications.length = 0;
  onChange();
  await flushTasks();
  assert.deepEqual(aliceOutbox.ownership, { default: 0, [alice.id]: 3 });
  assert.deepEqual(bobOutbox.ownership, { default: 0, [bob.id]: 3 });
  assert.equal(env.notifications.some(([level]) => level === "info"), false,
    "shared setup failure is never reported as success");
  assert.ok(env.notifications.some(([level, message]) =>
    level === "error" && message === "Permission setup failed. GM: check console and reload."));

  // A clean mode change succeeds in both reconciliations and reports the normal ready notice.
  await game.settings.set(MODULE_ID, "directModeOwnershipBackup", null);
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  env.notifications.length = 0;
  onChange();
  await flushTasks();
  assert.deepEqual(aliceOutbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2
  });
  assert.ok(env.notifications.some(([level, message]) =>
    level === "info" && message === "Main desk editing permissions are ready."));

  // An outbox write failure suppresses the success notice and shows the localized partial notice.
  const originalBobUpdate = bobOutbox.update.bind(bobOutbox);
  bobOutbox.update = async (changes, options) => {
    if (Object.hasOwn(changes, "ownership")) throw new Error("outbox reader write refused");
    return originalBobUpdate(changes, options);
  };
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);
  env.notifications.length = 0;
  onChange();
  await flushTasks();
  assert.deepEqual(aliceOutbox.ownership, { default: 0, [alice.id]: 3 });
  assert.deepEqual(bobOutbox.ownership, {
    default: 0, [bob.id]: 3, [alice.id]: 2
  });
  assert.equal(env.notifications.some(([level]) => level === "info"), false,
    "partial outbox failure is never announced as success");
  assert.ok(env.notifications.some(([level, message]) =>
    level === "error" && message === "Some private desks need GM repair (see console)."));

  bobOutbox.update = originalBobUpdate;
  env.notifications.length = 0;
  onChange();
  await flushTasks();
  assert.deepEqual(bobOutbox.ownership, { default: 0, [bob.id]: 3 });
  assert.ok(env.notifications.some(([level, message]) =>
    level === "info" && message === "Main desk editing permissions are ready."));
});
