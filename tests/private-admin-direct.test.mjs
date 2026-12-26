import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";

const gm = makeUser("PAdminGM00000001", { isGM: true, name: "GM" });
const otherGm = makeUser("PAdminGM00000002", { isGM: true, name: "Other GM" });
otherGm.active = false;
const alice = makeUser("PAdminUser000001", { name: "Alice" });
const bob = makeUser("PAdminUser000002", { name: "Bob" });
const carol = makeUser("PAdminUser000003", { name: "Carol" });
const dave = makeUser("PAdminUser000004", { name: "Dave" });
const erin = makeUser("PAdminUser000005", { name: "Erin" });
const frank = makeUser("PAdminUser000006", { name: "Frank" });
const grace = makeUser("PAdminUser000007", { name: "Grace" });
const heidi = makeUser("PAdminUser000008", { name: "Heidi" });
const ivy = makeUser("PAdminUser000009", { name: "Ivy" });
const judy = makeUser("PAdminUser000010", { name: "Judy" });
const observer = makeUser("PAdminObs0000001", { name: "Observer", role: 0 });

const env = installFoundry({
  user: gm,
  users: [gm, otherGm, alice, bob, carol, dave, erin, frank, grace, heidi, ivy, judy, observer],
  worldId: "private-admin-direct-test"
});
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
const reconciled = await reconcileDirectPermissions();
assert.equal(reconciled.ok, true, JSON.stringify(reconciled));

const socket = await import("../scripts/socket.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const admin = await import("../scripts/socket/private-admin.mjs");
socket.registerSocket();

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, timeout = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await sleep(5);
  }
  return false;
}

function layout() {
  return containers.shared.pages.get(containers.ids.layoutPage);
}

function activateGm() {
  game.user = gm;
  gm.active = true;
  otherGm.active = false;
}

test("private admin allowlist is exactly the three desk lifecycle commands", () => {
  assert.deepEqual(
    [...admin.PRIVATE_ADMIN_TYPES].sort(),
    ["privateAccept", "privateCreate", "privateDecline"]
  );
  for (const type of ["privateCreate", "privateAccept", "privateDecline"]) {
    assert.equal(admin.isPrivateAdminCommand({ type }), true, type);
  }
  for (const value of [
    null, undefined, "privateCreate", [], {}, { type: null },
    { type: "privateSave" }, { type: "privateRemove" }, { type: "moveCard" },
    { type: "createNote" }, { type: "publishPrivateNotes" }, { type: "sendPrivateTransfer" }
  ]) {
    assert.equal(admin.isPrivateAdminCommand(value), false, JSON.stringify(value));
  }
});

test("GM-local private desk create, accept and decline stay local and touch no shared journal", async () => {
  activateGm();
  const beforeSockets = env.socketLog.length;
  const sharedPagesBefore = [...containers.shared.pages.keys()].sort();
  const layoutBefore = structuredClone(layout().system);
  assert.equal(privateStore.findActive(gm.id), null);

  await socket.requestWrite({ type: "privateCreate" });
  const original = privateStore.findActive(gm.id);
  assert.ok(original, "GM create made a private desk");
  assert.equal(env.socketLog.length, beforeSockets, "GM-local create emits no relay message");
  assert.deepEqual([...containers.shared.pages.keys()].sort(), sharedPagesBefore);
  assert.deepEqual(layout().system, layoutBefore);

  const replacement = await privateStore.createStored();
  await privateStore.assign(replacement, gm.id);
  assert.equal(privateStore.pendingFor(gm.id)?.id, replacement.id);
  await socket.requestWrite({ type: "privateAccept" });
  assert.equal(privateStore.findActive(gm.id)?.id, replacement.id);
  assert.equal(privateStore.findPending(gm.id), null);
  assert.equal(privateStore.isStored(original), true, "replaced GM desk returns to storage");

  const declined = await privateStore.createStored();
  await privateStore.assign(declined, gm.id);
  await socket.requestWrite({ type: "privateDecline" });
  assert.equal(privateStore.findPending(gm.id), null);
  assert.equal(privateStore.isStored(declined), true);
  assert.equal(privateStore.findActive(gm.id)?.id, replacement.id);
  assert.equal(env.socketLog.length, beforeSockets, "all GM-local admin steps stay local");
});

