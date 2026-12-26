import { test } from "node:test";
import assert from "node:assert/strict";
import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("DeskAdminGM00001", { isGM: true, name: "GM" });
const alice = makeUser("DeskAdminAlice01", { name: "Alice" });
const bob = makeUser("DeskAdminBob00001", { name: "Bob" });
const observer = makeUser("DeskAdminObs00001", { name: "Observer", role: 0 });
const assistant = makeUser("DeskAdminAssist01", { name: "Assistant", role: 3 });
const carol = makeUser("DeskAdminCarol01", { name: "Carol" });
const env = installFoundry({ user: gm, users: [gm, alice, bob, observer, assistant, carol] });
const containers = await makeContainers(env);
foundry.utils.cleanHTML = html => html;

const promptResult = { value: null };
const warningAnswers = [];
let warningSeen = 0;
const notifications = [];
game.i18n.localize = (key, data) => {
  const value = key;
  return data ? value.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? "")) : value;
};
ui.notifications.warn = message => notifications.push(message);
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { return this; }
    },
    DialogV2: {
      confirm: async () => true,
      prompt: async () => promptResult.value,
      wait: async options => {
        if (String(options?.content ?? "").includes("jn-pa-root")) {
          const host = document.createElement("div");
          host.innerHTML = options.content;
          document.body.append(host);
          const dialog = {
            element: host,
            addEventListener() {},
            removeEventListener() {}
          };
          options.render?.({}, dialog);
          return null;
        }
        if (String(options?.content ?? "").includes("StoredDeleteWarning")) {
          warningSeen += 1;
          return warningAnswers.shift() ?? null;
        }
        if (String(options?.content ?? "").includes("StoredDeleteWarningTitle")
            || String(options?.window?.title ?? "").includes("StoredDeleteWarningTitle")) {
          return warningAnswers.shift() ?? null;
        }
        return null;
      }
    }
  },
  apps: { FilePicker: class { render() {} } }
};

const { privateStore } = await import("../scripts/store/private-store.mjs");
const { openPrivateAdmin } = await import("../scripts/app/private-admin.mjs");
const { randomDeskName, constructDeskName } = await import("../scripts/private-desk-names.mjs");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, timeout = 1000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (check()) return true;
    await sleep(5);
  }
  return false;
}

test("random desk names are varied and the primitive constructor chooses word slots", () => {
  let seed = 0.137;
  const random = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };
  const names = new Set(Array.from({ length: 16 }, () => randomDeskName({ random, language: "en" })));
  assert.ok(names.size > 1, "names are not a single hardcoded title");
  for (const name of names) {
    assert.ok(name.length > 6 && name.length <= 100);
    assert.doesNotMatch(name, /— Private/);
  }
  const constructed = constructDeskName({ random: () => 0, language: "en" });
  assert.ok(constructed.split(" ").length >= 3);
  assert.match(constructDeskName({ random: () => 0, language: "ru" }), /[А-Яа-я]/);
});

test("provisioning creates desks for every person except observers and gives each a silly stored name", async () => {
  const result = await privateStore.provisionEligible();
  assert.deepEqual(result.failures, []);
  for (const user of [gm, alice, bob, assistant, carol]) {
    const desk = privateStore.findActive(user.id);
    assert.ok(desk, `${user.name} gets a private desk`);
    assert.doesNotMatch(desk.name, /— Private/);
    assert.ok(desk.name.trim().length > 0);
  }
  assert.equal(privateStore.findActive(observer.id), null, "observers get no private desk");
});

