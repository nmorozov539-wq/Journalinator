import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser, JournalEntryPage } from "./fake-foundry.mjs";
import { privateStore, emptyWorkspace } from "../scripts/store/private-store.mjs";
import { candidatePageId } from "../scripts/store/page-creation.mjs";
import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
import { buildPrivateTransfer } from "../scripts/private-transfer.mjs";

const MODULE_ID = "fvtt-journalinator";

function wrapMethod(target, name, factory) {
  const hadOwn = Object.hasOwn(target, name);
  const previous = target[name];
  target[name] = factory(previous.bind(target));
  return () => {
    if (hadOwn) target[name] = previous;
    else delete target[name];
  };
}

async function freshProvisioning(players) {
  const localGm = makeUser("ProvisionGM00001", { isGM: true, name: "Provision GM" });
  const env = installFoundry({ user: localGm, users: [localGm, ...players] });
  const containers = await makeContainers(env);
  await privateStore.provisionFor(localGm);
  return { env, containers, localGm };
}

function workspaceData(user, workspace = emptyWorkspace()) {
  return {
    name: `${user.name} private`,
    type: "text",
    system: {},
    ownership: { default: 0, [user.id]: 3 },
    flags: {
      [MODULE_ID]: {
        private: {
          ownerUserId: user.id, pendingOwnerUserId: null, state: "active", rev: 0,
          provisioningState: "ready", workspace: JSON.stringify(workspace)
        }
      }
    }
  };
}

function outboxData(user, ready = true) {
  return {
    name: `${user.name} Outbox`, type: "text", system: {},
    ownership: { default: 0, [user.id]: 3 },
    flags: { [MODULE_ID]: { privateOutbox: { ownerUserId: user.id, version: 1, ready } } }
  };
}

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
    const other = user === alice ? bob : alice;
    assert.deepEqual(outbox.ownership, {
      default: 0, [user.id]: 3, [other.id]: 2
    });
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
  assert.deepEqual(repaired.outbox.ownership, {
    default: 0, [alice.id]: 3, [bob.id]: 2
  });
  await privateStore.findById(binding.workspacePageId).delete();
  await assert.rejects(privateStore.provisionFor(alice), /registered private desk is missing/);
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

test("creation boundary refuses missing or conflicting registered workspaces across all callers", async () => {
  const alice = makeUser("BoundaryAlice001", { name: "Boundary Alice" });
  const bob = makeUser("BoundaryBob00001", { name: "Boundary Bob" });
  const { env, containers } = await freshProvisioning([alice, bob]);
  const first = await privateStore.provisionFor(alice);
  const workspace = privateStore.read(first.workspace);
  workspace.layout.subBoards.default.name = "Keep this desk";
  await privateStore.save(first.workspace, workspace, 0);
  const originalWorkspaceJson = privateStore.flags(first.workspace).workspace;
  const binding = structuredClone(privateStore.provisioningRegistry()[alice.id]);
  await first.workspace.delete();
  const pagesBefore = [...containers.private.pages.keys()].sort();

  await assert.rejects(privateStore.provisionFor(alice), /registered private desk is missing/);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id], binding);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);

  await assert.rejects(privateStore.createFor(alice), /registered private desk is missing/);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id], binding);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);

  const { handlePrivateCreate } = await import("../scripts/socket/handlers/private.mjs");
  const emitsBefore = env.socketLog.length;
  await handlePrivateCreate({}, {}, alice.id);
  assert.equal(env.socketLog.length, emitsBefore + 1);
  assert.equal(env.socketLog.at(-1).message.type, "writeRejected");
  assert.match(env.socketLog.at(-1).message.reason, /registered private desk is missing/);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id], binding);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);

  const replacement = await JournalEntryPage.create({
    ...workspaceData(alice, JSON.parse(originalWorkspaceJson)),
    name: "Conflicting replacement"
  }, { parent: containers.private });
  try {
    await assert.rejects(privateStore.createFor(alice), /registered private desk is missing/);
    assert.deepEqual(privateStore.provisioningRegistry()[alice.id], binding);
    assert.equal(replacement.name, "Conflicting replacement");
    assert.deepEqual(replacement.ownership, { default: 0, [alice.id]: 3 });
    assert.deepEqual([...containers.private.pages.keys()].sort(),
      [...pagesBefore, replacement.id].sort());
  } finally {
    await replacement.delete();
  }

  const sender = await privateStore.provisionFor(bob);
  const bobBinding = structuredClone(privateStore.provisioningRegistry()[bob.id]);
  const bobWorkspace = privateStore.read(sender.workspace);
  const made = makeNoteOnTestBoard(privateStore, {
    body: "# Offered\n\nBody", cards: bobWorkspace.layout.cards, notes: bobWorkspace.notes
  });
  bobWorkspace.notes[made.note.id] = made.note;
  bobWorkspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(sender.workspace, bobWorkspace, 0);
  const transfer = buildPrivateTransfer(privateStore.read(sender.workspace), [made.note.id], {
    fromUserId: bob.id, toUserId: alice.id
  });
  transfer.id = foundry.utils.randomID();
  await privateStore.addTransfer(transfer);
  const pagesWithOffer = [...containers.private.pages.keys()].sort();
  await assert.rejects(privateStore.acceptTransfer(transfer.id, alice.id),
    /registered private desk is missing/);
  assert.ok(privateStore.transfer(transfer.id), "the offer remains for a later valid destination");
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id], binding);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesWithOffer);

  const duplicate = await JournalEntryPage.create({
    ...workspaceData(bob, privateStore.read(sender.workspace)),
    name: "Conflicting duplicate"
  }, { parent: containers.private });
  try {
    await assert.rejects(privateStore.provisionFor(bob), /assignment flags are inconsistent/);
    assert.deepEqual(privateStore.provisioningRegistry()[bob.id], bobBinding);
    assert.ok(containers.private.pages.get(duplicate.id));
  } finally {
    await duplicate.delete();
  }
});

test("owner-editable initializing flags cannot authorize adopting or re-granting a page", async () => {
  const alice = makeUser("EvidenceAlice01", { name: "Evidence Alice" });
  const bob = makeUser("EvidenceBob0001", { name: "Evidence Bob" });
  const { containers } = await freshProvisioning([alice, bob]);
  const bobPage = await privateStore.createFor(bob);
  const bobWorkspace = privateStore.read(bobPage);
  bobWorkspace.layout.subBoards.default.name = "Bob secret desk";
  await privateStore.save(bobPage, bobWorkspace, 0);
  const bobWorkspaceJson = privateStore.flags(bobPage).workspace;
  await bobPage.update({
    [`flags.${MODULE_ID}.private.ownerUserId`]: alice.id,
    [`flags.${MODULE_ID}.private.pendingOwnerUserId`]: null,
    [`flags.${MODULE_ID}.private.state`]: "active",
    [`flags.${MODULE_ID}.private.provisioningState`]: "initializing"
  });
  const pagesBefore = [...containers.private.pages.keys()].sort();

  await assert.rejects(privateStore.provisionFor(alice), /binding conflicts/);
  assert.deepEqual(bobPage.ownership, { default: 0, [bob.id]: 3 });
  assert.equal(privateStore.flags(bobPage).provisioningState, "initializing");
  assert.equal(privateStore.flags(bobPage).workspace, bobWorkspaceJson);
  assert.equal(privateStore.provisioningRegistry()[alice.id]?.workspacePageId, undefined);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);

  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${alice.id}.workspaceProvision`]:
      { pageId: bobPage.id, userId: alice.id, kind: "workspace" }
  });
  await assert.rejects(privateStore.createFor(alice), /binding conflicts/);
  assert.deepEqual(bobPage.ownership, { default: 0, [bob.id]: 3 },
    "validated pending evidence still refuses a conflicting grant map without repairing it");
  assert.equal(privateStore.flags(bobPage).workspace, bobWorkspaceJson);
  assert.equal(privateStore.provisioningRegistry()[alice.id]?.workspacePageId, undefined);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id]?.workspaceProvision,
    { pageId: bobPage.id, userId: alice.id, kind: "workspace" });
});

test("damaged outbox flags and malformed pending records are refused without repair", async () => {
  const alice = makeUser("OutboxAlice001", { name: "Outbox Alice" });
  const { containers, localGm } = await freshProvisioning([alice]);
  const result = await privateStore.provisionFor(alice);
  const outbox = result.outbox;
  const binding = structuredClone(privateStore.provisioningRegistry()[alice.id]);
  await outbox.update({
    ownership: { default: 0, [alice.id]: 3, [localGm.id]: 3 }
  }, { recursive: false });
  await outbox.update({ [`flags.${MODULE_ID}.privateOutbox.ready`]: false });

  await assert.rejects(privateStore.provisionFor(alice), /binding conflicts/);
  assert.deepEqual(outbox.ownership, { default: 0, [alice.id]: 3, [localGm.id]: 3 });
  assert.equal(outbox.flags[MODULE_ID].privateOutbox.ready, false);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id], binding);

  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${alice.id}.outboxProvision`]:
      { pageId: outbox.id, userId: "WrongPendingUser1", kind: "outbox" }
  });
  await assert.rejects(privateStore.provisionFor(alice), /binding conflicts/);
  assert.deepEqual(outbox.ownership, { default: 0, [alice.id]: 3, [localGm.id]: 3 });
  assert.equal(outbox.flags[MODULE_ID].privateOutbox.ready, false);
});