test("player admin requests address the active GM and act for the verified sender only", async () => {
  activateGm();
  game.user = alice;
  const before = env.socketLog.length;
  await socket.requestWrite({
    type: "privateCreate",
    userId: bob.id, ownerUserId: bob.id, senderId: bob.id
  });
  const emitted = env.socketLog.slice(before);
  assert.equal(emitted.length, 1, "one admin request leaves the player");
  assert.equal(emitted[0].message.type, "privateCreate");
  assert.deepEqual(emitted[0].options.recipients, [gm.id]);
  assert.equal(privateStore.findActive(alice.id), null, "emitting does not write locally");
  assert.equal(privateStore.findActive(bob.id), null);

  game.user = gm;
  env.deliver(emitted[0].message, alice.id);
  assert.equal(await waitFor(() => privateStore.findActive(alice.id)), true);
  assert.equal(privateStore.flags(privateStore.findActive(alice.id)).ownerUserId, alice.id);
  assert.equal(privateStore.findActive(bob.id), null, "payload identity cannot choose another owner");
});

test("accept and decline require the verified pending recipient", async () => {
  activateGm();
  const offer = await privateStore.createStored();
  await privateStore.assign(offer, carol.id);
  assert.equal(privateStore.pendingFor(carol.id)?.id, offer.id);

  const before = env.socketLog.length;
  env.deliver({
    type: "privateAccept",
    pendingOwnerUserId: bob.id, forUserId: bob.id, userId: bob.id
  }, bob.id);
  await sleep(25);
  assert.equal(privateStore.pendingFor(carol.id)?.id, offer.id,
    "another player cannot accept the invitation");
  assert.equal(privateStore.ownerId(offer), null);
  assert.equal(env.socketLog.length, before, "a valid admin command has no shared ack emit");

  env.deliver({ type: "privateAccept" }, carol.id);
  assert.equal(await waitFor(() => privateStore.findActive(carol.id)?.id === offer.id), true);
  assert.equal(privateStore.findPending(carol.id), null);

  const declined = await privateStore.createStored();
  await privateStore.assign(declined, dave.id);
  env.deliver({ type: "privateDecline" }, carol.id);
  await sleep(25);
  assert.equal(privateStore.pendingFor(dave.id)?.id, declined.id,
    "a player without a pending offer cannot affect another invitation");
  env.deliver({ type: "privateDecline" }, dave.id);
  assert.equal(await waitFor(() => privateStore.state(declined) === "orphaned"), true);
  assert.equal(privateStore.findPending(dave.id), null);
  assert.equal(privateStore.ownerId(declined), null);
});

test("no active GM refuses admin locally and later GM availability recovers", async () => {
  activateGm();
  game.user = erin;
  gm.active = false;
  const beforeSockets = env.socketLog.length;
  const beforeNotices = env.notifications.length;
  assert.equal(await socket.requestWrite({ type: "privateCreate" }), false);
  assert.equal(env.socketLog.length, beforeSockets, "offline refusal emits no socket message");
  assert.equal(privateStore.findActive(erin.id), null);
  assert.ok(env.notifications.slice(beforeNotices).some(([level]) => level === "warn"),
    "offline player receives the existing warning");

  const reply = await socket.requestEditReply({ type: "privateCreate" });
  assert.equal(reply.type, "timeout", "no active GM keeps the existing edit-reply timeout");
  assert.equal(privateStore.findActive(erin.id), null);
  assert.equal(env.socketLog.length, beforeSockets);

  gm.active = true;
  await socket.requestWrite({ type: "privateCreate" });
  const emitted = env.socketLog.slice(beforeSockets);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].message.type, "privateCreate");
  assert.deepEqual(emitted[0].options.recipients, [gm.id]);

  game.user = gm;
  env.deliver(emitted[0].message, erin.id);
  assert.equal(await waitFor(() => privateStore.findActive(erin.id)), true,
    "the request succeeds once an active GM is available again");
});

