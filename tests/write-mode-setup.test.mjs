import test from "node:test";
import assert from "node:assert/strict";
import { defaultWriteMode, initializeWriteMode, offerDirectMode } from "../scripts/store/write-mode-setup.mjs";
import { MODULE_ID, readWriteMode } from "../scripts/store/write-mode.mjs";
import { noGmBannerHTML } from "../scripts/app/notices.mjs";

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