test("new empty desks stay in storage; sending one offers a replacement without taking the active desk", async () => {
  const aliceDesk = privateStore.findActive(alice.id);
  const oldBinding = privateStore.provisioningRegistry()[alice.id].workspacePageId;
  const first = await privateStore.createStored();
  const second = await privateStore.createStored();
  assert.equal(privateStore.isStored(first), true);
  assert.equal(privateStore.ownerId(first), null);
  assert.equal(privateStore.state(first), "orphaned");
  assert.equal(privateStore.read(first).layout.subBoards.default.name,
    game.i18n.localize("JN.Board.DefaultName"));
  assert.equal(privateStore.findActive(alice.id).id, aliceDesk.id,
    "creating stored desks does not disturb active desks");

  await privateStore.assign(first, alice.id);
  assert.equal(privateStore.findActive(alice.id).id, aliceDesk.id,
    "the old desk remains active while the replacement waits for confirmation");
  assert.equal(privateStore.findPending(alice.id).id, first.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, oldBinding);
  assert.equal(first.ownership[alice.id], undefined);

  const keep = privateStore.read(aliceDesk);
  const archived = makeNoteOnTestBoard(privateStore, {
    body: "# Keep these notes", cards: keep.layout.cards, notes: keep.notes
  });
  keep.notes[archived.note.id] = archived.note;
  keep.layout.cards[archived.note.id] = archived.card;
  await privateStore.save(aliceDesk, keep, privateStore.flags(aliceDesk).rev);

  await privateStore.assign(second, alice.id);
  assert.equal(privateStore.findPending(alice.id).id, second.id);
  assert.equal(privateStore.isStored(first), true,
    "a newer offer returns the previous pending desk to storage");
  await privateStore.accept(second, alice.id);
  assert.equal(privateStore.findActive(alice.id).id, second.id);
  assert.equal(privateStore.provisioningRegistry()[alice.id].workspacePageId, second.id);
  assert.equal(second.ownership[alice.id], 3);
  assert.equal(privateStore.isStored(aliceDesk), true,
    "the replaced active desk returns intact to stored desks");
  assert.equal(aliceDesk.ownership[alice.id], undefined);
  assert.equal(privateStore.read(aliceDesk).notes[archived.note.id].body,
    "# Keep these notes", "the replaced desk keeps every note when returned to storage");
  assert.equal(privateStore.findPending(alice.id), null);

  const third = await privateStore.createStored();
  await privateStore.assign(third, alice.id);
  await privateStore.decline(third, alice.id);
  assert.equal(privateStore.findActive(alice.id).id, second.id,
    "declining an offer preserves the active desk");
  assert.equal(privateStore.isStored(third), true);
});

test("replacing a pending offer for a player with no active desk keeps the registry bound", async () => {
  const original = privateStore.findActive(carol.id);
  await privateStore.detach(original);
  assert.equal(privateStore.findActive(carol.id), null);
  assert.equal(privateStore.pendingFor(carol.id), null);

  const first = await privateStore.createStored();
  const second = await privateStore.createStored();
  await privateStore.assign(first, carol.id);
  assert.equal(privateStore.pendingFor(carol.id)?.id, first.id);
  assert.equal(privateStore.provisioningRegistry()[carol.id].workspacePageId, first.id);

  await privateStore.assign(second, carol.id);
  assert.equal(privateStore.isStored(first), true,
    "the superseded pending desk returns to storage intact");
  assert.equal(privateStore.pendingFor(carol.id)?.id, second.id);
  assert.equal(privateStore.provisioningRegistry()[carol.id].workspacePageId, second.id);
  assert.equal(privateStore.findActive(carol.id), null);

  await privateStore.decline(second, carol.id);
  assert.equal(privateStore.findActive(carol.id), null);
  assert.equal(privateStore.isStored(second), true);
  assert.equal(privateStore.provisioningRegistry()[carol.id].workspacePageId ?? null, null);
});

