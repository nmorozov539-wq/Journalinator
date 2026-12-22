import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser, JournalEntryPage } from "./fake-foundry.mjs";
import { privateStore } from "../scripts/store/private-store.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";

const MODULE_ID = "fvtt-journalinator";
const WRITE_MODE_SETTING = "sharedWriteMode";
const WRITE_MODE_DIRECT = "direct";

function wrapMethod(target, name, factory) {
  const hadOwn = Object.hasOwn(target, name);
  const previous = target[name];
  target[name] = factory(previous.bind(target));
  return () => {
    if (hadOwn) target[name] = previous;
    else delete target[name];
  };
}

async function freshDirect(players, { gmActive = true } = {}) {
  const gm = makeUser("DirectOutboxGM01", { isGM: true, name: "Direct GM" });
  gm.active = gmActive;
  const env = installFoundry({ user: gm, users: [gm, ...players] });
  const containers = await makeContainers(env);
  // Model the real GM-only private parent rather than a missing ownership map.
  containers.private.ownership = { default: 0 };
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  return { gm, env, containers };
}

function ownOutbox(userId) {
  const binding = privateStore.provisioningRegistry()[userId];
  return binding?.outboxPageId
    ? game.journal.get(game.settings.get(MODULE_ID, "containerIds").private)
      ?.pages?.get?.(binding.outboxPageId) ?? null
    : null;
}

function trackWrites(container) {
  let count = 0;
  const restore = [];
  for (const page of container.pages.values()) {
    restore.push(wrapMethod(page, "update", original => async (...args) => {
      count += 1;
      return original(...args);
    }));
  }
  restore.push(wrapMethod(container, "update", original => async (...args) => {
    count += 1;
    return original(...args);
  }));
  return { get count() { return count; }, restore() { for (const fn of restore) fn(); } };
}

test("actual two-player direct setup grants explicit observers on outboxes only and discovers peers with GM offline", async () => {
  const alice = makeUser("DirectAlice0001", { name: "Alice" });
  const bob = makeUser("DirectBob00001", { name: "Bob" });
  const { gm, containers } = await freshDirect([alice, bob]);
  containers.private.pages.clear();
  const setup = await reconcileDirectPermissions();
  assert.equal(setup.ok, true);
  const parentBefore = structuredClone(containers.private.ownership);

  const result = await privateStore.provisionEligible();
  assert.deepEqual(result.failures, []);
  const aliceBinding = privateStore.provisioningRegistry()[alice.id];
  const bobBinding = privateStore.provisioningRegistry()[bob.id];
  const aliceOutbox = containers.private.pages.get(aliceBinding.outboxPageId);
  const bobOutbox = containers.private.pages.get(bobBinding.outboxPageId);
  const aliceWorkspace = containers.private.pages.get(aliceBinding.workspacePageId);
  const bobWorkspace = containers.private.pages.get(bobBinding.workspacePageId);

  assert.deepEqual(aliceOutbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2
  });
  assert.deepEqual(bobOutbox.ownership, {
    default: 0, [bob.id]: 3, [alice.id]: 2
  });
  assert.equal(aliceOutbox.flags[MODULE_ID].privateOutbox.ready, true);
  assert.equal(bobOutbox.flags[MODULE_ID].privateOutbox.ready, true);
  assert.deepEqual(aliceWorkspace.ownership, { default: 0, [alice.id]: 3 });
  assert.deepEqual(bobWorkspace.ownership, { default: 0, [bob.id]: 3 });
  assert.deepEqual(containers.private.ownership, parentBefore,
    "direct reader grants never broaden the private parent");
  assert.equal(privateStore.pages().includes(aliceOutbox), false);
  assert.equal(privateStore.pages().includes(bobOutbox), false);

  // GM is offline; an ordinary participating player can validate a peer's outbox and
  // discover that peer without touching the peer's workspace contents.
  gm.active = false;
  assert.equal(game.users.activeGM, null);
  const bobWorkspaceFlags = bobWorkspace.flags[MODULE_ID].private;
  Object.defineProperty(bobWorkspaceFlags, "workspace", {
    configurable: true,
    get() { throw new Error("workspace contents must not be read during discovery"); }
  });
  game.user = alice;

  const lookup = privateStore.trustedOutbox(bob.id);
  assert.ok(lookup);
  assert.equal(lookup.userId, bob.id);
  assert.equal(lookup.ownerUserId, bob.id);
  assert.equal(lookup.outboxPageId, bobOutbox.id);
  assert.equal(lookup.workspacePageId, bobWorkspace.id);
  assert.equal(lookup.page, bobOutbox);
  const byPage = privateStore.trustedOutboxByPage(bobOutbox.id);
  assert.equal(byPage.userId, bob.id);
  const peers = privateStore.eligibleOutboxRecipients();
  assert.deepEqual(peers.map(peer => peer.userId), [bob.id]);
  assert.equal(peers[0].outboxPageId, bobOutbox.id);
  assert.equal(peers[0].workspacePageId, bobWorkspace.id);
  assert.equal(Object.hasOwn(peers[0], "workspace"), false,
    "recipient discovery returns only the outbox descriptor, never workspace data");
});