test("interrupted workspace setup persists trusted pending records and resumes each step once", async () => {
  const dave = makeUser("InterruptDave001", { name: "Dave" });
  const eve = makeUser("InterruptEve0001", { name: "Eve" });
  const frank = makeUser("InterruptFrank1", { name: "Frank" });
  const grace = makeUser("InterruptGrace1", { name: "Grace" });
  const heidi = makeUser("InterruptHeidi1", { name: "Heidi" });
  const { containers, localGm } = await freshProvisioning([dave, eve, frank, grace, heidi]);

  let restorePending = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.endsWith(".workspaceProvision"))) {
      throw new Error("pending write interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.provisionFor(dave), /pending write interrupted/);
  restorePending();
  assert.equal(privateStore.pages().filter(page => privateStore.ownerId(page) === dave.id).length, 0);
  assert.equal(privateStore.provisioningRegistry()[dave.id], undefined);
  const daveResult = await privateStore.provisionFor(dave);
  assert.ok(daveResult.workspace);
  assert.ok(daveResult.outbox);
  assert.equal(privateStore.pages().filter(page => privateStore.ownerId(page) === dave.id).length, 1);

  let pendingAcked = false;
  restorePending = wrapMethod(containers.private, "update", original => async (changes, options) => {
    const pending = Object.keys(changes).some(key => key.endsWith(".workspaceProvision"));
    const result = await original(changes, options);
    if (!pendingAcked && pending) {
      pendingAcked = true;
      throw new Error("pending write acknowledgement lost");
    }
    return result;
  });
  await assert.rejects(privateStore.provisionFor(eve), /pending write acknowledgement lost/);
  restorePending();
  const evePending = privateStore.provisioningRegistry()[eve.id]?.workspaceProvision;
  assert.ok(evePending);
  assert.equal(evePending.userId, eve.id);
  assert.equal(evePending.kind, "workspace");
  assert.equal(containers.private.pages.has(evePending.pageId), false);
  assert.equal(privateStore.provisioningRegistry()[eve.id]?.workspacePageId, undefined);
  const eveResult = await privateStore.provisionFor(eve);
  assert.equal(eveResult.workspace.id, evePending.pageId);
  assert.equal(privateStore.provisioningRegistry()[eve.id].workspacePageId, evePending.pageId);
  assert.equal(privateStore.provisioningRegistry()[eve.id].workspaceProvision, undefined);
  assert.equal(privateStore.pages().filter(page => privateStore.ownerId(page) === eve.id).length, 1);

  const originalCreate = JournalEntryPage.create;
  let restoreFrankPage = null;
  JournalEntryPage.create = async (data, options) => {
    const page = await originalCreate(data, options);
    if (!restoreFrankPage && data.flags?.[MODULE_ID]?.private?.ownerUserId === frank.id) {
      page.ownership[localGm.id] = 3;
      restoreFrankPage = wrapMethod(page, "update", original => async (changes, opts) => {
        if (Object.hasOwn(changes, "ownership")) {
          await original(changes, opts);
          throw new Error("ownership acknowledgement lost");
        }
        return original(changes, opts);
      });
    }
    return page;
  };
  try {
    await assert.rejects(privateStore.provisionFor(frank), /ownership acknowledgement lost/);
  } finally {
    JournalEntryPage.create = originalCreate;
    restoreFrankPage?.();
  }
  const frankPending = privateStore.provisioningRegistry()[frank.id]?.workspaceProvision;
  assert.ok(frankPending);
  const frankPage = containers.private.pages.get(frankPending.pageId);
  assert.ok(frankPage);
  assert.deepEqual(frankPage.ownership, { default: 0, [frank.id]: 3 });
  assert.equal(privateStore.flags(frankPage).provisioningState, "initializing");
  const frankResult = await privateStore.provisionFor(frank);
  assert.equal(frankResult.workspace.id, frankPending.pageId);
  assert.equal(privateStore.flags(frankPage).provisioningState, "ready");
  assert.equal(privateStore.provisioningRegistry()[frank.id].workspaceProvision, undefined);
  assert.equal(privateStore.pages().filter(page => privateStore.ownerId(page) === frank.id).length, 1);

  let gracePage = null;
  let restoreGracePage = null;
  JournalEntryPage.create = async (data, options) => {
    const page = await originalCreate(data, options);
    if (!gracePage && data.flags?.[MODULE_ID]?.private?.ownerUserId === grace.id) {
      gracePage = page;
      restoreGracePage = wrapMethod(page, "update", original => async (changes, opts) => {
        if (Object.hasOwn(changes, `flags.${MODULE_ID}.private.provisioningState`)) {
          throw new Error("ready write interrupted");
        }
        return original(changes, opts);
      });
    }
    return page;
  };
  try {
    await assert.rejects(privateStore.provisionFor(grace), /ready write interrupted/);
  } finally {
    JournalEntryPage.create = originalCreate;
    restoreGracePage?.();
  }
  const gracePending = privateStore.provisioningRegistry()[grace.id]?.workspaceProvision;
  assert.ok(gracePending);
  assert.equal(privateStore.flags(containers.private.pages.get(gracePending.pageId)).provisioningState,
    "initializing");
  const graceResult = await privateStore.provisionFor(grace);
  assert.equal(graceResult.workspace.id, gracePending.pageId);
  assert.equal(privateStore.flags(graceResult.workspace).provisioningState, "ready");
  assert.equal(privateStore.provisioningRegistry()[grace.id].workspaceProvision, undefined);

  let finalizeAcked = false;
  const restoreFinalize = wrapMethod(containers.private, "update", original => async (changes, options) => {
    const keys = Object.keys(changes);
    const finalizes = keys.some(key => key.endsWith(".workspacePageId"))
      && keys.some(key => key.includes(".-=workspaceProvision"));
    const result = await original(changes, options);
    if (!finalizeAcked && finalizes) {
      finalizeAcked = true;
      throw new Error("finalize write acknowledgement lost");
    }
    return result;
  });
  await assert.rejects(privateStore.provisionFor(heidi), /finalize write acknowledgement lost/);
  restoreFinalize();
  const heidiEntry = privateStore.provisioningRegistry()[heidi.id];
  assert.ok(heidiEntry.workspacePageId);
  assert.equal(heidiEntry.workspaceProvision, undefined);
  assert.equal(privateStore.pages().filter(page => privateStore.ownerId(page) === heidi.id).length, 1);
  const heidiResult = await privateStore.provisionFor(heidi);
  assert.equal(heidiResult.workspace.id, heidiEntry.workspacePageId);
  assert.equal(privateStore.pages().filter(page => privateStore.ownerId(page) === heidi.id).length, 1);
  assert.ok(heidiResult.outbox);
});

test("interrupted outbox setup resumes under its pending or registered ID", async () => {
  const owen = makeUser("OutboxOwen00001", { name: "Owen" });
  const paula = makeUser("OutboxPaula0001", { name: "Paula" });
  const quinn = makeUser("OutboxQuinn0001", { name: "Quinn" });
  const { containers } = await freshProvisioning([owen, paula, quinn]);

  let restorePending = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.endsWith(".outboxProvision"))) {
      throw new Error("outbox pending write interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.provisionFor(owen), /outbox pending write interrupted/);
  restorePending();
  assert.ok(privateStore.provisioningRegistry()[owen.id].workspacePageId);
  assert.equal(privateStore.provisioningRegistry()[owen.id].outboxPageId, undefined);
  assert.equal(privateStore.provisioningRegistry()[owen.id].outboxProvision, undefined);
  assert.equal(privateStore.outboxes().filter(page =>
    page.flags[MODULE_ID].privateOutbox.ownerUserId === owen.id).length, 0);
  const owenResult = await privateStore.provisionFor(owen);
  assert.ok(owenResult.outbox);
  assert.equal(privateStore.outboxes().filter(page =>
    page.flags[MODULE_ID].privateOutbox.ownerUserId === owen.id).length, 1);

  const originalCreate = JournalEntryPage.create;
  let paulaOutbox = null;
  let restorePaulaPage = null;
  JournalEntryPage.create = async (data, options) => {
    const page = await originalCreate(data, options);
    if (!paulaOutbox && data.flags?.[MODULE_ID]?.privateOutbox?.ownerUserId === paula.id) {
      paulaOutbox = page;
      restorePaulaPage = wrapMethod(page, "update", original => async (changes, opts) => {
        if (Object.hasOwn(changes, `flags.${MODULE_ID}.privateOutbox.ready`)) {
          throw new Error("outbox ready interrupted");
        }
        return original(changes, opts);
      });
    }
    return page;
  };
  try {
    await assert.rejects(privateStore.provisionFor(paula), /outbox ready interrupted/);
  } finally {
    JournalEntryPage.create = originalCreate;
    restorePaulaPage?.();
  }
  const paulaPending = privateStore.provisioningRegistry()[paula.id]?.outboxProvision;
  assert.ok(paulaPending);
  assert.equal(paulaPending.userId, paula.id);
  assert.equal(paulaPending.kind, "outbox");
  assert.equal(paulaPending.pageId, paulaOutbox.id);
  assert.equal(paulaOutbox.flags[MODULE_ID].privateOutbox.ready, false);
  assert.equal(privateStore.provisioningRegistry()[paula.id].outboxPageId, undefined);
  const paulaResult = await privateStore.provisionFor(paula);
  assert.equal(paulaResult.outbox.id, paulaPending.pageId);
  assert.equal(paulaResult.outbox.flags[MODULE_ID].privateOutbox.ready, true);
  assert.equal(privateStore.provisioningRegistry()[paula.id].outboxPageId, paulaPending.pageId);
  assert.equal(privateStore.provisioningRegistry()[paula.id].outboxProvision, undefined);
  assert.equal(privateStore.outboxes().filter(page =>
    page.flags[MODULE_ID].privateOutbox.ownerUserId === paula.id).length, 1);

  const quinnFirst = await privateStore.provisionFor(quinn);
  const registeredOutboxId = quinnFirst.outbox.id;
  await quinnFirst.outbox.delete();
  let quinnOutboxPage = null;
  let restoreQuinnPage = null;
  JournalEntryPage.create = async (data, options) => {
    const page = await originalCreate(data, options);
    if (!quinnOutboxPage && data.flags?.[MODULE_ID]?.privateOutbox?.ownerUserId === quinn.id) {
      quinnOutboxPage = page;
      restoreQuinnPage = wrapMethod(page, "update", original => async (changes, opts) => {
        if (Object.hasOwn(changes, `flags.${MODULE_ID}.privateOutbox.ready`)) {
          throw new Error("registered outbox ready interrupted");
        }
        return original(changes, opts);
      });
    }
    return page;
  };
  try {
    await assert.rejects(privateStore.provisionFor(quinn), /registered outbox ready interrupted/);
  } finally {
    JournalEntryPage.create = originalCreate;
    restoreQuinnPage?.();
  }
  const quinnPending = privateStore.provisioningRegistry()[quinn.id]?.outboxProvision;
  assert.ok(quinnPending);
  assert.equal(quinnPending.pageId, registeredOutboxId);
  assert.equal(quinnOutboxPage.id, registeredOutboxId);
  assert.equal(privateStore.provisioningRegistry()[quinn.id].outboxPageId, registeredOutboxId);
  const quinnResult = await privateStore.provisionFor(quinn);
  assert.equal(quinnResult.outbox.id, registeredOutboxId);
  assert.equal(quinnResult.outbox.flags[MODULE_ID].privateOutbox.ready, true);
  assert.equal(privateStore.provisioningRegistry()[quinn.id].outboxProvision, undefined);
  assert.equal(privateStore.outboxes().filter(page =>
    page.flags[MODULE_ID].privateOutbox.ownerUserId === quinn.id).length, 1);
});