test("denied, unknown and malformed admin traffic never mutates state or shared data", async () => {
  activateGm();
  const sharedBefore = [...containers.shared.pages.keys()].sort();
  const layoutBefore = structuredClone(layout().system);
  const beforeSockets = env.socketLog.length;

  game.user = alice;
  env.deliver({ type: "privateCreate" }, frank.id);
  await sleep(25);
  assert.equal(privateStore.findActive(frank.id), null, "a non-GM client never processes admin commands");

  game.user = otherGm;
  env.deliver({ type: "privateCreate" }, grace.id);
  await sleep(25);
  assert.equal(privateStore.findActive(grace.id), null, "a non-active GM never processes admin commands");

  game.user = gm;
  env.deliver({ type: "privateCreate" }, "PAdminMissing0001");
  env.deliver({ type: "privateCreate" }, "");
  env.deliver({ type: "privateCreate" }, null);
  env.deliver({ type: "privateCreate" }, observer.id);
  env.deliver({ type: "privateAccept" }, alice.id);
  env.deliver({ type: "privateDecline" }, alice.id);
  await sleep(25);
  assert.equal(privateStore.findActive(observer.id), null, "observer role keeps no private desk");
  assert.equal(privateStore.findActive(frank.id), null);
  assert.equal(privateStore.findActive(grace.id), null);

  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    env.deliver(null, alice.id);
    env.deliver("privateCreate", alice.id);
    env.deliver({ type: 42 }, alice.id);
    env.deliver({ type: "moveCard", noteId: "MissingNote000001", x: 10, y: 10 }, alice.id);
    env.deliver({ type: "privateSave", pageId: "MissingPage000001", expectedRev: 0, workspace: "{}" }, alice.id);
  } finally {
    console.warn = originalWarn;
  }
  await sleep(25);
  assert.ok(warnings.some(args => String(args[0]).includes("ignored relayed write")),
    "disallowed direct-mode relay messages are ignored");
  assert.equal(admin.receivePrivateAdmin({ type: "privateSave" }, gm.id), false);
  assert.equal(admin.receivePrivateAdmin({ type: "moveCard" }, gm.id), false);
  assert.equal(admin.receivePrivateAdmin({ type: "privateCreate" }, ""), false);
  assert.equal(await admin.enqueuePrivateAdmin({ type: "privateCreate" }, "PAdminMissing0001"), false);
  assert.equal(env.socketLog.length, beforeSockets, "denied traffic emits no relay");
  assert.deepEqual([...containers.shared.pages.keys()].sort(), sharedBefore);
  assert.deepEqual(layout().system, layoutBefore);
});

test("private admin queue runs independently of an in-flight direct shared write", async () => {
  activateGm();
  const created = await socket.requestEditReply({
    type: "createNote", body: "# Admin isolation", layout: "plain", skin: SKIN, x: 100, y: 100
  });
  assert.equal(created.type, "noteCreated");
  const page = layout();
  const originalUpdate = page.update.bind(page);
  let releaseBroad;
  const broadGate = new Promise(resolve => { releaseBroad = resolve; });
  let startedBroad;
  const broadStarted = new Promise(resolve => { startedBroad = resolve; });
  let blocked = false;
  page.update = async changes => {
    if (!blocked && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
      blocked = true;
      startedBroad();
      await broadGate;
    }
    return originalUpdate(changes);
  };
  let broadTask = null;
  try {
    broadTask = socket.requestWrite({
      type: "moveCard", noteId: created.noteId, x: 200, y: 200
    });
    await broadStarted;
    env.deliver({ type: "privateCreate" }, heidi.id);
    assert.equal(await waitFor(() => Boolean(privateStore.findActive(heidi.id)), 250), true,
      "private admin completes while a shared write is blocked");
  } finally {
    releaseBroad();
    page.update = originalUpdate;
    await broadTask?.catch(() => {});
  }
});

test("admin commands are serialized in arrival order", async () => {
  activateGm();
  const offer = await privateStore.createStored();
  await privateStore.assign(offer, frank.id);
  const order = [];
  const originalAccept = privateStore.accept;
  const originalCreate = privateStore.createFor;
  let releaseAccept;
  const acceptGate = new Promise(resolve => { releaseAccept = resolve; });
  let startedAccept;
  const acceptStarted = new Promise(resolve => { startedAccept = resolve; });
  privateStore.accept = async function (...args) {
    order.push("accept:start");
    startedAccept();
    await acceptGate;
    try {
      return await originalAccept.apply(this, args);
    } finally {
      order.push("accept:end");
    }
  };
  privateStore.createFor = async function (...args) {
    order.push("create:start");
    try {
      return await originalCreate.apply(this, args);
    } finally {
      order.push("create:end");
    }
  };
  try {
    env.deliver({ type: "privateAccept" }, frank.id);
    await acceptStarted;
    env.deliver({ type: "privateCreate" }, grace.id);
    await sleep(25);
    assert.deepEqual(order, ["accept:start"], "the later command waits for the earlier one");
    releaseAccept();
    assert.equal(await waitFor(() => order.includes("create:end")), true);
    assert.deepEqual(order, ["accept:start", "accept:end", "create:start", "create:end"]);
    assert.equal(privateStore.findActive(frank.id)?.id, offer.id);
    assert.ok(privateStore.findActive(grace.id));
  } finally {
    privateStore.accept = originalAccept;
    privateStore.createFor = originalCreate;
    releaseAccept();
  }
});