test("direct reader roster reconciles trusted offline players, joins, role changes and removal", async () => {
  const alice = makeUser("RosterAlice0001", { name: "Alice" });
  const bob = makeUser("RosterBob000001", { name: "Bob" });
  const carol = makeUser("RosterCarol0001", { role: 0, name: "Carol" });
  const dave = makeUser("RosterDave00001", { role: 2, name: "Dave" });
  dave.active = false;
  const { containers } = await freshDirect([alice, bob, carol, dave]);
  const first = await privateStore.provisionEligible();
  assert.deepEqual(first.failures, []);

  assert.deepEqual(ownOutbox(alice.id).ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2, [dave.id]: 2
  }, "an offline trusted player receives explicit reader access");
  assert.equal(ownOutbox(alice.id).ownership[carol.id], undefined);
  assert.equal(ownOutbox(carol.id), null);

  // Promote a role-0 user to Player: they get their own pair and existing outboxes add them.
  carol.role = 1;
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  assert.deepEqual(ownOutbox(alice.id).ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2, [carol.id]: 2, [dave.id]: 2
  });
  assert.deepEqual(ownOutbox(carol.id).ownership, {
    default: 0, [alice.id]: 2, [bob.id]: 2, [carol.id]: 3, [dave.id]: 2
  });
  assert.equal(ownOutbox(carol.id).flags[MODULE_ID].privateOutbox.ready, true);

  // Role change that keeps participation (Trusted) preserves the roster; demotion to
  // non-participant removes that user from other outboxes and from trusted discovery.
  bob.role = 2;
  dave.role = 0;
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  assert.deepEqual(ownOutbox(alice.id).ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2, [carol.id]: 2
  });
  game.user = alice;
  assert.deepEqual(privateStore.eligibleOutboxRecipients().map(peer => peer.userId).sort(),
    [bob.id, carol.id].sort());
  assert.equal(privateStore.trustedOutbox(dave.id), null);

  // Removal revokes the removed user's own outbox grants and reader grants elsewhere while
  // retaining the authoritative parent binding for a safe retry.
  const daveOutboxId = privateStore.provisioningRegistry()[dave.id].outboxPageId;
  const carolOutboxId = privateStore.provisioningRegistry()[carol.id].outboxPageId;
  await privateStore.orphanUser(carol.id);
  assert.equal(privateStore.provisioningRegistry()[carol.id].outboxPageId, carolOutboxId);
  assert.deepEqual(containers.private.pages.get(carolOutboxId).ownership, { default: 0 });
  assert.equal(containers.private.pages.get(carolOutboxId).flags[MODULE_ID].privateOutbox.ready, false);
  assert.deepEqual(ownOutbox(alice.id).ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2
  });
  assert.deepEqual(ownOutbox(bob.id).ownership, {
    default: 0, [bob.id]: 3, [alice.id]: 2
  });
  assert.equal(privateStore.provisioningRegistry()[dave.id].outboxPageId, daveOutboxId);

  const repeated = trackWrites(containers.private);
  try { await privateStore.orphanUser(carol.id); } finally { repeated.restore(); }
  assert.equal(repeated.count, 0, "repeating removal after cleanup performs no writes");
});

test("reader roster reconciliation resumes after an ownership acknowledgement loss without repeating writes", async () => {
  const alice = makeUser("AckRosterAlice1", { name: "Ack Alice" });
  const bob = makeUser("AckRosterBob001", { name: "Ack Bob" });
  const carol = makeUser("AckRosterCarol1", { role: 0, name: "Ack Carol" });
  const { containers } = await freshDirect([alice, bob, carol]);
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const aliceOutbox = ownOutbox(alice.id);
  carol.role = 1;

  let lost = false;
  const restore = wrapMethod(aliceOutbox, "update", original => async (changes, options) => {
    const result = await original(changes, options);
    if (!lost && Object.hasOwn(changes, "ownership")) {
      lost = true;
      throw new Error("reader grant acknowledgement lost");
    }
    return result;
  });
  let first;
  try { first = await privateStore.provisionEligible(); } finally { restore(); }
  assert.ok(first.failures.some(entry => entry.userId === alice.id
    && /reader grant acknowledgement lost/.test(entry.error.message)));
  assert.deepEqual(aliceOutbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2, [carol.id]: 2
  }, "the applied ownership write is retained for idempotent retry");

  const tracked = trackWrites(containers.private);
  try {
    assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  } finally {
    tracked.restore();
  }
  assert.equal(tracked.count, 0, "a retry adopts the applied roster without rewriting pages");
  assert.deepEqual(aliceOutbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2, [carol.id]: 2
  });
});