test("ID collisions skip unrelated pages and refuse metadata-only matches", async () => {
  const rita = makeUser("CollideRita0001", { name: "Rita" });
  const simon = makeUser("CollideSimon001", { name: "Simon" });
  const tina = makeUser("CollideTina0001", { name: "Tina" });
  const owen = makeUser("CollideOwen0001", { name: "Owen" });
  const { containers } = await freshProvisioning([rita, simon, tina, owen]);
  const originalCreate = JournalEntryPage.create;

  const ritaFirstId = candidatePageId(rita.id, 0);
  const ritaSecondId = candidatePageId(rita.id, 1);
  let ritaCollision = false;
  JournalEntryPage.create = async (data, options) => {
    if (!ritaCollision && data.flags?.[MODULE_ID]?.private?.ownerUserId === rita.id) {
      ritaCollision = true;
      await originalCreate({
        ...workspaceData(owen), _id: data._id, name: "Unrelated workspace collision"
      }, { parent: options.parent, keepId: true });
      throw new Error("duplicate id");
    }
    return originalCreate(data, options);
  };
  let ritaResult;
  try {
    ritaResult = await privateStore.provisionFor(rita);
  } finally {
    JournalEntryPage.create = originalCreate;
  }
  const ritaConflict = containers.private.pages.get(ritaFirstId);
  assert.ok(ritaConflict);
  assert.equal(ritaConflict.name, "Unrelated workspace collision");
  assert.deepEqual(ritaConflict.ownership, { default: 0, [owen.id]: 3 });
  assert.equal(ritaResult.workspace.id, ritaSecondId);
  assert.equal(privateStore.provisioningRegistry()[rita.id].workspacePageId, ritaSecondId);
  assert.equal(privateStore.provisioningRegistry()[rita.id].workspaceProvision, undefined);
  assert.equal(privateStore.pages().filter(page => privateStore.ownerId(page) === rita.id).length, 1);

  const simonFirstId = candidatePageId(simon.id, 0);
  const pagesBeforeSimon = new Set(containers.private.pages.keys());
  let simonCollision = false;
  JournalEntryPage.create = async (data, options) => {
    if (!simonCollision && data.flags?.[MODULE_ID]?.private?.ownerUserId === simon.id) {
      simonCollision = true;
      await originalCreate({
        ...workspaceData(simon), _id: data._id, name: "Metadata matching conflict",
        ownership: { default: 0, [owen.id]: 3 }
      }, { parent: options.parent, keepId: true });
      throw new Error("duplicate id");
    }
    return originalCreate(data, options);
  };
  try {
    await assert.rejects(privateStore.provisionFor(simon), /binding conflicts/);
  } finally {
    JournalEntryPage.create = originalCreate;
  }
  const simonConflict = containers.private.pages.get(simonFirstId);
  assert.ok(simonConflict);
  assert.deepEqual(simonConflict.ownership, { default: 0, [owen.id]: 3 },
    "metadata-only match must not grant the page to the target user");
  assert.equal(simonConflict.name, "Metadata matching conflict");
  assert.equal(privateStore.provisioningRegistry()[simon.id].workspacePageId, undefined);
  assert.equal(privateStore.provisioningRegistry()[simon.id].workspaceProvision?.pageId, simonFirstId);
  assert.deepEqual([...containers.private.pages.keys()].sort(),
    [...pagesBeforeSimon, simonFirstId].sort());

  const tinaOutboxFirst = candidatePageId(`outbox:${tina.id}`, 0);
  const tinaOutboxSecond = candidatePageId(`outbox:${tina.id}`, 1);
  let tinaCollision = false;
  JournalEntryPage.create = async (data, options) => {
    if (!tinaCollision && data.flags?.[MODULE_ID]?.privateOutbox?.ownerUserId === tina.id) {
      tinaCollision = true;
      await originalCreate({
        ...outboxData(owen), _id: data._id, name: "Unrelated outbox collision"
      }, { parent: options.parent, keepId: true });
      throw new Error("duplicate id");
    }
    return originalCreate(data, options);
  };
  let tinaResult;
  try {
    tinaResult = await privateStore.provisionFor(tina);
  } finally {
    JournalEntryPage.create = originalCreate;
  }
  const tinaConflict = containers.private.pages.get(tinaOutboxFirst);
  assert.ok(tinaConflict);
  assert.equal(tinaConflict.name, "Unrelated outbox collision");
  assert.deepEqual(tinaConflict.ownership, { default: 0, [owen.id]: 3 });
  assert.equal(tinaResult.outbox.id, tinaOutboxSecond);
  assert.equal(privateStore.provisioningRegistry()[tina.id].outboxPageId, tinaOutboxSecond);
  assert.equal(privateStore.provisioningRegistry()[tina.id].outboxProvision, undefined);
  assert.equal(privateStore.outboxes().filter(page =>
    page.flags[MODULE_ID].privateOutbox.ownerUserId === tina.id).length, 1);
});

test("redirecting a pending invitation clears only the old page binding and preserves outboxes", async () => {
  const alice = makeUser("RedirectAlice01", { name: "Redirect Alice" });
  const bob = makeUser("RedirectBob0001", { name: "Redirect Bob" });
  const { containers } = await freshProvisioning([alice, bob]);
  const aliceFirst = await privateStore.provisionFor(alice);
  const workspace = privateStore.read(aliceFirst.workspace);
  workspace.layout.subBoards.default.name = "Invitation desk";
  await privateStore.save(aliceFirst.workspace, workspace, 0);
  const page = aliceFirst.workspace;
  const aliceOutboxId = aliceFirst.outbox.id;
  await privateStore.detach(page);
  await privateStore.assign(page, alice.id);

  const bobOutbox = await JournalEntryPage.create({
    ...outboxData(bob), _id: "BobOutboxKeep001"
  }, { parent: containers.private, keepId: true });
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${bob.id}.outboxPageId`]: bobOutbox.id
  });
  const pagesBefore = [...containers.private.pages.keys()].sort();
  await privateStore.assign(page, bob.id);

  assert.equal(privateStore.state(page), "pending");
  assert.equal(privateStore.flags(page).ownerUserId, null);
  assert.equal(privateStore.flags(page).pendingOwnerUserId, bob.id);
  assert.deepEqual(page.ownership, { default: 0 });
  assert.equal(privateStore.pendingAssignments().entries[page.id], bob.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, aliceOutboxId);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, page.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].outboxPageId, bobOutbox.id);
  assert.equal(privateStore.pendingFor(alice.id), null);
  assert.equal(privateStore.activeFor(alice.id), null);
  assert.equal(privateStore.pendingFor(bob.id)?.id, page.id);
  assert.ok(privateStore.assignmentProblem(page, alice.id, { pending: true }));
  assert.equal(privateStore.assignmentProblem(page, bob.id, { pending: true }), null);
  await assert.rejects(privateStore.accept(page, alice.id), /not assigned/);
  await assert.rejects(privateStore.decline(page, alice.id), /not assigned/);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);

  await privateStore.accept(page, bob.id);
  assert.equal(privateStore.activeFor(bob.id)?.id, page.id);
  assert.deepEqual(page.ownership, { default: 0, [bob.id]: 3 });
  assert.equal(privateStore.pendingAssignments().entries[page.id], undefined);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, aliceOutboxId);
  assert.equal(privateStore.provisioningRegistry()[bob.id].outboxPageId, bobOutbox.id);
  assert.equal(privateStore.read(page).layout.subBoards.default.name, "Invitation desk");

  const aliceNext = await privateStore.provisionFor(alice);
  assert.notEqual(aliceNext.workspace.id, page.id);
  assert.equal(aliceNext.outbox.id, aliceOutboxId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, aliceNext.workspace.id);
  assert.equal(privateStore.outboxes().filter(item =>
    item.flags[MODULE_ID].privateOutbox.ownerUserId === alice.id).length, 1);
});

test("declining and detaching redirected invitations update the next provisioning pass", async () => {
  const alice = makeUser("RedirectDeclA01", { name: "Decline Alice" });
  const bob = makeUser("RedirectDeclB01", { name: "Decline Bob" });
  const { containers } = await freshProvisioning([alice, bob]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const aliceOutboxId = first.outbox.id;
  await privateStore.detach(page);
  await privateStore.assign(page, alice.id);
  await privateStore.assign(page, bob.id);
  await privateStore.decline(page, bob.id);

  assert.equal(privateStore.state(page), "orphaned");
  assert.equal(privateStore.ownerId(page), null);
  assert.equal(privateStore.flags(page).pendingOwnerUserId, null);
  assert.deepEqual(page.ownership, { default: 0 });
  assert.equal(privateStore.pendingAssignments().entries[page.id], undefined);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, aliceOutboxId);

  const bobNext = await privateStore.provisionFor(bob);
  assert.notEqual(bobNext.workspace.id, page.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, bobNext.workspace.id);
  assert.ok(containers.private.pages.get(page.id), "the declined workspace is retained");
  assert.equal(privateStore.pages().filter(item => privateStore.ownerId(item) === bob.id).length, 1);
  const aliceNext = await privateStore.provisionFor(alice);
  assert.notEqual(aliceNext.workspace.id, page.id);
  assert.equal(aliceNext.outbox.id, aliceOutboxId);
  assert.equal(privateStore.pages().filter(item => privateStore.ownerId(item) === alice.id).length, 1);
});

test("detaching a redirected invitation clears only bindings that still name that page", async () => {
  const alice = makeUser("RedirectDetA01", { name: "Detach Alice" });
  const bob = makeUser("RedirectDetB01", { name: "Detach Bob" });
  const carol = makeUser("RedirectDetC01", { name: "Detach Carol" });
  const { containers } = await freshProvisioning([alice, bob, carol]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const aliceOutboxId = first.outbox.id;
  const carolNext = await JournalEntryPage.create({
    ...workspaceData(carol), _id: "CarolNewerPage01"
  }, { parent: containers.private, keepId: true });
  await privateStore.detach(page);
  await privateStore.assign(page, alice.id);
  await privateStore.assign(page, bob.id);
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${bob.id}.outboxPageId`]: "BobDetachOutbox1"
  });
  await privateStore.detach(page);

  assert.equal(privateStore.state(page), "orphaned");
  assert.deepEqual(page.ownership, { default: 0 });
  assert.equal(privateStore.pendingAssignments().entries[page.id], undefined);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[bob.id].outboxPageId, "BobDetachOutbox1");
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, aliceOutboxId);

  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${alice.id}.workspacePageId`]:
      carolNext.id
  });
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, carolNext.id);
  assert.equal(carolNext.ownership[carol.id], 3);
});

test("interrupted redirect retry preserves a newer assignment and never grants early", async () => {
  const alice = makeUser("RedirectRetryA", { name: "Retry Alice" });
  const bob = makeUser("RedirectRetryB", { name: "Retry Bob" });
  const { containers } = await freshProvisioning([alice, bob]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const aliceOutboxId = first.outbox.id;
  await privateStore.detach(page);
  await privateStore.assign(page, alice.id);
  const pagesBefore = [...containers.private.pages.keys()].sort();

  let redirectInterrupted = false;
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (!redirectInterrupted
        && Object.keys(changes).some(key =>
          key.includes(`pendingAssignments.entries.${page.id}`))) {
      redirectInterrupted = true;
      throw new Error("registry redirect interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.assign(page, bob.id), /registry redirect interrupted/);
  restore();

  assert.equal(privateStore.flags(page).pendingOwnerUserId, bob.id);
  assert.equal(privateStore.pendingAssignments().entries[page.id], alice.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, page.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id]?.workspacePageId, undefined);
  assert.deepEqual(page.ownership, { default: 0 });
  assert.throws(() => privateStore.pendingFor(bob.id), /inconsistent/i);
  await assert.rejects(privateStore.accept(page, bob.id), /not assigned/);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore,
    "the interrupted redirect creates no page");

  const newer = await JournalEntryPage.create({
    ...workspaceData(alice), _id: "AliceNewerPage01"
  }, { parent: containers.private, keepId: true });
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${alice.id}.workspacePageId`]: newer.id
  });

  await privateStore.assign(page, bob.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, newer.id,
    "a newer assignment for the old recipient is preserved");
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, aliceOutboxId);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, page.id);
  assert.equal(privateStore.pendingAssignments().entries[page.id], bob.id);
  assert.deepEqual(newer.ownership, { default: 0, [alice.id]: 3 });
  assert.deepEqual(page.ownership, { default: 0 }, "no grant is written before acceptance");

  await privateStore.accept(page, bob.id);
  assert.deepEqual(page.ownership, { default: 0, [bob.id]: 3 });
  assert.deepEqual(newer.ownership, { default: 0, [alice.id]: 3 });
  const aliceNext = await privateStore.provisionFor(alice);
  assert.equal(aliceNext.workspace.id, newer.id);
  assert.equal(aliceNext.outbox.id, aliceOutboxId);
  const bobNext = await privateStore.provisionFor(bob);
  assert.equal(bobNext.workspace.id, page.id);
  assert.equal(privateStore.pages().filter(item => privateStore.ownerId(item) === bob.id).length, 1);
});