test("GM cannot rename an assigned desk and stored desk menus offer only stored actions", async () => {
  game.user = gm;
  const assigned = privateStore.findActive(alice.id);
  await assert.rejects(privateStore.rename(assigned, "GM rename"), /RenameAssigned/);
  const stored = await privateStore.createStored();
  await privateStore.rename(stored, "The GM's Filing Error");

  await openPrivateAdmin();
  try {
    const root = document.querySelector(".jn-pa-root");
    assert.ok(root, "admin dialog rendered");
    assert.equal(root.querySelector(".jn-pa-columns"), null, "old curved-link column layout is gone");
    assert.equal(root.querySelectorAll(".jn-pa-party").length, 5,
      "player rows include GM and assistant, but not the observer");
    const party = root.querySelector(`.jn-pa-party[data-user-id="${alice.id}"]`);
    assert.ok(party, "Alice has a party row");
    assert.ok(party.querySelector(".jn-pa-journal.is-assigned"),
      "her active desk sits in the same row as her");
    assert.equal(party.querySelector(".jn-pa-journal.is-assigned .jn-pa-menu-button"), null,
      "assigned desks expose no rename/delete menu");
    assert.ok(root.querySelector(".jn-pa-links"), "arrow layer remains available");
    const storedCard = root.querySelector(`.jn-pa-journal.is-stored[data-id="${stored.id}"]`);
    assert.ok(storedCard && storedCard.draggable === true, "stored desks are draggable");
    assert.ok(storedCard.querySelector(".jn-pa-menu-button"), "stored desk has a menu");

    const beforeIds = new Set(privateStore.pages().map(page => page.id));
    const activeBefore = privateStore.findActive(alice.id).id;
    root.querySelector(".jn-private-admin-create").click();
    assert.equal(await waitFor(() => privateStore.pages().some(page =>
      !beforeIds.has(page.id) && privateStore.isStored(page))), true,
    "the New empty desk action creates another stored desk");
    const created = privateStore.pages().find(page => !beforeIds.has(page.id));
    assert.equal(privateStore.ownerId(created), null);
    assert.equal(privateStore.flags(created).pendingOwnerUserId, null);
    assert.equal(privateStore.findActive(alice.id).id, activeBefore,
      "creating a stored desk never assigns or replaces a player desk");
    assert.equal(await waitFor(() => Boolean(
      root.querySelector(`.jn-pa-journal.is-stored[data-id="${created.id}"]`))), true);
  } finally {
    document.body.replaceChildren();
  }
});

test("private admin stays single-instance, rises above the app and closes its desk menu from outside", async () => {
  game.user = gm;
  const stored = await privateStore.createStored();
  const wait = foundry.applications.api.DialogV2.wait;
  const hosts = [];
  const resolvers = [];
  const calls = [];
  let brought = 0;
  foundry.applications.api.DialogV2.wait = async options => {
    calls.push(options);
    const host = document.createElement("div");
    host.innerHTML = options.content;
    document.body.append(host);
    hosts.push(host);
    const dialog = {
      element: host,
      addEventListener() {},
      removeEventListener() {},
      bringToTop() { brought += 1; }
    };
    options.render?.({}, dialog);
    return new Promise(resolve => { resolvers.push(resolve); });
  };
  try {
    const first = openPrivateAdmin();
    const second = openPrivateAdmin();
    assert.strictEqual(second, first, "a repeated click shares the active dialog instead of spawning another");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].modal, true, "the admin window opens as a modal above the journal window");
    await sleep(0);
    assert.ok(brought >= 1, "the opened admin window is brought to the front");

    const root = hosts[0].querySelector(".jn-pa-root");
    const button = root.querySelector(`.jn-pa-journal.is-stored[data-id="${stored.id}"] .jn-pa-menu-button`);
    assert.ok(button, "stored desk exposes its menu button");
    button.click();
    const menu = root.querySelector(".jn-pa-menu");
    assert.equal(menu.hidden, false);
    assert.equal(root.querySelectorAll(".jn-pa-menu").length, 1, "reopening reuses one menu element");

    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    assert.equal(menu.hidden, true, "clicking outside the desk menu closes it");

    button.click();
    assert.equal(menu.hidden, false);
    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    }));
    assert.equal(menu.hidden, true, "Escape closes the desk menu before the dialog");

    resolvers.shift()(null);
    await first;

    const third = openPrivateAdmin();
    assert.equal(calls.length, 2, "after closing, the button can open a fresh admin dialog");
    resolvers.shift()(null);
    await third;
  } finally {
    foundry.applications.api.DialogV2.wait = wait;
    for (const host of hosts) host.remove();
  }
});