test("stable direct provisioning and repeated reconciliation do not rewrite unchanged pages", async () => {
  const alice = makeUser("RepeatAlice0001", { name: "Alice" });
  const bob = makeUser("RepeatBob000001", { name: "Bob" });
  const { containers } = await freshDirect([alice, bob]);
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const aliceOutbox = ownOutbox(alice.id);
  const workspace = privateStore.read(privateStore.findById(
    privateStore.provisioningRegistry()[alice.id].workspacePageId));
  workspace.layout.subBoards.default.name = "Keep private board";
  await privateStore.save(privateStore.findById(
    privateStore.provisioningRegistry()[alice.id].workspacePageId), workspace, 0);
  await aliceOutbox.update({ name: "Alice kept outbox", system: { kept: "contents" } });

  const before = structuredClone({
    outboxOwnership: aliceOutbox.ownership,
    outboxName: aliceOutbox.name,
    outboxSystem: aliceOutbox.system,
    outboxFlags: aliceOutbox.flags,
    outboxId: aliceOutbox.id,
    workspaceName: privateStore.read(privateStore.findById(
      privateStore.provisioningRegistry()[alice.id].workspacePageId)).layout.subBoards.default.name
  });
  const tracked = trackWrites(containers.private);
  try {
    assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  } finally {
    tracked.restore();
  }
  assert.equal(tracked.count, 0, "unchanged setup performs no writes");
  assert.equal(aliceOutbox.id, before.outboxId);
  assert.equal(aliceOutbox.name, "Alice kept outbox");
  assert.deepEqual(aliceOutbox.system, before.outboxSystem);
  assert.deepEqual(aliceOutbox.ownership, before.outboxOwnership);
  assert.deepEqual(aliceOutbox.flags, before.outboxFlags);
  assert.equal(privateStore.read(privateStore.findById(
    privateStore.provisioningRegistry()[alice.id].workspacePageId)).layout.subBoards.default.name,
  "Keep private board");
});

test("direct setup guards interrupted creation with a temporary GM grant and recreates a missing outbox under its registered ID", async () => {
  const alice = makeUser("InterruptAlice01", { name: "Alice" });
  const bob = makeUser("InterruptBob0001", { name: "Bob" });
  const { containers, gm: localGm } = await freshDirect([alice, bob]);

  const originalCreate = JournalEntryPage.create;
  let interruptedPage = null;
  let restoreUpdate = null;
  JournalEntryPage.create = async (data, options) => {
    const page = await originalCreate(data, options);
    if (!interruptedPage && data.flags?.[MODULE_ID]?.privateOutbox?.ownerUserId === alice.id) {
      interruptedPage = page;
      page.ownership[localGm.id] = 3;
      restoreUpdate = wrapMethod(page, "update", original => async (changes, opts) => {
        if (Object.hasOwn(changes, "ownership")) throw new Error("outbox owner write interrupted");
        return original(changes, opts);
      });
    }
    return page;
  };
  try {
    await assert.rejects(privateStore.provisionFor(alice), /outbox owner write interrupted/);
  } finally {
    JournalEntryPage.create = originalCreate;
    restoreUpdate?.();
  }
  const pending = privateStore.provisioningRegistry()[alice.id].outboxProvision;
  assert.ok(pending);
  assert.equal(interruptedPage.id, pending.pageId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, undefined);
  assert.equal(interruptedPage.flags[MODULE_ID].privateOutbox.ready, false);
  assert.equal(interruptedPage.ownership[localGm.id], 3);

  const recovered = await privateStore.provisionFor(alice);
  assert.equal(recovered.outbox.id, pending.pageId);
  assert.deepEqual(recovered.outbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2
  }, "the temporary creating GM owner grant is normalized away");
  assert.equal(recovered.outbox.flags[MODULE_ID].privateOutbox.ready, true);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, pending.pageId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxProvision, undefined);
  assert.equal(containers.private.pages.get(pending.pageId), recovered.outbox);

  const registeredId = recovered.outbox.id;
  await recovered.outbox.delete();
  const recreated = await privateStore.provisionFor(alice);
  assert.equal(recreated.outbox.id, registeredId);
  assert.deepEqual(recreated.outbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2
  });
  assert.equal(recreated.outbox.flags[MODULE_ID].privateOutbox.ready, true);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, registeredId);
});