test("redirect parent write acknowledgement loss is idempotent on retry", async () => {
  const alice = makeUser("RedirectAckA001", { name: "Ack Alice" });
  const bob = makeUser("RedirectAckB001", { name: "Ack Bob" });
  const { containers } = await freshProvisioning([alice, bob]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const aliceOutboxId = first.outbox.id;
  await privateStore.detach(page);
  await privateStore.assign(page, alice.id);
  const pagesBefore = [...containers.private.pages.keys()].sort();

  let acked = false;
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    const matching = Object.keys(changes).some(key =>
      key.includes(`pendingAssignments.entries.${page.id}`));
    const result = await original(changes, options);
    if (!acked && matching) {
      acked = true;
      throw new Error("redirect acknowledgement lost");
    }
    return result;
  });
  await assert.rejects(privateStore.assign(page, bob.id), /redirect acknowledgement lost/);
  restore();

  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, page.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, aliceOutboxId);
  assert.equal(privateStore.pendingAssignments().entries[page.id], bob.id);
  assert.deepEqual(page.ownership, { default: 0 });
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);

  await privateStore.assign(page, bob.id);
  await privateStore.accept(page, bob.id);
  assert.deepEqual(page.ownership, { default: 0, [bob.id]: 3 });
  assert.equal(privateStore.activeFor(bob.id)?.id, page.id);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore,
    "retry and acceptance do not duplicate pages");
});

test("GM startup reconciliation repairs an active detach after its binding clear is interrupted", async () => {
  const alice = makeUser("RedirectDetachA", { name: "DetachRetry Alice" });
  const { containers } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  let oldPage = first.workspace;
  const oldPageId = oldPage.id;
  const aliceOutboxId = first.outbox.id;
  const workspace = privateStore.read(oldPage);
  workspace.layout.subBoards.default.name = "Original orphan content";
  await privateStore.save(oldPage, workspace, 0);
  const originalWorkspace = privateStore.flags(oldPage).workspace;

  let fired = false;
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (!fired && Object.keys(changes).some(key =>
      key.includes(`entries.${alice.id}.workspacePageId`))) {
      fired = true;
      throw new Error("active detach binding clear interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(oldPage), /active detach binding clear interrupted/);
  restore();
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, oldPageId,
    "the failed binding clear remains for startup reconciliation");
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId: oldPageId, userId: alice.id, action: "detach" },
    "trusted parent evidence records the explicit detach intent");
  assert.equal(privateStore.state(containers.private.pages.get(oldPageId)), "orphaned");
  assert.deepEqual(containers.private.pages.get(oldPageId).ownership, { default: 0 });
  assert.equal(privateStore.pendingAssignments()?.entries?.[oldPageId], undefined);
  oldPage = null;

  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  const binding = privateStore.provisioningRegistry()[alice.id];
  assert.notEqual(binding.workspacePageId, oldPageId);
  assert.equal(binding.outboxPageId, aliceOutboxId);
  assert.equal(binding.workspaceRelease, undefined);
  assert.equal(privateStore.activeFor(alice.id)?.id, binding.workspacePageId);
  assert.ok(privateStore.findById(binding.workspacePageId));
  const oldOrphan = containers.private.pages.get(oldPageId);
  assert.ok(oldOrphan);
  assert.equal(privateStore.state(oldOrphan), "orphaned");
  assert.equal(privateStore.flags(oldOrphan).workspace, originalWorkspace);
  assert.equal(privateStore.outboxes().filter(item =>
    item.flags[MODULE_ID].privateOutbox.ownerUserId === alice.id).length, 1);
  assert.equal(privateStore.pages().filter(item => privateStore.ownerId(item) === alice.id).length, 1);

  const pageIds = [...containers.private.pages.keys()].sort();
  const repeat = await privateStore.provisionEligible();
  assert.deepEqual(repeat.failures, []);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pageIds);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, binding.workspacePageId);
  assert.equal(privateStore.flags(oldOrphan).workspace, originalWorkspace);
});