test("duplicate admin requests do not duplicate desks or consume an offer twice", async () => {
  activateGm();
  env.deliver({ type: "privateCreate" }, judy.id);
  env.deliver({ type: "privateCreate" }, judy.id);
  assert.equal(await waitFor(() => Boolean(privateStore.findActive(judy.id))), true);
  const first = privateStore.findActive(judy.id);
  await sleep(20);
  assert.equal(privateStore.pages().filter(page => privateStore.ownerId(page) === judy.id).length, 1);
  assert.equal(privateStore.findActive(judy.id).id, first.id);

  env.deliver({ type: "privateCreate" }, judy.id);
  env.deliver({ type: "privateCreate" }, judy.id);
  await sleep(25);
  assert.equal(privateStore.findActive(judy.id).id, first.id);
  assert.equal(privateStore.pages().filter(page => privateStore.ownerId(page) === judy.id).length, 1);

  const offer = await privateStore.createStored();
  await privateStore.assign(offer, judy.id);
  env.deliver({ type: "privateAccept" }, judy.id);
  env.deliver({ type: "privateAccept" }, judy.id);
  assert.equal(await waitFor(() => privateStore.findActive(judy.id)?.id === offer.id), true);
  await sleep(20);
  assert.equal(privateStore.findPending(judy.id), null);
  assert.equal(privateStore.pages().filter(page => privateStore.ownerId(page) === judy.id).length, 1);
  assert.equal(privateStore.isStored(first), true, "the replaced desk moved once to storage");
});

test("admin failures keep targeted notifications and GM-local warnings", async () => {
  activateGm();
  const originalCreate = privateStore.createFor;
  privateStore.createFor = async function (user, ...rest) {
    if (user?.id === heidi.id) throw new Error("simulated private admin failure");
    return originalCreate.call(this, user, ...rest);
  };
  try {
    const before = env.socketLog.length;
    env.deliver({ type: "privateCreate" }, heidi.id);
    assert.equal(await waitFor(() => env.socketLog.slice(before)
      .some(entry => entry.message.type === "writeRejected")), true);
    const rejection = env.socketLog.slice(before)
      .find(entry => entry.message.type === "writeRejected");
    assert.equal(rejection.message.forUserId, heidi.id);
    assert.match(rejection.message.reason, /simulated private admin failure/);
    assert.deepEqual(rejection.options.recipients, [heidi.id]);
  } finally {
    privateStore.createFor = originalCreate;
  }

  privateStore.createFor = async function (user, ...rest) {
    if (user?.id === gm.id) throw new Error("local admin failure");
    return originalCreate.call(this, user, ...rest);
  };
  try {
    activateGm();
    const beforeNotices = env.notifications.length;
    const beforeSockets = env.socketLog.length;
    await socket.requestWrite({ type: "privateCreate" });
    assert.ok(env.notifications.slice(beforeNotices)
      .some(([level, text]) => level === "warn" && String(text).includes("local admin failure")));
    assert.equal(env.socketLog.length, beforeSockets, "GM-local rejection stays local");
  } finally {
    privateStore.createFor = originalCreate;
  }
});

test("normal direct writes and private saves never hit the shared relay", async () => {
  activateGm();
  game.user = ivy;
  const before = env.socketLog.length;
  const created = await socket.requestEditReply({
    type: "createNote", body: "# Local only", layout: "plain", skin: SKIN, x: 50, y: 60
  });
  assert.equal(created.type, "noteCreated");
  await socket.requestWrite({ type: "moveCard", noteId: created.noteId, x: 70, y: 80 });
  assert.equal(layout().system.cards[created.noteId].x, 70);

  const page = await privateStore.createFor(ivy);
  const workspace = privateStore.read(page);
  workspace.layout.subBoards.default.name = "Offline local";
  const saved = await privateStore.save(page, workspace, privateStore.flags(page).rev, {
    origin: "client"
  });
  assert.equal(saved.rev, 1);
  assert.equal(env.socketLog.length, before, "no shared relay emit for normal or private saves");

  const revBefore = privateStore.flags(page).rev;
  const layoutBefore = structuredClone(layout().system);
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    game.user = gm;
    env.deliver({
      type: "privateSave", pageId: page.id, expectedRev: revBefore,
      workspace: JSON.stringify(workspace)
    }, ivy.id);
    await sleep(20);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(privateStore.flags(page).rev, revBefore, "relayed privateSave is ignored in direct mode");
  assert.deepEqual(layout().system, layoutBefore);
  assert.ok(warnings.some(args => String(args[0]).includes("privateSave")));
});