test("direct provisioning rejects damaged grants, mismatched metadata, cross-kind bindings and duplicate bindings without normalizing them", async () => {
  const alice = makeUser("DamageAlice0001", { name: "Alice" });
  const bob = makeUser("DamageBob00001", { name: "Bob" });
  const carol = makeUser("DamageCarol001", { name: "Carol" });
  await freshDirect([alice, bob, carol]);
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const aliceBinding = structuredClone(privateStore.provisioningRegistry()[alice.id]);
  const bobBinding = structuredClone(privateStore.provisioningRegistry()[bob.id]);
  const aliceOutbox = ownOutbox(alice.id);
  const aliceWorkspace = privateStore.findById(aliceBinding.workspacePageId);

  // Extra writer on an outbox.
  await aliceOutbox.update({
    ownership: { default: 0, [alice.id]: 3, [bob.id]: 3, [carol.id]: 2 }
  }, { recursive: false });
  await assert.rejects(privateStore.provisionFor(alice), /binding conflicts/);
  assert.deepEqual(aliceOutbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 3, [carol.id]: 2
  });
  assert.equal(aliceOutbox.flags[MODULE_ID].privateOutbox.ready, true);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id], aliceBinding);

  // Changed default on an outbox.
  await aliceOutbox.update({
    ownership: { default: 2, [alice.id]: 3, [bob.id]: 2, [carol.id]: 2 }
  }, { recursive: false });
  await assert.rejects(privateStore.provisionFor(alice), /binding conflicts/);
  assert.deepEqual(aliceOutbox.ownership, {
    default: 2, [alice.id]: 3, [bob.id]: 2, [carol.id]: 2
  });

  // Editable page metadata claiming another sender is rejected, not rewritten.
  await aliceOutbox.update({
    ownership: { default: 0, [alice.id]: 3, [bob.id]: 2, [carol.id]: 2 }
  }, { recursive: false });
  await aliceOutbox.update({
    [`flags.${MODULE_ID}.privateOutbox.ownerUserId`]: bob.id
  });
  await assert.rejects(privateStore.provisionFor(alice), /binding conflicts/);
  assert.equal(aliceOutbox.flags[MODULE_ID].privateOutbox.ownerUserId, bob.id);
  assert.deepEqual(aliceOutbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2, [carol.id]: 2
  });

  // Workspace observer grants are never accepted or normalized away.
  const wsAlice = makeUser("WorkspaceAlice01", { name: "Workspace Alice" });
  const wsBob = makeUser("WorkspaceBob0001", { name: "Workspace Bob" });
  await freshDirect([wsAlice, wsBob]);
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const wsAliceWorkspace = privateStore.findById(
    privateStore.provisioningRegistry()[wsAlice.id].workspacePageId);
  await wsAliceWorkspace.update({
    ownership: { default: 0, [wsAlice.id]: 3, [wsBob.id]: 2 }
  }, { recursive: false });
  await assert.rejects(privateStore.provisionFor(wsAlice), /binding conflicts/);
  assert.deepEqual(wsAliceWorkspace.ownership, {
    default: 0, [wsAlice.id]: 3, [wsBob.id]: 2
  }, "an observer grant on a workspace is refused without normalizing it");

  // Cross-kind parent binding: binding an outbox slot to a workspace page must be refused
  // before any observer grant is written to that workspace.
  const freshCross = await freshDirect([
    makeUser("CrossAlice00001", { name: "Cross Alice" }),
    makeUser("CrossBob000001", { name: "Cross Bob" })
  ]);
  const crossAlice = game.users.get("CrossAlice00001");
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const crossBinding = privateStore.provisioningRegistry()[crossAlice.id];
  const crossWorkspace = freshCross.containers.private.pages.get(crossBinding.workspacePageId);
  const crossWorkspaceBefore = structuredClone({
    ownership: crossWorkspace.ownership,
    flags: crossWorkspace.flags,
    system: crossWorkspace.system
  });
  await freshCross.containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${crossAlice.id}.outboxPageId`]:
      crossWorkspace.id
  });
  await assert.rejects(privateStore.provisionFor(crossAlice), /binding conflicts/);
  assert.deepEqual(crossWorkspace.ownership, crossWorkspaceBefore.ownership);
  assert.deepEqual(crossWorkspace.flags, crossWorkspaceBefore.flags);
  assert.deepEqual(crossWorkspace.system, crossWorkspaceBefore.system);
  assert.equal(crossWorkspace.ownership["CrossBob000001"], undefined,
    "a workspace bound as an outbox is never upgraded with reader grants");

  // Duplicate outbox binding: two users naming the same outbox page are both refused.
  const freshDup = await freshDirect([
    makeUser("DupAlice0000001", { name: "Dup Alice" }),
    makeUser("DupBob000000001", { name: "Dup Bob" })
  ]);
  const dupAlice = game.users.get("DupAlice0000001");
  const dupBob = game.users.get("DupBob000000001");
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const dupAliceBinding = privateStore.provisioningRegistry()[dupAlice.id];
  const dupBobBinding = privateStore.provisioningRegistry()[dupBob.id];
  const dupAliceOutbox = freshDup.containers.private.pages.get(dupAliceBinding.outboxPageId);
  const dupOwnership = structuredClone(dupAliceOutbox.ownership);
  await freshDup.containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${dupBob.id}.outboxPageId`]:
      dupAliceOutbox.id
  });
  await assert.rejects(privateStore.provisionFor(dupAlice), /binding conflicts/);
  assert.deepEqual(dupAliceOutbox.ownership, dupOwnership);
  assert.equal(privateStore.provisioningRegistry()[dupAlice.id].outboxPageId, dupAliceBinding.outboxPageId);
  assert.equal(privateStore.provisioningRegistry()[dupBob.id].outboxPageId, dupAliceOutbox.id);
  assert.equal(privateStore.provisioningRegistry()[dupBob.id].workspacePageId, dupBobBinding.workspacePageId);

  game.user = dupAlice;
  assert.equal(privateStore.trustedOutbox(dupAlice.id), null);
  assert.equal(privateStore.trustedOutbox(dupBob.id), null);
});