test("GM startup reconciliation repairs a pending decline after its binding clear is interrupted", async () => {
  const bob = makeUser("RedirectDecl2B", { name: "DeclineRetry Bob" });
  const { containers } = await freshProvisioning([bob]);
  const first = await privateStore.createFor(bob);
  const oldPageId = first.id;
  const bobOutbox = await JournalEntryPage.create({
    ...outboxData(bob), _id: "BobDeclineOutbox1"
  }, { parent: containers.private, keepId: true });
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${bob.id}.outboxPageId`]: bobOutbox.id
  });
  const workspace = privateStore.read(first);
  workspace.layout.subBoards.default.name = "Declined original content";
  await privateStore.save(first, workspace, 0);
  const originalWorkspace = privateStore.flags(first).workspace;
  await privateStore.detach(first);
  await privateStore.assign(first, bob.id);
  let pendingPage = first;
  let fired = false;
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (!fired && Object.keys(changes).some(key =>
      key.includes(`entries.${bob.id}.workspacePageId`))) {
      fired = true;
      throw new Error("decline binding clear interrupted");
    }
    return original(changes, options);
  });
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, oldPageId);
  await assert.rejects(privateStore.decline(pendingPage, bob.id), /decline binding clear interrupted/);
  restore();
  pendingPage = null;
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, oldPageId,
    "the failed binding clear remains for startup reconciliation");
  assert.deepEqual(privateStore.provisioningRegistry()[bob.id].workspaceRelease,
    { pageId: oldPageId, userId: bob.id, action: "decline" },
    "trusted parent evidence records the authorized decline intent");
  assert.equal(privateStore.state(containers.private.pages.get(oldPageId)), "orphaned");
  assert.deepEqual(containers.private.pages.get(oldPageId).ownership, { default: 0 });
  assert.equal(privateStore.pendingAssignments().entries[oldPageId], undefined);

  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  const binding = privateStore.provisioningRegistry()[bob.id];
  assert.notEqual(binding.workspacePageId, oldPageId);
  assert.equal(binding.outboxPageId, bobOutbox.id);
  assert.equal(binding.workspaceRelease, undefined);
  assert.equal(privateStore.activeFor(bob.id)?.id, binding.workspacePageId);
  const oldOrphan = containers.private.pages.get(oldPageId);
  assert.ok(oldOrphan);
  assert.equal(privateStore.state(oldOrphan), "orphaned");
  assert.equal(privateStore.flags(oldOrphan).workspace, originalWorkspace);
  assert.equal(privateStore.outboxes().filter(item =>
    item.flags[MODULE_ID].privateOutbox.ownerUserId === bob.id).length, 1);
  assert.equal(privateStore.pages().filter(item => privateStore.ownerId(item) === bob.id).length, 1);

  const pageIds = [...containers.private.pages.keys()].sort();
  const repeat = await privateStore.provisionEligible();
  assert.deepEqual(repeat.failures, []);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pageIds);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, binding.workspacePageId);
  assert.equal(privateStore.flags(oldOrphan).workspace, originalWorkspace);
});

test("release intent is recorded before losing owner, and a lost marker acknowledgement never bypasses startup verification", async () => {
  const alice = makeUser("ReleaseIntentA1", { name: "Intent Alice" });
  const { containers } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const outboxId = first.outbox.id;
  const pageId = page.id;

  let restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.endsWith(".workspaceRelease"))) {
      throw new Error("release intent write interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(page), /release intent write interrupted/);
  restore();
  assert.equal(privateStore.state(page), "active");
  assert.equal(privateStore.ownerId(page), alice.id);
  assert.deepEqual(page.ownership, { default: 0, [alice.id]: 3 });
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);

  let acked = false;
  restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    const marker = Object.keys(changes).some(key => key.endsWith(".workspaceRelease"));
    const result = await original(changes, options);
    if (!acked && marker) {
      acked = true;
      throw new Error("release intent acknowledgement lost");
    }
    return result;
  });
  await assert.rejects(privateStore.detach(page), /release intent acknowledgement lost/);
  restore();
  assert.equal(privateStore.state(page), "active");
  assert.equal(privateStore.ownerId(page), alice.id);
  assert.deepEqual(page.ownership, { default: 0, [alice.id]: 3 });
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId, userId: alice.id, action: "detach" });
  const pagesBefore = [...containers.private.pages.keys()].sort();
  const startup = await privateStore.provisionEligible();
  assert.equal(startup.failures.length, 1);
  assert.match(startup.failures[0].error.message, /binding conflicts/);
  assert.equal(privateStore.state(page), "active");
  assert.deepEqual(page.ownership, { default: 0, [alice.id]: 3 });
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, pageId);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);

  await privateStore.detach(page);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  const next = await privateStore.provisionEligible();
  assert.deepEqual(next.failures, []);
  assert.notEqual(privateStore.provisioningRegistry()[alice.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, outboxId);
});

test("pending decline records intent before consuming the invitation and finishes a partial page detach on startup", async () => {
  const bob = makeUser("PartialDeclineB1", { name: "Partial Decline Bob" });
  const { containers } = await freshProvisioning([bob]);
  const page = await privateStore.createFor(bob);
  const pageId = page.id;
  const bobOutbox = await JournalEntryPage.create({
    ...outboxData(bob), _id: "BobPartialOutbox1"
  }, { parent: containers.private, keepId: true });
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${bob.id}.outboxPageId`]: bobOutbox.id
  });
  const workspace = privateStore.read(page);
  workspace.layout.subBoards.default.name = "Partial decline content";
  await privateStore.save(page, workspace, 0);
  const originalWorkspace = privateStore.flags(page).workspace;
  await privateStore.detach(page);
  await privateStore.assign(page, bob.id);

  let restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.endsWith(".workspaceRelease"))) {
      throw new Error("decline intent interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.decline(page, bob.id), /decline intent interrupted/);
  restore();
  assert.equal(privateStore.state(page), "pending");
  assert.equal(privateStore.flags(page).pendingOwnerUserId, bob.id);
  assert.equal(privateStore.pendingAssignments().entries[pageId], bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspaceRelease, undefined);

  restore = wrapMethod(page, "update", original => async (changes, options) => {
    if (changes[`flags.${MODULE_ID}.private.state`] === "orphaned") {
      throw new Error("decline page flags interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.decline(page, bob.id), /decline page flags interrupted/);
  restore();
  assert.equal(privateStore.state(page), "pending");
  assert.equal(privateStore.flags(page).pendingOwnerUserId, bob.id);
  assert.deepEqual(page.ownership, { default: 0 });
  assert.equal(privateStore.pendingAssignments().entries[pageId], undefined,
    "the invitation record is already consumed before the page flags write");
  assert.deepEqual(privateStore.provisioningRegistry()[bob.id].workspaceRelease,
    { pageId, userId: bob.id, action: "decline" });
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);

  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  const binding = privateStore.provisioningRegistry()[bob.id];
  assert.notEqual(binding.workspacePageId, pageId);
  assert.equal(binding.outboxPageId, bobOutbox.id);
  assert.equal(binding.workspaceRelease, undefined);
  const oldOrphan = containers.private.pages.get(pageId);
  assert.equal(privateStore.state(oldOrphan), "orphaned");
  assert.deepEqual(oldOrphan.ownership, { default: 0 });
  assert.equal(privateStore.flags(oldOrphan).workspace, originalWorkspace);
  assert.equal(privateStore.activeFor(bob.id)?.id, binding.workspacePageId);
  assert.equal(privateStore.pages().filter(item => privateStore.ownerId(item) === bob.id).length, 1);

  const pageIds = [...containers.private.pages.keys()].sort();
  const repeat = await privateStore.provisionEligible();
  assert.deepEqual(repeat.failures, []);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pageIds);
});

test("active detach that cleared grants before the orphan flag write recovers on startup", async () => {
  const alice = makeUser("PartialDetachA1", { name: "Partial Detach Alice" });
  const { containers } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const pageId = page.id;
  const outboxId = first.outbox.id;
  const workspace = privateStore.read(page);
  workspace.layout.subBoards.default.name = "Partial detach content";
  await privateStore.save(page, workspace, 0);
  const originalWorkspace = privateStore.flags(page).workspace;

  const restore = wrapMethod(page, "update", original => async (changes, options) => {
    if (changes[`flags.${MODULE_ID}.private.state`] === "orphaned") {
      throw new Error("detach page flags interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(page), /detach page flags interrupted/);
  restore();
  assert.equal(privateStore.state(page), "active");
  assert.equal(privateStore.ownerId(page), alice.id);
  assert.deepEqual(page.ownership, { default: 0 });
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId, userId: alice.id, action: "detach" });
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, pageId);

  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  const binding = privateStore.provisioningRegistry()[alice.id];
  assert.notEqual(binding.workspacePageId, pageId);
  assert.equal(binding.outboxPageId, outboxId);
  assert.equal(binding.workspaceRelease, undefined);
  const oldOrphan = containers.private.pages.get(pageId);
  assert.equal(privateStore.state(oldOrphan), "orphaned");
  assert.deepEqual(oldOrphan.ownership, { default: 0 });
  assert.equal(privateStore.flags(oldOrphan).workspace, originalWorkspace);
  assert.equal(privateStore.activeFor(alice.id)?.id, binding.workspacePageId);
  assert.equal(privateStore.pages().filter(item => privateStore.ownerId(item) === alice.id).length, 1);
});

test("startup rejects missing release pages, unrelated grants and malformed evidence without mutation", async () => {
  const alice = makeUser("RejectReleaseA1", { name: "Reject Release Alice" });
  let { containers, localGm } = await freshProvisioning([alice]);
  let first = await privateStore.provisionFor(alice);
  let oldPage = first.workspace;
  const oldPageId = oldPage.id;
  let restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(`entries.${alice.id}.workspacePageId`))) {
      throw new Error("binding clear interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(oldPage), /binding clear interrupted/);
  restore();
  await oldPage.update({ ownership: { default: 0, [localGm.id]: 3 } }, { recursive: false });
  const grantWorkspace = privateStore.flags(oldPage).workspace;
  const grantPages = [...containers.private.pages.keys()].sort();
  let startup = await privateStore.provisionEligible();
  assert.ok(startup.failures.some(entry => entry.userId === alice.id
    && /binding conflicts/.test(entry.error.message)));
  assert.deepEqual(oldPage.ownership, { default: 0, [localGm.id]: 3 });
  assert.equal(privateStore.flags(oldPage).workspace, grantWorkspace);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, oldPageId);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId: oldPageId, userId: alice.id, action: "detach" });
  assert.deepEqual([...containers.private.pages.keys()].sort(), grantPages);

  ({ containers } = await freshProvisioning([alice]));
  first = await privateStore.provisionFor(alice);
  oldPage = first.workspace;
  restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(`entries.${alice.id}.workspacePageId`))) {
      throw new Error("binding clear interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(oldPage), /binding clear interrupted/);
  restore();
  await oldPage.delete();
  const pagesAfterDelete = [...containers.private.pages.keys()].sort();
  startup = await privateStore.provisionEligible();
  assert.ok(startup.failures.some(entry => entry.userId === alice.id
    && /registered private desk is missing/.test(entry.error.message)));
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, oldPage.id);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId: oldPage.id, userId: alice.id, action: "detach" });
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesAfterDelete);

  ({ containers } = await freshProvisioning([alice]));
  first = await privateStore.provisionFor(alice);
  oldPage = first.workspace;
  const originalWorkspace = privateStore.flags(oldPage).workspace;
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${alice.id}.workspaceRelease`]:
      { pageId: oldPage.id, userId: alice.id, action: "detach", extra: true }
  });
  const malformedPages = [...containers.private.pages.keys()].sort();
  startup = await privateStore.provisionEligible();
  assert.ok(startup.failures.some(entry => entry.userId === alice.id
    && /binding conflicts/.test(entry.error.message)));
  assert.equal(privateStore.flags(oldPage).workspace, originalWorkspace);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, oldPage.id);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId: oldPage.id, userId: alice.id, action: "detach", extra: true });
  assert.deepEqual([...containers.private.pages.keys()].sort(), malformedPages);
});

test("GM re-invitation on the same page retires a matching interrupted decline intent", async () => {
  const bob = makeUser("StaleInviteBob1", { name: "Stale Invite Bob" });
  const { containers } = await freshProvisioning([bob]);
  const page = await privateStore.createFor(bob);
  const pageId = page.id;
  await privateStore.detach(page);
  await privateStore.assign(page, bob.id);
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(`entries.${bob.id}.workspacePageId`))) {
      throw new Error("decline binding clear interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.decline(page, bob.id), /decline binding clear interrupted/);
  restore();
  assert.deepEqual(privateStore.provisioningRegistry()[bob.id].workspaceRelease,
    { pageId, userId: bob.id, action: "decline" });

  await privateStore.assign(page, bob.id);
  assert.equal(privateStore.state(page), "pending");
  assert.equal(privateStore.flags(page).pendingOwnerUserId, bob.id);
  assert.equal(privateStore.pendingAssignments().entries[pageId], bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspaceRelease, undefined);
  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  assert.equal(privateStore.state(page), "pending");
  assert.equal(privateStore.flags(page).pendingOwnerUserId, bob.id);
  assert.deepEqual(page.ownership, { default: 0 });
  assert.equal(privateStore.pendingAssignments().entries[pageId], bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);
  assert.equal(privateStore.pendingFor(bob.id)?.id, pageId);
  await privateStore.accept(page, bob.id);
  assert.equal(privateStore.activeFor(bob.id)?.id, pageId);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspaceRelease, undefined);
});

test("GM reassignment to another user retires the matching old release intent and startup succeeds", async () => {
  const alice = makeUser("StaleMoveAlice1", { name: "Stale Move Alice" });
  const bob = makeUser("StaleMoveBob001", { name: "Stale Move Bob" });
  const { containers } = await freshProvisioning([alice, bob]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const pageId = page.id;
  const aliceOutboxId = first.outbox.id;
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(`entries.${alice.id}.workspacePageId`))) {
      throw new Error("detach binding clear interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(page), /detach binding clear interrupted/);
  restore();
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId, userId: alice.id, action: "detach" });

  await privateStore.assign(page, bob.id);
  assert.equal(privateStore.pendingAssignments().entries[pageId], bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined,
    "authorized reassignment supersedes the matching old release intent");
  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  assert.equal(privateStore.state(page), "pending");
  assert.equal(privateStore.flags(page).pendingOwnerUserId, bob.id);
  assert.deepEqual(page.ownership, { default: 0 });
  assert.equal(privateStore.pendingAssignments().entries[pageId], bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);
  const aliceBinding = privateStore.provisioningRegistry()[alice.id];
  assert.notEqual(aliceBinding.workspacePageId, pageId);
  assert.equal(aliceBinding.workspacePageId, privateStore.activeFor(alice.id)?.id);
  assert.equal(aliceBinding.outboxPageId, aliceOutboxId);
  assert.equal(aliceBinding.workspaceRelease, undefined);
  const pageIds = [...containers.private.pages.keys()].sort();
  const repeat = await privateStore.provisionEligible();
  assert.deepEqual(repeat.failures, []);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pageIds);
});

test("startup recovery preserves a newer recipient assignment and unrelated workspaces", async () => {
  const alice = makeUser("NewerAssignA001", { name: "Newer Alice" });
  const bob = makeUser("NewerAssignB001", { name: "Newer Bob" });
  const { containers } = await freshProvisioning([alice, bob]);
  const first = await privateStore.provisionFor(alice);
  const oldPage = first.workspace;
  const oldPageId = oldPage.id;
  const aliceOutboxId = first.outbox.id;
  const bobFirst = await privateStore.provisionFor(bob);
  const bobBinding = structuredClone(privateStore.provisioningRegistry()[bob.id]);
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(`entries.${alice.id}.workspacePageId`))) {
      throw new Error("detach binding clear interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(oldPage), /detach binding clear interrupted/);
  restore();

  const newer = await JournalEntryPage.create(workspaceData(alice), { parent: containers.private });
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${alice.id}.workspacePageId`]: newer.id
  });
  const pagesBefore = [...containers.private.pages.keys()].sort();
  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, newer.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, aliceOutboxId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  assert.equal(privateStore.activeFor(alice.id)?.id, newer.id);
  assert.deepEqual(newer.ownership, { default: 0, [alice.id]: 3 });
  assert.deepEqual(privateStore.provisioningRegistry()[bob.id], bobBinding);
  assert.equal(privateStore.activeFor(bob.id)?.id, bobFirst.workspace.id);
  assert.equal(privateStore.state(oldPage), "orphaned");
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);

  const repeat = await privateStore.provisionEligible();
  assert.deepEqual(repeat.failures, []);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, newer.id);
});