test("dropping a stored desk on a player offers it, and deleting a stored desk with notes asks twice", async () => {
  const stored = await privateStore.createStored();
  const data = privateStore.read(stored);
  const { note, card } = makeNoteOnTestBoard(privateStore, {
    body: "# Saved note", cards: data.layout.cards, notes: data.notes
  });
  data.notes[note.id] = note;
  data.layout.cards[note.id] = card;
  await privateStore.save(stored, data, 0);

  await openPrivateAdmin();
  try {
    const root = document.querySelector(".jn-pa-root");
    const card = root.querySelector(`.jn-pa-journal.is-stored[data-id="${stored.id}"]`);
    const party = root.querySelector(`.jn-pa-party[data-user-id="${bob.id}"]`);
    assert.ok(card && party);
    const dragstart = new Event("dragstart", { bubbles: true, cancelable: true });
    card.dispatchEvent(dragstart);
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    party.dispatchEvent(drop);
    assert.equal(await waitFor(() => privateStore.findPending(bob.id)?.id === stored.id), true,
      "drop creates a pending replacement offer");
    assert.equal(privateStore.findActive(bob.id)?.id !== stored.id, true,
      "Bob keeps his current desk until he accepts");
    assert.equal(await waitFor(() => Boolean(
      document.querySelector(`.jn-pa-party[data-user-id="${bob.id}"] .jn-pa-journal.is-pending[data-id="${stored.id}"]`))), true);

    // Cancel the offer, then delete the stored desk with notes through its warning confirmation.
    const pendingCard = document.querySelector(`.jn-pa-journal.is-pending[data-id="${stored.id}"]`);
    pendingCard.querySelector(".jn-pa-menu-button").click();
    document.querySelector('.jn-pa-menu [data-act="cancel-offer"]').click();
    assert.equal(await waitFor(() => privateStore.isStored(stored)), true);

    const storedAgain = document.querySelector(`.jn-pa-journal.is-stored[data-id="${stored.id}"]`);
    storedAgain.querySelector(".jn-pa-menu-button").click();
    const title = document.querySelector(".jn-pa-root .jn-pa-menu");
    assert.ok(title);
    // Cancel the warning first: the stored desk and its notes must remain. A second delete
    // and explicit confirmation then removes it.
    const seenBefore = warningSeen;
    warningAnswers.push("cancel", "delete");
    document.querySelector('.jn-pa-menu [data-act="delete"]').click();
    assert.equal(await waitFor(() => warningSeen === seenBefore + 1), true);
    assert.ok(privateStore.findById(stored.id), "cancel keeps the stored desk");
    const cardAgain = document.querySelector(`.jn-pa-journal.is-stored[data-id="${stored.id}"]`);
    cardAgain.querySelector(".jn-pa-menu-button").click();
    document.querySelector('.jn-pa-menu [data-act="delete"]').click();
    assert.equal(await waitFor(() => !privateStore.findById(stored.id)), true,
      "second confirmation deletes the stored desk with its notes");
  } finally {
    document.body.replaceChildren();
  }
});

test("private admin desk menu leaves Escape to IME composition before closing normally", async () => {
  game.user = gm;
  const stored = await privateStore.createStored();
  const wait = foundry.applications.api.DialogV2.wait;
  const host = document.createElement("div");
  document.body.append(host);
  let resolveDialog = null;
  foundry.applications.api.DialogV2.wait = async options => {
    host.innerHTML = options.content;
    const dialog = {
      element: host,
      addEventListener() {},
      removeEventListener() {},
      bringToTop() {}
    };
    options.render?.({}, dialog);
    return new Promise(resolve => { resolveDialog = resolve; });
  };
  const pending = openPrivateAdmin();
  try {
    const root = host.querySelector(".jn-pa-root");
    const button = root.querySelector(
      `.jn-pa-journal.is-stored[data-id="${stored.id}"] .jn-pa-menu-button`);
    assert.ok(button);
    button.click();
    const menu = root.querySelector(".jn-pa-menu");
    assert.equal(menu.hidden, false);

    const composing = new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    });
    Object.defineProperty(composing, "isComposing", { value: true });
    document.dispatchEvent(composing);
    assert.equal(menu.hidden, false, "an IME-composing Escape leaves the desk menu open");
    assert.equal(composing.defaultPrevented, false);

    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    }));
    assert.equal(menu.hidden, true, "a normal Escape closes the desk menu");
  } finally {
    resolveDialog?.(null);
    await pending;
    foundry.applications.api.DialogV2.wait = wait;
    host.remove();
    document.body.replaceChildren();
  }
});