test("trusted lookup and recipient discovery deny damaged grants, pending provisioning and inactive workspaces without mutation", async () => {
  const alice = makeUser("LookupAlice0001", { name: "Alice" });
  const bob = makeUser("LookupBob00001", { name: "Bob" });
  const carol = makeUser("LookupCarol001", { name: "Carol" });
  const { gm, containers } = await freshDirect([alice, bob, carol]);
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const bobBinding = privateStore.provisioningRegistry()[bob.id];
  const bobOutbox = containers.private.pages.get(bobBinding.outboxPageId);
  const bobWorkspace = containers.private.pages.get(bobBinding.workspacePageId);
  const aliceBinding = privateStore.provisioningRegistry()[alice.id];

  gm.active = false;
  game.user = alice;
  assert.equal(privateStore.trustedOutbox(bob.id).userId, bob.id);
  assert.deepEqual(privateStore.eligibleOutboxRecipients().map(peer => peer.userId).sort(),
    [bob.id, carol.id].sort());

  // Owner grants are verified; extra writers, missing observers and changed defaults deny.
  const originalOwnership = structuredClone(bobOutbox.ownership);
  await bobOutbox.update({
    ownership: { default: 0, [bob.id]: 3, [alice.id]: 2, [carol.id]: 3 }
  }, { recursive: false });
  assert.equal(privateStore.trustedOutbox(bob.id), null);
  assert.equal(privateStore.trustedOutboxByPage(bobOutbox.id), null);
  assert.equal(privateStore.eligibleOutboxRecipients().some(peer => peer.userId === bob.id), false);
  assert.deepEqual(bobOutbox.ownership, {
    default: 0, [bob.id]: 3, [alice.id]: 2, [carol.id]: 3
  }, "lookup denies without normalizing");
  await bobOutbox.update({ ownership: originalOwnership }, { recursive: false });

  await bobOutbox.update({ ownership: { default: 2, [bob.id]: 3, [alice.id]: 2, [carol.id]: 2 } },
    { recursive: false });
  assert.equal(privateStore.trustedOutbox(bob.id), null);
  await bobOutbox.update({ ownership: originalOwnership }, { recursive: false });

  await bobOutbox.update({
    ownership: { default: 0, [bob.id]: 3, [carol.id]: 2 }
  }, { recursive: false });
  assert.equal(privateStore.trustedOutbox(bob.id), null, "missing participant observer denies");
  await bobOutbox.update({ ownership: originalOwnership }, { recursive: false });

  // Parent binding is authoritative: editing page metadata or flag kind never reassigns sender.
  await bobOutbox.update({ [`flags.${MODULE_ID}.privateOutbox.ownerUserId`]: alice.id });
  assert.equal(privateStore.trustedOutbox(bob.id), null);
  assert.equal(privateStore.trustedOutboxByPage(bobOutbox.id), null);
  assert.equal(privateStore.trustedOutbox(alice.id).outboxPageId, aliceBinding.outboxPageId);
  assert.equal(bobOutbox.flags[MODULE_ID].privateOutbox.ownerUserId, alice.id);
  await bobOutbox.update({ [`flags.${MODULE_ID}.privateOutbox.ownerUserId`]: bob.id });

  await bobOutbox.update({ [`flags.${MODULE_ID}.privateOutbox.ready`]: false });
  assert.equal(privateStore.trustedOutbox(bob.id), null);
  await bobOutbox.update({ [`flags.${MODULE_ID}.privateOutbox.ready`]: true });

  bobOutbox.type = "otehr";
  assert.equal(privateStore.trustedOutbox(bob.id), null);
  bobOutbox.type = "text";

  // Conflicting pending provisioning denies even a page whose grants look valid.
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${bob.id}.outboxProvision`]:
      { pageId: bobOutbox.id, userId: bob.id, kind: "outbox" }
  });
  assert.equal(privateStore.trustedOutbox(bob.id), null);
  assert.equal(privateStore.eligibleOutboxRecipients().some(peer => peer.userId === bob.id), false);
  assert.deepEqual(privateStore.provisioningRegistry()[bob.id].outboxProvision,
    { pageId: bobOutbox.id, userId: bob.id, kind: "outbox" });
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${bob.id}.-=outboxProvision`]: null
  });
  assert.ok(privateStore.trustedOutbox(bob.id));

  // Workspace eligibility checks active bound owner metadata without reading its contents.
  await bobWorkspace.update({
    [`flags.${MODULE_ID}.private.state`]: "orphaned"
  });
  assert.equal(privateStore.eligibleOutboxRecipients().some(peer => peer.userId === bob.id), false);
  assert.ok(privateStore.trustedOutbox(bob.id), "outbox lookup itself does not require an active workspace");
  await bobWorkspace.update({
    [`flags.${MODULE_ID}.private.state`]: "active"
  });
  await bobWorkspace.update({
    ownership: { default: 0, [bob.id]: 3, [alice.id]: 2 }
  }, { recursive: false });
  assert.equal(privateStore.eligibleOutboxRecipients().some(peer => peer.userId === bob.id), false);
  await bobWorkspace.update({
    ownership: { default: 0, [bob.id]: 3 }
  }, { recursive: false });
  assert.ok(privateStore.eligibleOutboxRecipients().some(peer => peer.userId === bob.id));

  Object.defineProperty(bobWorkspace.flags[MODULE_ID].private, "workspace", {
    configurable: true,
    get() { throw new Error("workspace contents must not be read during discovery"); }
  });
  assert.ok(privateStore.eligibleOutboxRecipients().some(peer => peer.userId === bob.id));

  // A role-0 viewer is not granted trusted discovery, and a non-participating target is excluded.
  bob.role = 0;
  assert.equal(privateStore.trustedOutbox(bob.id), null);
  assert.equal(privateStore.eligibleOutboxRecipients().some(peer => peer.userId === bob.id), false);
  bob.role = 1;
  game.user = makeUser("Outsider00000001", { role: 0, name: "Outsider" });
  assert.equal(privateStore.trustedOutbox(bob.id), null);
  assert.deepEqual(privateStore.eligibleOutboxRecipients(), []);
});