test("orphaned page metadata without trusted release evidence never clears a binding", async () => {
  const alice = makeUser("NoMarkerAlice01", { name: "No Marker Alice" });
  const { containers } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const pageId = page.id;
  const workspace = privateStore.flags(page).workspace;
  await page.update({ ownership: { default: 0 } }, { recursive: false });
  await page.update({
    [`flags.${MODULE_ID}.private.ownerUserId`]: null,
    [`flags.${MODULE_ID}.private.pendingOwnerUserId`]: null,
    [`flags.${MODULE_ID}.private.state`]: "orphaned"
  });
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  const pagesBefore = [...containers.private.pages.keys()].sort();
  const startup = await privateStore.provisionEligible();
  assert.ok(startup.failures.some(entry => entry.userId === alice.id
    && /binding conflicts/.test(entry.error.message)));
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  assert.equal(privateStore.flags(page).workspace, workspace);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);
});

test("user removal keeps its existing binding behavior without writing release evidence", async () => {
  const alice = makeUser("RemovalAlice001", { name: "Removal Alice" });
  const { containers } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const pageId = page.id;
  await privateStore.orphanUser(alice.id);
  assert.equal(privateStore.state(page), "orphaned");
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  const pagesBefore = [...containers.private.pages.keys()].sort();
  const startup = await privateStore.provisionEligible();
  assert.ok(startup.failures.some(entry => entry.userId === alice.id
    && /binding conflicts/.test(entry.error.message)));
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);
});

test("lost finish acknowledgement after binding clear still leaves a safe repeatable startup", async () => {
  const alice = makeUser("LostFinishAck01", { name: "Lost Finish Alice" });
  const { containers } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const pageId = page.id;
  const outboxId = first.outbox.id;
  const workspace = privateStore.read(page);
  workspace.layout.subBoards.default.name = "Lost finish content";
  await privateStore.save(page, workspace, 0);
  const originalWorkspace = privateStore.flags(page).workspace;

  let acked = false;
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    const clearsBinding = Object.keys(changes).some(key =>
      key.includes(`entries.${alice.id}.workspacePageId`));
    const result = await original(changes, options);
    if (!acked && clearsBinding) {
      acked = true;
      throw new Error("finish acknowledgement lost");
    }
    return result;
  });
  await assert.rejects(privateStore.detach(page), /finish acknowledgement lost/);
  restore();
  assert.equal(privateStore.state(page), "orphaned");
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);

  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  const binding = privateStore.provisioningRegistry()[alice.id];
  assert.notEqual(binding.workspacePageId, pageId);
  assert.equal(binding.outboxPageId, outboxId);
  assert.equal(privateStore.flags(containers.private.pages.get(pageId)).workspace, originalWorkspace);
  assert.equal(privateStore.pages().filter(item => privateStore.ownerId(item) === alice.id).length, 1);
  const pageIds = [...containers.private.pages.keys()].sort();
  const repeat = await privateStore.provisionEligible();
  assert.deepEqual(repeat.failures, []);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pageIds);
});

test("re-invitation retires only its matching release while preserving unrelated releases and newer bindings", async () => {
  const alice = makeUser("ReleaseKeepA001", { name: "Release Keep Alice" });
  const bob = makeUser("ReleaseKeepB001", { name: "Release Keep Bob" });
  const carol = makeUser("ReleaseKeepC001", { name: "Release Keep Carol" });
  const { containers } = await freshProvisioning([alice, bob, carol]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const pageId = page.id;
  const aliceOutboxId = first.outbox.id;
  const bobOutbox = await JournalEntryPage.create({
    ...outboxData(bob), _id: "BobAssignOutbox1"
  }, { parent: containers.private, keepId: true });
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${bob.id}.outboxPageId`]: bobOutbox.id
  });
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(`entries.${alice.id}.workspacePageId`))) {
      throw new Error("detach binding clear interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(page), /detach binding clear interrupted/);
  restore();

  const newer = await JournalEntryPage.create(workspaceData(alice), { parent: containers.private });
  const carolRelease = { pageId: "CarolOtherPage01", userId: carol.id, action: "detach" };
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${alice.id}.workspacePageId`]: newer.id,
    [`flags.${MODULE_ID}.privateProvisioning.entries.${carol.id}.workspaceRelease`]: carolRelease
  });
  await privateStore.assign(page, bob.id);

  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, newer.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, aliceOutboxId);
  assert.deepEqual(privateStore.provisioningRegistry()[carol.id].workspaceRelease, carolRelease);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[bob.id].outboxPageId, bobOutbox.id);
  assert.equal(privateStore.pendingAssignments().entries[pageId], bob.id);
});

test("accepting a still-valid invitation retires an interrupted decline intent before invitation consumption", async () => {
  const bob = makeUser("AcceptIntentB01", { name: "Accept Intent Bob" });
  const { containers } = await freshProvisioning([bob]);
  const page = await privateStore.createFor(bob);
  const pageId = page.id;
  const workspace = privateStore.read(page);
  workspace.layout.subBoards.default.name = "Accept intent content";
  await privateStore.save(page, workspace, 0);
  const originalWorkspace = privateStore.flags(page).workspace;
  await privateStore.detach(page);
  await privateStore.assign(page, bob.id);

  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key =>
      key.includes("pendingAssignments.entries") && key.includes(pageId))) {
      throw new Error("invitation consume interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.decline(page, bob.id), /invitation consume interrupted/);
  restore();
  assert.deepEqual(privateStore.provisioningRegistry()[bob.id].workspaceRelease,
    { pageId, userId: bob.id, action: "decline" });
  assert.equal(privateStore.pendingAssignments().entries[pageId], bob.id);
  assert.equal(privateStore.state(page), "pending");

  await privateStore.accept(page, bob.id);
  assert.equal(privateStore.activeFor(bob.id)?.id, pageId);
  assert.deepEqual(page.ownership, { default: 0, [bob.id]: 3 });
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspaceRelease, undefined);
  assert.equal(privateStore.pendingAssignments().entries[pageId], undefined);
  assert.equal(privateStore.flags(page).workspace, originalWorkspace);
  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  assert.equal(privateStore.activeFor(bob.id)?.id, pageId);
  assert.equal(privateStore.pages().filter(item => privateStore.ownerId(item) === bob.id).length, 1);
  const pagesAfterStartup = [...containers.private.pages.keys()].sort();
  const repeat = await privateStore.provisionEligible();
  assert.deepEqual(repeat.failures, []);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesAfterStartup);
});

test("explicit deletion after an interrupted release retires the stale release evidence", async () => {
  const alice = makeUser("DeleteReleaseA1", { name: "Delete Release Alice" });
  const { containers } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const pageId = page.id;
  const outboxId = first.outbox.id;
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(`entries.${alice.id}.workspacePageId`))) {
      throw new Error("detach binding clear interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(page), /detach binding clear interrupted/);
  restore();
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId, userId: alice.id, action: "detach" });

  await privateStore.remove(containers.private.pages.get(pageId));
  assert.equal(containers.private.pages.has(pageId), false);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, outboxId);
  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  const binding = privateStore.provisioningRegistry()[alice.id];
  assert.equal(binding.workspacePageId, privateStore.activeFor(alice.id)?.id);
  assert.equal(binding.outboxPageId, outboxId);
  assert.equal(privateStore.outboxes().filter(item =>
    item.flags[MODULE_ID].privateOutbox.ownerUserId === alice.id).length, 1);
});

test("canceled ownership and detach page writes cannot clear a binding while the page is still owned", async () => {
  const alice = makeUser("CancelDetachA01", { name: "Cancel Detach Alice" });
  await freshProvisioning([alice]);
  let result = await privateStore.provisionFor(alice);
  let page = result.workspace;
  let restore = wrapMethod(page, "update", original => async (changes, options) => {
    if (changes[`flags.${MODULE_ID}.private.state`] === "orphaned") return null;
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(page));
  restore();
  assert.equal(privateStore.state(page), "active");
  assert.equal(privateStore.flags(page).ownerUserId, alice.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, page.id);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId: page.id, userId: alice.id, action: "detach" });

  await freshProvisioning([alice]);
  result = await privateStore.provisionFor(alice);
  page = result.workspace;
  restore = wrapMethod(page, "update", original => async (changes, options) => {
    if (Object.hasOwn(changes, "ownership")) return false;
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(page));
  restore();
  assert.equal(privateStore.state(page), "active");
  assert.equal(privateStore.ownerId(page), alice.id);
  assert.deepEqual(page.ownership, { default: 0, [alice.id]: 3 });
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, page.id);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId: page.id, userId: alice.id, action: "detach" });
});

test("a canceled pending decline page write cannot clear the binding while the invitation is still targeted", async () => {
  const bob = makeUser("CancelDeclineB1", { name: "Cancel Decline Bob" });
  const { containers } = await freshProvisioning([bob]);
  const page = await privateStore.createFor(bob);
  const pageId = page.id;
  await privateStore.detach(page);
  await privateStore.assign(page, bob.id);
  const restore = wrapMethod(page, "update", original => async (changes, options) => {
    if (changes[`flags.${MODULE_ID}.private.state`] === "orphaned") return false;
    return original(changes, options);
  });
  await assert.rejects(privateStore.decline(page, bob.id));
  restore();
  assert.equal(privateStore.state(page), "pending");
  assert.equal(privateStore.flags(page).pendingOwnerUserId, bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);
  assert.deepEqual(privateStore.provisioningRegistry()[bob.id].workspaceRelease,
    { pageId, userId: bob.id, action: "decline" });
  assert.ok(containers.private.pages.get(pageId));
});

