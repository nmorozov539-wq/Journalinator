import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser, JournalEntryPage } from "./fake-foundry.mjs";
import { privateStore } from "../scripts/store/private-store.mjs";

const gm = makeUser("ProvisionGM00001", { isGM: true });
const alice = makeUser("ProvisionAlice001");
const bob = makeUser("ProvisionBob00001");
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
const containers = await makeContainers(env);

test("startup provisioning binds separate owner-only pages and repeats without changing data", async () => {
  const first = await privateStore.provisionEligible();
  assert.deepEqual(first.failures, []);
  const entries = privateStore.provisioningRegistry();
  for (const user of [alice, bob]) {
    const binding = entries[user.id];
    const workspace = privateStore.findById(binding.workspacePageId);
    const outbox = containers.private.pages.get(binding.outboxPageId);
    assert.ok(workspace);
    assert.ok(outbox);
    assert.notEqual(workspace.id, outbox.id);
    assert.equal(privateStore.pages().includes(outbox), false);
    assert.deepEqual(workspace.ownership, { default: 0, [user.id]: 3 });
    assert.deepEqual(outbox.ownership, { default: 0, [user.id]: 3 });
  }
  const alicePage = privateStore.findActive(alice.id);
  const data = privateStore.read(alicePage);
  data.layout.subBoards.default.name = "Keep this board";
  await privateStore.save(alicePage, data, 0);
  const ids = [...containers.private.pages.keys()];
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  assert.deepEqual([...containers.private.pages.keys()], ids);
  assert.equal(privateStore.read(alicePage).layout.subBoards.default.name, "Keep this board");
});

test("missing outbox is repaired under its registered ID; missing workspace is refused", async () => {
  const binding = privateStore.provisioningRegistry()[alice.id];
  await containers.private.pages.get(binding.outboxPageId).delete();
  const repaired = await privateStore.provisionFor(alice);
  assert.equal(repaired.outbox.id, binding.outboxPageId);
  assert.deepEqual(repaired.outbox.ownership, { default: 0, [alice.id]: 3 });
  await privateStore.findById(binding.workspacePageId).delete();
  await assert.rejects(privateStore.provisionFor(alice), /registered private workspace is missing/);
  assert.equal(privateStore.findActive(alice.id), null);
});

test("damaged ownership and ambiguous assignments refuse automatic repair", async () => {
  const binding = privateStore.provisioningRegistry()[bob.id];
  const outbox = containers.private.pages.get(binding.outboxPageId);
  await outbox.update({ ownership: { default: 0, [bob.id]: 3, [alice.id]: 3 } }, { recursive: false });
  await assert.rejects(privateStore.provisionFor(bob), /binding conflicts/);
  assert.equal(outbox.ownership[alice.id], 3, "setup must not erase a changed grant silently");
  await outbox.update({ ownership: { default: 0, [bob.id]: 3 } }, { recursive: false });
  const duplicate = await JournalEntryPage.create({
    name: "Conflicting desk", type: "text", ownership: { default: 0, [bob.id]: 3 },
    flags: { "fvtt-journalinator": { private: {
      state: "active", ownerUserId: bob.id, pendingOwnerUserId: null,
      rev: 0, workspace: privateStore.flags(privateStore.findById(binding.workspacePageId)).workspace
    } } }
  }, { parent: containers.private });
  try { await assert.rejects(privateStore.provisionFor(bob), /assignment flags are inconsistent/); }
  finally { await duplicate.delete(); }
});

test("partial outbox creation failure keeps workspace binding and retries once", async () => {
  const carol = makeUser("ProvisionCarol001");
  installFoundry({ user: gm, users: [gm, carol] });
  await makeContainers({ journal: game.journal });
  const original = JournalEntryPage.create;
  JournalEntryPage.create = async (data, options) => {
    if (data.flags?.["fvtt-journalinator"]?.privateOutbox) throw new Error("outbox unavailable");
    return original(data, options);
  };
  try {
    await assert.rejects(privateStore.provisionFor(carol), /outbox unavailable/);
  } finally { JournalEntryPage.create = original; }
  const bound = privateStore.provisioningRegistry()[carol.id];
  assert.ok(bound.workspacePageId);
  assert.equal(bound.outboxPageId, undefined);
  const result = await privateStore.provisionFor(carol);
  assert.equal(result.workspace.id, bound.workspacePageId);
  assert.equal(privateStore.pages().filter(p => privateStore.ownerId(p) === carol.id).length, 1);
  assert.equal(privateStore.outboxes().filter(p => p.flags["fvtt-journalinator"].privateOutbox.ownerUserId === carol.id).length, 1);
});

test("interrupted owner normalization resumes only for initializing pages", async () => {
  const dave = makeUser("ProvisionDave0001");
  const fresh = installFoundry({ user: gm, users: [gm, dave] });
  await makeContainers(fresh);
  const original = JournalEntryPage.create;
  let failed = false;
  JournalEntryPage.create = async (data, options) => {
    const page = await original(data, options);
    if (data.flags?.["fvtt-journalinator"]?.private && !failed) {
      page.ownership[gm.id] = 3;
      const update = page.update.bind(page);
      page.update = async (changes, settings) => {
        if (!failed && changes.ownership) {
          failed = true;
          throw new Error("owner write interrupted");
        }
        return update(changes, settings);
      };
    }
    return page;
  };
  try { await assert.rejects(privateStore.provisionFor(dave), /owner write interrupted/); }
  finally { JournalEntryPage.create = original; }
  assert.equal(privateStore.pages().filter(p => privateStore.ownerId(p) === dave.id).length, 1);
  const result = await privateStore.provisionFor(dave);
  assert.deepEqual(result.workspace.ownership, { default: 0, [dave.id]: 3 });
  assert.equal(privateStore.flags(result.workspace).provisioningState, "ready");
  assert.deepEqual(result.outbox.ownership, { default: 0, [dave.id]: 3 });
  await privateStore.orphanUser(dave.id);
  assert.deepEqual(result.outbox.ownership, { default: 0 });
  assert.equal(result.outbox.flags["fvtt-journalinator"].privateOutbox.ready, false);
  assert.equal(privateStore.provisioningRegistry()[dave.id].workspacePageId,
    result.workspace.id, "automatic orphaning keeps the recovery binding");
});

test("explicit GM detach and reassignment move the registry binding", async () => {
  const eve = makeUser("ProvisionEve00001");
  const frank = makeUser("ProvisionFrank001");
  const fresh = installFoundry({ user: gm, users: [gm, eve, frank] });
  await makeContainers(fresh);
  const original = await privateStore.provisionFor(eve);
  await privateStore.detach(original.workspace);
  assert.equal(privateStore.provisioningRegistry()[eve.id].workspacePageId, null);
  await privateStore.assign(original.workspace, frank.id);
  assert.equal(privateStore.provisioningRegistry()[frank.id].workspacePageId, original.workspace.id);
  await privateStore.accept(original.workspace, frank.id);
  assert.equal(privateStore.activeFor(frank.id).id, original.workspace.id);
  const replacement = await privateStore.provisionFor(eve);
  assert.notEqual(replacement.workspace.id, original.workspace.id);
  assert.equal(privateStore.provisioningRegistry()[eve.id].workspacePageId, replacement.workspace.id);
});