test("mode-change outbox reader reconciliation applies direct policy in both directions, preserves data and is idempotent", async () => {
  const alice = makeUser("ModeAlice000001", { name: "Mode Alice" });
  const bob = makeUser("ModeBob00000001", { name: "Mode Bob" });
  const carol = makeUser("ModeCarol00001", { name: "Mode Carol" });
  const { containers } = await freshDirect([alice, bob, carol]);
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const aliceOutbox = ownOutbox(alice.id);
  const bobOutbox = ownOutbox(bob.id);
  const carolOutbox = ownOutbox(carol.id);
  const aliceBinding = privateStore.provisioningRegistry()[alice.id];
  const aliceWorkspace = containers.private.pages.get(aliceBinding.workspacePageId);

  await aliceOutbox.update({ name: "Alice kept", system: { kept: "contents" } });
  await containers.private.update({
    [`flags.${MODULE_ID}.transfers`]: { pending: ["offer-1"] },
    [`flags.${MODULE_ID}.directDecisions`]: { "offer-1": "accepted" }
  });
  const unknown = await JournalEntryPage.create({
    name: "Unregistered outbox-like page",
    type: "text",
    ownership: { default: 0, [bob.id]: 2 },
    flags: {
      [MODULE_ID]: { privateOutbox: { ownerUserId: bob.id, version: 1, ready: true } }
    }
  }, { parent: containers.private });
  const unknownOwnership = structuredClone(unknown.ownership);
  const preserved = structuredClone({
    outboxName: aliceOutbox.name,
    outboxSystem: aliceOutbox.system,
    outboxFlags: aliceOutbox.flags,
    workspace: {
      name: aliceWorkspace.name,
      system: aliceWorkspace.system,
      ownership: aliceWorkspace.ownership,
      flags: aliceWorkspace.flags
    },
    privateFlags: containers.private.flags,
    pageIds: [...containers.private.pages.keys()].sort()
  });

  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "gm-relay");
  const reduced = await privateStore.reconcileOutboxReaders();
  assert.equal(reduced.ok, true);
  assert.deepEqual(reduced.failures, []);
  assert.equal(reduced.changed, 3);
  for (const [owner, outbox] of [[alice, aliceOutbox], [bob, bobOutbox], [carol, carolOutbox]]) {
    assert.deepEqual(outbox.ownership, { default: 0, [owner.id]: 3 });
  }
  assert.equal(aliceOutbox.name, preserved.outboxName);
  assert.deepEqual(aliceOutbox.system, preserved.outboxSystem);
  assert.deepEqual(aliceOutbox.flags, preserved.outboxFlags);
  assert.deepEqual({
    name: aliceWorkspace.name,
    system: aliceWorkspace.system,
    ownership: aliceWorkspace.ownership,
    flags: aliceWorkspace.flags
  }, preserved.workspace);
  assert.deepEqual(containers.private.flags, preserved.privateFlags,
    "offers, decisions and transfer expiry flags are never deleted or rewritten");
  assert.deepEqual(unknown.ownership, unknownOwnership,
    "unregistered outbox-like pages are never commandeered");
  assert.deepEqual([...containers.private.pages.keys()].sort(), preserved.pageIds,
    "reconciliation creates no workspaces or outboxes");

  const tracked = trackWrites(containers.private);
  try {
    const repeated = await privateStore.reconcileOutboxReaders();
    assert.equal(repeated.ok, true);
    assert.equal(repeated.changed, 0);
  } finally {
    tracked.restore();
  }
  assert.equal(tracked.count, 0, "repeated mode reconciliation performs no writes");

  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "direct");
  const expanded = await privateStore.reconcileOutboxReaders();
  assert.equal(expanded.ok, true);
  assert.deepEqual(expanded.failures, []);
  assert.equal(expanded.changed, 3);
  assert.deepEqual(aliceOutbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2, [carol.id]: 2
  });
  assert.deepEqual(bobOutbox.ownership, {
    default: 0, [bob.id]: 3, [alice.id]: 2, [carol.id]: 2
  });
  assert.deepEqual(carolOutbox.ownership, {
    default: 0, [carol.id]: 3, [alice.id]: 2, [bob.id]: 2
  });
  assert.deepEqual([...containers.private.pages.keys()].sort(), preserved.pageIds);

  const trackedAgain = trackWrites(containers.private);
  try {
    const settled = await privateStore.reconcileOutboxReaders();
    assert.equal(settled.ok, true);
    assert.equal(settled.changed, 0);
  } finally {
    trackedAgain.restore();
  }
  assert.equal(trackedAgain.count, 0);
});