test("GM assign refuses to redirect into another user's missing registered workspace slot", async () => {
  const alice = makeUser("AssignSlotA0001", { name: "Assign Slot Alice" });
  const bob = makeUser("AssignSlotB0001", { name: "Assign Slot Bob" });
  const { containers } = await freshProvisioning([alice, bob]);
  const aliceFirst = await privateStore.provisionFor(alice);
  const aliceMissingId = aliceFirst.workspace.id;
  const aliceOutboxId = aliceFirst.outbox.id;
  const bobFirst = await privateStore.provisionFor(bob);
  const bobOutboxId = bobFirst.outbox.id;
  const orphan = bobFirst.workspace;
  const orphanId = orphan.id;
  await privateStore.detach(orphan);
  await aliceFirst.workspace.delete();
  const pagesBefore = [...containers.private.pages.keys()].sort();
  const workspaceBefore = privateStore.flags(orphan).workspace;

  await assert.rejects(privateStore.assign(orphan, alice.id),
    /registered private desk is missing/);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, aliceMissingId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, aliceOutboxId);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[bob.id].outboxPageId, bobOutboxId);
  assert.equal(privateStore.state(orphan), "orphaned");
  assert.equal(privateStore.ownerId(orphan), null);
  assert.equal(privateStore.flags(orphan).pendingOwnerUserId, null);
  assert.deepEqual(orphan.ownership, { default: 0 });
  assert.equal(privateStore.flags(orphan).workspace, workspaceBefore);
  assert.equal(privateStore.pendingAssignments()?.entries?.[orphanId], undefined);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);
});