test("mode-change outbox reconciliation refuses malformed bindings and damaged grants without mutating them", async () => {
  const alice = makeUser("BadBindAlice001", { name: "Bad Bind Alice" });
  const bob = makeUser("BadBindBob00001", { name: "Bad Bind Bob" });
  const carol = makeUser("BadBindCarol001", { name: "Bad Bind Carol" });
  const { containers } = await freshDirect([alice, bob, carol]);
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const aliceOutbox = ownOutbox(alice.id);
  const bobOutbox = ownOutbox(bob.id);
  const bobBinding = privateStore.provisioningRegistry()[bob.id];
  const bobWorkspace = containers.private.pages.get(bobBinding.workspacePageId);

  // Extra writer on alice's outbox is damaged state, never normalized away.
  await aliceOutbox.update({
    ownership: { default: 0, [alice.id]: 3, [bob.id]: 3, [carol.id]: 2 }
  }, { recursive: false });
  const damagedOwnership = structuredClone(aliceOutbox.ownership);
  // Cross-kind binding: bob's outbox slot names his workspace page.
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${bob.id}.outboxPageId`]: bobWorkspace.id
  });
  const bobOutboxBefore = structuredClone({
    ownership: bobOutbox.ownership, flags: bobOutbox.flags,
    name: bobOutbox.name, system: bobOutbox.system
  });
  const bobWorkspaceBefore = structuredClone({
    ownership: bobWorkspace.ownership, flags: bobWorkspace.flags,
    name: bobWorkspace.name, system: bobWorkspace.system
  });

  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "gm-relay");
  const result = await privateStore.reconcileOutboxReaders();
  assert.equal(result.ok, false);
  assert.ok(result.failures.length >= 2, "damaged grant and malformed binding are failures");
  assert.deepEqual(aliceOutbox.ownership, damagedOwnership);
  assert.deepEqual({
    ownership: bobOutbox.ownership, flags: bobOutbox.flags,
    name: bobOutbox.name, system: bobOutbox.system
  }, bobOutboxBefore);
  assert.deepEqual({
    ownership: bobWorkspace.ownership, flags: bobWorkspace.flags,
    name: bobWorkspace.name, system: bobWorkspace.system
  }, bobWorkspaceBefore, "a workspace named as an outbox is never normalized");
  assert.equal(result.changed, 1);
  assert.deepEqual(ownOutbox(carol.id).ownership, { default: 0, [carol.id]: 3 },
    "the remaining trusted outbox is still reconciled");

  // A malformed registry fails the whole pass before any trusted outbox is rewritten.
  const carolOutbox = ownOutbox(carol.id);
  await carolOutbox.update({
    ownership: { default: 0, [carol.id]: 3, [alice.id]: 2 }
  }, { recursive: false });
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${bob.id}.outboxPageId`]: 42
  });
  const staleCarol = structuredClone(carolOutbox.ownership);
  const badRegistry = await privateStore.reconcileOutboxReaders();
  assert.equal(badRegistry.ok, false);
  assert.equal(badRegistry.changed, 0);
  assert.ok(badRegistry.failures.length >= 1);
  assert.deepEqual(carolOutbox.ownership, staleCarol);
});

test("mode-change outbox reconciliation reports a failed page, keeps processing others and retries idempotently", async () => {
  const alice = makeUser("FailAlice0000001", { name: "Fail Alice" });
  const bob = makeUser("FailBob000000001", { name: "Fail Bob" });
  const carol = makeUser("FailCarol000001", { name: "Fail Carol" });
  const { containers } = await freshDirect([alice, bob, carol]);
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const aliceOutbox = ownOutbox(alice.id);
  const bobOutbox = ownOutbox(bob.id);
  const carolOutbox = ownOutbox(carol.id);
  const bobOwnership = structuredClone(bobOutbox.ownership);
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "gm-relay");

  const restore = wrapMethod(bobOutbox, "update", original => async (changes, options) => {
    if (Object.hasOwn(changes, "ownership")) throw new Error("outbox reader write failed");
    return original(changes, options);
  });
  let failed;
  try {
    failed = await privateStore.reconcileOutboxReaders();
  } finally {
    restore();
  }
  assert.equal(failed.ok, false);
  assert.equal(failed.failures.length, 1);
  assert.equal(failed.failures[0].pageId, bobOutbox.id);
  assert.match(failed.failures[0].error.message, /outbox reader write failed/);
  assert.deepEqual(bobOutbox.ownership, bobOwnership);
  assert.deepEqual(aliceOutbox.ownership, { default: 0, [alice.id]: 3 });
  assert.deepEqual(carolOutbox.ownership, { default: 0, [carol.id]: 3 },
    "one failed outbox does not skip the remaining pages");

  const retried = await privateStore.reconcileOutboxReaders();
  assert.equal(retried.ok, true);
  assert.deepEqual(retried.failures, []);
  assert.equal(retried.changed, 1);
  assert.deepEqual(bobOutbox.ownership, { default: 0, [bob.id]: 3 });
  const tracked = trackWrites(containers.private);
  try {
    assert.equal((await privateStore.reconcileOutboxReaders()).changed, 0);
  } finally {
    tracked.restore();
  }
  assert.equal(tracked.count, 0);
});

test("mode-change outbox reconciliation requires active GM authority and stops when the mode races", async () => {
  const alice = makeUser("RaceAlice000001", { name: "Race Alice" });
  const bob = makeUser("RaceBob00000001", { name: "Race Bob" });
  const { gm, containers } = await freshDirect([alice, bob]);
  assert.deepEqual((await privateStore.provisionEligible()).failures, []);
  const aliceOutbox = ownOutbox(alice.id);
  const bobOutbox = ownOutbox(bob.id);

  // Non-GM and inactive-GM callers do no writes even in direct mode.
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "gm-relay");
  const before = structuredClone(aliceOutbox.ownership);
  game.user = alice;
  const nonGm = await privateStore.reconcileOutboxReaders();
  assert.equal(nonGm.ok, false);
  assert.equal(nonGm.changed, 0);
  assert.deepEqual(aliceOutbox.ownership, before);
  game.user = gm;
  gm.active = false;
  const inactiveGm = await privateStore.reconcileOutboxReaders();
  assert.equal(inactiveGm.ok, false);
  assert.equal(inactiveGm.changed, 0);
  assert.deepEqual(aliceOutbox.ownership, before);
  gm.active = true;

  // If the mode flips during the first write, the stale policy is not applied to later pages.
  const restore = wrapMethod(aliceOutbox, "update", original => async (...args) => {
    const result = await original(...args);
    await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "direct");
    return result;
  });
  let raced;
  try {
    raced = await privateStore.reconcileOutboxReaders();
  } finally {
    restore();
  }
  assert.equal(raced.ok, false);
  assert.equal(raced.reason, "modeChanged");
  assert.equal(raced.changed, 1);
  assert.deepEqual(aliceOutbox.ownership, { default: 0, [alice.id]: 3 });
  assert.deepEqual(bobOutbox.ownership, {
    default: 0, [bob.id]: 3, [alice.id]: 2
  }, "the stopped pass did not apply the stale relay policy to bob");

  const settled = await privateStore.reconcileOutboxReaders();
  assert.equal(settled.ok, true);
  assert.deepEqual(settled.failures, []);
  assert.deepEqual(aliceOutbox.ownership, { default: 0, [alice.id]: 3, [bob.id]: 2 });
  assert.deepEqual(bobOutbox.ownership, { default: 0, [bob.id]: 3, [alice.id]: 2 });
});