test("injected stale release evidence after reassignment or on an intact invitation still fails closed", async () => {
  const alice = makeUser("InjectStaleA0001", { name: "Inject Stale Alice" });
  const bob = makeUser("InjectStaleB0001", { name: "Inject Stale Bob" });
  let { containers } = await freshProvisioning([alice, bob]);
  let first = await privateStore.provisionFor(alice);
  let page = first.workspace;
  const pageId = page.id;
  let restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(`entries.${alice.id}.workspacePageId`))) {
      throw new Error("detach binding clear interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.detach(page), /detach binding clear interrupted/);
  restore();
  await privateStore.assign(page, bob.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${alice.id}.workspaceRelease`]:
      { pageId, userId: alice.id, action: "detach" }
  });
  let startup = await privateStore.provisionEligible();
  assert.ok(startup.failures.some(entry => entry.userId === alice.id
    && /binding conflicts/.test(entry.error.message)));
  assert.equal(privateStore.state(page), "pending");
  assert.equal(privateStore.flags(page).pendingOwnerUserId, bob.id);
  assert.equal(privateStore.pendingAssignments().entries[pageId], bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId, userId: alice.id, action: "detach" });
  assert.deepEqual(page.ownership, { default: 0 });

  const fresh = await freshProvisioning([bob]);
  containers = fresh.containers;
  const invite = await privateStore.createFor(bob);
  const inviteId = invite.id;
  await privateStore.detach(invite);
  await privateStore.assign(invite, bob.id);
  await containers.private.update({
    [`flags.${MODULE_ID}.privateProvisioning.entries.${bob.id}.workspaceRelease`]:
      { pageId: inviteId, userId: bob.id, action: "decline" }
  });
  startup = await privateStore.provisionEligible();
  assert.ok(startup.failures.some(entry => entry.userId === bob.id
    && /binding conflicts/.test(entry.error.message)));
  assert.equal(privateStore.state(invite), "pending");
  assert.equal(privateStore.flags(invite).pendingOwnerUserId, bob.id);
  assert.equal(privateStore.pendingAssignments().entries[inviteId], bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, inviteId);
  assert.deepEqual(privateStore.provisioningRegistry()[bob.id].workspaceRelease,
    { pageId: inviteId, userId: bob.id, action: "decline" });
  assert.deepEqual(invite.ownership, { default: 0 });
});

test("canceled workspace deletion preserves the active assignment and provisioning binding", async () => {
  const alice = makeUser("CancelRemoveA01", { name: "Cancel Remove Alice" });
  const { containers } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const originalDelete = page.delete.bind(page);
  let canceled = 0;
  page.delete = async () => {
    canceled += 1;
    return null;
  };
  try {
    await assert.rejects(privateStore.remove(page));
  } finally {
    page.delete = originalDelete;
  }
  assert.equal(canceled, 1, "the canceled delete is exercised without a thrown error");
  assert.equal(containers.private.pages.has(page.id), true, "the page survives the canceled delete");
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, page.id);
  assert.equal(privateStore.ownerId(page), alice.id);
  assert.equal(privateStore.state(page), "active");
  assert.deepEqual(page.ownership, { default: 0, [alice.id]: 3 });
});

test("canceled pending workspace deletion preserves the invitation, assignment and binding", async () => {
  const bob = makeUser("CancelInviteB01", { name: "Cancel Invite Bob" });
  const { containers } = await freshProvisioning([bob]);
  const page = await privateStore.createFor(bob);
  await privateStore.detach(page);
  await privateStore.assign(page, bob.id);
  const originalDelete = page.delete.bind(page);
  page.delete = async () => false;
  try {
    await assert.rejects(privateStore.remove(page));
  } finally {
    page.delete = originalDelete;
  }
  assert.equal(containers.private.pages.has(page.id), true);
  assert.equal(privateStore.state(page), "pending");
  assert.equal(privateStore.flags(page).pendingOwnerUserId, bob.id);
  assert.equal(privateStore.pendingAssignments().entries[page.id], bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, page.id);
  assert.deepEqual(privateStore.provisioningRegistry()[bob.id].workspaceRelease, undefined);
  assert.deepEqual(page.ownership, { default: 0 });
});

test("unapplied parent cleanup after deletion needs trusted removal intent and retries once", async () => {
  const alice = makeUser("RetryRemoveA001", { name: "Retry Remove Alice" });
  const { containers, localGm } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const pageId = page.id;
  const oldName = page.name;
  let interrupted = false;
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (!interrupted && Object.keys(changes).some(key =>
      key.includes(`entries.${alice.id}.workspacePageId`))) {
      interrupted = true;
      return null;
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.remove(page));
  restore();
  assert.equal(interrupted, true);
  assert.equal(containers.private.pages.has(pageId), false, "the page itself is gone");
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, pageId);
  assert.deepEqual(privateStore.provisioningRegistry()[alice.id].workspaceRelease,
    { pageId, userId: alice.id, action: "remove" },
    "trusted parent evidence records the explicit deletion");
  const staleReference = page;
  const sameName = await JournalEntryPage.create({
    name: oldName, type: "text", ownership: { default: 0, [localGm.id]: 3 }
  }, { parent: containers.private });
  const pagesWithSameName = [...containers.private.pages.keys()].sort();

  await privateStore.remove(staleReference);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  assert.equal(privateStore.activeFor(alice.id), null);
  assert.equal(containers.private.pages.get(sameName.id).name, oldName,
    "a same-name page is never adopted as the removed workspace");
  await assert.rejects(privateStore.remove(staleReference), /no longer assigned/i);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesWithSameName);

  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  const binding = privateStore.provisioningRegistry()[alice.id];
  assert.equal(binding.workspacePageId, privateStore.activeFor(alice.id)?.id);
  assert.notEqual(binding.workspacePageId, sameName.id, "provisioning creates a fresh page by ID");
  assert.equal(privateStore.read(privateStore.activeFor(alice.id)).layout.subBoards.default.name,
    "Board 1");
  assert.ok(containers.private.pages.get(sameName.id), "the unrelated page stays untouched");
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, first.outbox.id);
});

test("lost-reply deletion, removal intent and parent cleanup verify persisted state", async () => {
  const alice = makeUser("LostReplyA00001", { name: "Lost Reply Alice" });
  const { containers } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const pageId = page.id;
  const originalDelete = page.delete.bind(page);
  page.delete = async () => {
    await originalDelete();
    throw new Error("lost delete acknowledgement");
  };
  let ackedIntent = false;
  const restoreIntent = wrapMethod(containers.private, "update", original => async (changes, options) => {
    const intent = Object.keys(changes).some(key =>
      key.includes(`entries.${alice.id}.workspaceRelease`));
    const result = await original(changes, options);
    if (!ackedIntent && intent) {
      ackedIntent = true;
      throw new Error("lost removal intent acknowledgement");
    }
    return result;
  });
  let ackedCleanup = false;
  const restoreCleanup = wrapMethod(containers.private, "update", original => async (changes, options) => {
    const cleanup = Object.keys(changes).some(key =>
      key.includes(`entries.${alice.id}.workspacePageId`));
    const result = await original(changes, options);
    if (!ackedCleanup && cleanup) {
      ackedCleanup = true;
      throw new Error("lost parent cleanup acknowledgement");
    }
    return result;
  });
  try {
    await privateStore.remove(page);
  } finally {
    restoreIntent();
    restoreCleanup();
  }
  assert.equal(ackedIntent, true);
  assert.equal(ackedCleanup, true);
  assert.equal(containers.private.pages.has(pageId), false);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, null);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  assert.equal(privateStore.activeFor(alice.id)?.id,
    privateStore.provisioningRegistry()[alice.id].workspacePageId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].outboxPageId, first.outbox.id);
});

test("pending removal interrupted during parent cleanup restores a fresh offer on startup", async () => {
  const bob = makeUser("InterruptInvB001", { name: "Interrupt Invite Bob" });
  const { containers } = await freshProvisioning([bob]);
  const page = await privateStore.createFor(bob);
  const pageId = page.id;
  const oldWorkspace = privateStore.read(page);
  oldWorkspace.layout.subBoards.default.name = "Old pending invitation content";
  await privateStore.save(page, oldWorkspace, 0);
  await privateStore.detach(page);
  await privateStore.assign(page, bob.id);
  let interrupted = false;
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (!interrupted && Object.keys(changes).some(key =>
      key.includes(`pendingAssignments.entries`) && key.includes(pageId))) {
      interrupted = true;
      throw new Error("pending removal cleanup interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.remove(page), /pending removal cleanup interrupted/);
  restore();
  assert.equal(interrupted, true);
  assert.equal(containers.private.pages.has(pageId), false);
  assert.equal(privateStore.pendingAssignments().entries[pageId], bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, pageId);
  assert.deepEqual(privateStore.provisioningRegistry()[bob.id].workspaceRelease,
    { pageId, userId: bob.id, action: "remove" });

  const startup = await privateStore.provisionEligible();
  assert.deepEqual(startup.failures, []);
  assert.equal(privateStore.pendingAssignments().entries[pageId], undefined);
  const active = privateStore.activeFor(bob.id);
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspacePageId, active.id);
  assert.equal(privateStore.state(active), "active");
  assert.equal(privateStore.provisioningRegistry()[bob.id].workspaceRelease, undefined);
  assert.equal(privateStore.read(active).layout.subBoards.default.name, "Board 1",
    "startup creates a fresh workspace instead of reviving the removed invitation content");
  assert.equal(privateStore.pages().filter(item => privateStore.ownerId(item) === bob.id).length, 1);
});

test("missing pages are never repaired or adopted by name without trusted evidence", async () => {
  const alice = makeUser("NoEvidenceA00001", { name: "No Evidence Alice" });
  const { containers, localGm } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const pageId = page.id;
  const oldName = page.name;
  const workspace = privateStore.read(page);
  workspace.layout.subBoards.default.name = "Must not be resurrected";
  await privateStore.save(page, workspace, 0);
  await page.delete();
  const sameName = await JournalEntryPage.create({
    name: oldName, type: "text", ownership: { default: 0, [localGm.id]: 3 }
  }, { parent: containers.private });
  const pagesBefore = [...containers.private.pages.keys()].sort();

  await assert.rejects(privateStore.remove(page), /no longer assigned/i);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, pageId);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  await assert.rejects(privateStore.createFor(alice), /registered private desk is missing/);
  const startup = await privateStore.provisionEligible();
  assert.ok(startup.failures.some(entry => entry.userId === alice.id
    && /registered private desk is missing/.test(entry.error.message)));
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, pageId);
  assert.equal(privateStore.activeFor(alice.id), null);
  assert.deepEqual([...containers.private.pages.keys()].sort(), pagesBefore);
  assert.equal(containers.private.pages.get(sameName.id).name, oldName);
  assert.equal(storedWorkspaceName(containers.private.pages.get(sameName.id)), null);
});

test("unapplied removal intent leaves a live page and its binding untouched", async () => {
  const alice = makeUser("DeniedIntentA01", { name: "Denied Intent Alice" });
  const { containers } = await freshProvisioning([alice]);
  const first = await privateStore.provisionFor(alice);
  const page = first.workspace;
  const restore = wrapMethod(containers.private, "update", original => async (changes, options) => {
    if (Object.keys(changes).some(key => key.includes(`entries.${alice.id}.workspaceRelease`))) {
      return null;
    }
    return original(changes, options);
  });
  try {
    await assert.rejects(privateStore.remove(page));
  } finally {
    restore();
  }
  assert.equal(containers.private.pages.has(page.id), true);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, page.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspaceRelease, undefined);
  assert.equal(privateStore.state(page), "active");
  assert.equal(privateStore.ownerId(page), alice.id);
});

function storedWorkspaceName(page) {
  const privateFlags = page?.flags?.[MODULE_ID]?.private;
  if (!privateFlags || typeof privateFlags.workspace !== "string") return null;
  try { return JSON.parse(privateFlags.workspace)?.layout?.subBoards?.default?.name ?? null; }
  catch { return null; }
}

test("owner-only accept retry requires exact grants and trusted parent evidence", async () => {
  const owner = makeUser("AcceptTrustOwner", { name: "Accept Owner" });
  const receiver = makeUser("AcceptTrustRecv1", { name: "Accept Receiver" });
  const foreign = makeUser("AcceptTrustOther", { name: "Foreign Player" });
  const { containers } = await freshProvisioning([owner, receiver, foreign]);
  const page = await privateStore.createFor(owner);
  await privateStore.detach(page);
  await privateStore.initializePendingAssignments();
  await privateStore.assign(page, receiver.id);
  const pageId = page.id;

  // Simulate an interrupted accept after its ownership grant and invitation consumption:
  // the trusted parent still binds this page to the receiver's provisioning slot.
  await page.update({ ownership: { default: 0, [receiver.id]: 3 } }, { recursive: false });
  await containers.private.update({
    [`flags.${MODULE_ID}.pendingAssignments.entries.-=${pageId}`]: null
  });
  assert.equal(privateStore.pendingFor(receiver.id)?.id, pageId);

  let writes = 0;
  const restorePage = wrapMethod(page, "update", original => async (...args) => {
    writes += 1;
    return original(...args);
  });
  const restoreParent = wrapMethod(containers.private, "update", original => async (...args) => {
    writes += 1;
    return original(...args);
  });
  try {
    for (const badOwnership of [
      { default: 0, [receiver.id]: 3, [foreign.id]: 2 },
      { default: 0, [receiver.id]: 3, [foreign.id]: 3 },
      { default: 2, [receiver.id]: 3 }
    ]) {
      await page.update({ ownership: badOwnership }, { recursive: false });
      const before = structuredClone(page.ownership);
      writes = 0;
      assert.throws(() => privateStore.pendingFor(receiver.id), /inconsistent/i);
      await assert.rejects(privateStore.accept(page, receiver.id), /not assigned/i);
      assert.deepEqual(page.ownership, before, "foreign or default grants are never normalized");
      assert.equal(writes, 0, "a refused retry writes nothing");
      assert.equal(privateStore.state(page), "pending");
    }

    await page.update({ ownership: { default: 0, [receiver.id]: 3 } }, { recursive: false });
    const binding = privateStore.provisioningRegistry()[receiver.id].workspacePageId;
    await containers.private.update({
      [`flags.${MODULE_ID}.privateProvisioning.entries.${receiver.id}.workspacePageId`]:
        "UnrelatedDesk01"
    });
    writes = 0;
    assert.throws(() => privateStore.pendingFor(receiver.id), /inconsistent/i);
    await assert.rejects(privateStore.accept(page, receiver.id), /not assigned/i);
    assert.deepEqual(page.ownership, { default: 0, [receiver.id]: 3 });
    assert.equal(writes, 0, "a mismatched trusted binding fails closed without mutating");
    await containers.private.update({
      [`flags.${MODULE_ID}.privateProvisioning.entries.${receiver.id}.workspacePageId`]: binding
    });

    await containers.private.update({
      [`flags.${MODULE_ID}.pendingAssignments.entries`]: []
    });
    writes = 0;
    assert.throws(() => privateStore.pendingFor(receiver.id), /inconsistent/i);
    await assert.rejects(privateStore.accept(page, receiver.id), /not assigned/i);
    assert.deepEqual(page.ownership, { default: 0, [receiver.id]: 3 });
    assert.equal(writes, 0, "malformed parent metadata fails closed without mutating");
    await containers.private.update({
      [`flags.${MODULE_ID}.pendingAssignments.entries`]: {}
    });
    assert.equal(privateStore.pendingFor(receiver.id)?.id, pageId);

    const registryEntry = structuredClone(privateStore.provisioningRegistry()[receiver.id]);
    await containers.private.update({
      [`flags.${MODULE_ID}.privateProvisioning.entries.${receiver.id}`]: []
    });
    writes = 0;
    assert.throws(() => privateStore.pendingFor(receiver.id), /inconsistent/i);
    await assert.rejects(privateStore.accept(page, receiver.id), /not assigned/i);
    assert.deepEqual(page.ownership, { default: 0, [receiver.id]: 3 });
    assert.equal(writes, 0, "malformed provisioning metadata fails closed without mutating");
    await containers.private.update({
      [`flags.${MODULE_ID}.privateProvisioning.entries.${receiver.id}`]: registryEntry
    });
    assert.equal(privateStore.pendingFor(receiver.id)?.id, pageId);
  } finally {
    restorePage();
    restoreParent();
  }

  await privateStore.accept(page, receiver.id);
  assert.equal(privateStore.activeFor(receiver.id)?.id, pageId);
  assert.deepEqual(page.ownership, { default: 0, [receiver.id]: 3 });
  assert.equal(privateStore.pendingAssignments().entries[pageId], undefined);
  assert.equal(privateStore.provisioningRegistry()[receiver.id].workspacePageId, pageId);
});

test("interrupted replacement acceptance keeps a trusted retry path without losing the old desk", async () => {
  const receiver = makeUser("AcceptReplaceR01", { name: "Replace Receiver" });
  const donor = makeUser("AcceptReplaceD01", { name: "Replace Donor" });
  const { containers } = await freshProvisioning([receiver, donor]);
  const oldDesk = await privateStore.createFor(receiver);
  const oldWorkspace = privateStore.read(oldDesk);
  oldWorkspace.layout.subBoards.default.name = "Keep old desk";
  await privateStore.save(oldDesk, oldWorkspace, 0);
  const offerDesk = await privateStore.createFor(donor);
  const offerWorkspace = privateStore.read(offerDesk);
  offerWorkspace.layout.subBoards.default.name = "Replacement desk";
  await privateStore.save(offerDesk, offerWorkspace, 0);
  await privateStore.detach(offerDesk);
  await privateStore.assign(offerDesk, receiver.id);

  let interrupted = false;
  const restore = wrapMethod(offerDesk, "update", original => async (changes, options) => {
    if (!interrupted && changes[`flags.${MODULE_ID}.private.state`] === "active") {
      interrupted = true;
      throw new Error("accept activation interrupted");
    }
    return original(changes, options);
  });
  await assert.rejects(privateStore.accept(offerDesk, receiver.id), /activation interrupted/);
  restore();
  assert.equal(interrupted, true);
  assert.equal(privateStore.state(offerDesk), "pending");
  assert.equal(privateStore.ownerId(offerDesk), null);
  assert.deepEqual(offerDesk.ownership, { default: 0, [receiver.id]: 3 });
  assert.equal(privateStore.pendingFor(receiver.id)?.id, offerDesk.id,
    "the interrupted replacement remains retryable from trusted parent state");
  assert.ok(containers.private.pages.get(oldDesk.id), "activation failure never deletes the old desk");
  assert.equal(storedWorkspaceName(oldDesk), "Keep old desk");

  await privateStore.accept(offerDesk, receiver.id);
  assert.equal(privateStore.activeFor(receiver.id)?.id, offerDesk.id);
  assert.equal(privateStore.pendingAssignments().entries[offerDesk.id], undefined);
  assert.equal(privateStore.provisioningRegistry()[receiver.id].workspacePageId, offerDesk.id);
  assert.equal(privateStore.state(oldDesk), "orphaned");
  assert.equal(storedWorkspaceName(oldDesk), "Keep old desk", "the previous desk survives in storage");
});
