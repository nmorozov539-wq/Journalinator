/**
 * Synthetic GM-less direct transfer UI coverage.
 *
 * Visual QA: these tests mount the real shell into jsdom. The rendered send popover is
 * `.journalinator-transfer-send` and the inbox popover is `.journalinator-transfer-inbox-panel`.
 * A temporary coordinator-side wrapper can set `globalThis.__jnTransferUiCapture` before loading
 * this test to receive `{ name, markup }` for each rendered popover (no files are written here).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true, url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const {
  MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT, WRITE_MODE_RELAY
} = await import("../scripts/store/write-mode.mjs");
const {
  reconcileDirectPermissions, DIRECT_BACKUP_SETTING
} = await import("../scripts/store/direct-permissions.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { readDirectOutbox } = await import("../scripts/store/private-store/direct-transfers.mjs");

const baseGm = makeUser("TransferUiBaseGm01", { isGM: true, name: "Base GM" });
installFoundry({ user: baseGm, users: [baseGm] });
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { this.closed = true; return this; }
    },
    DialogV2: {
      confirm: async () => true,
      prompt: async () => null,
      wait: async () => null
    }
  }
};
foundry.utils.cleanHTML = html => html;

const socket = await import("../scripts/socket.mjs");
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");

let worldSequence = 0;

async function setupWorld({ gmActive = false } = {}) {
  worldSequence += 1;
  const tag = String(worldSequence).padStart(2, "0");
  const gm = makeUser(`Ui${tag}GM000000000001`, { isGM: true, name: "GM" });
  const alice = makeUser(`Ui${tag}Alice00000001`, { name: "Alice" });
  const bob = makeUser(`Ui${tag}Bob000000001`, { name: "Bob" });
  const carol = makeUser(`Ui${tag}Carol000001`, { name: "Carol" });
  const offline = makeUser(`Ui${tag}Offline0001`, { name: "Zed Offline" });
  offline.active = false;
  const evil = makeUser(`Ui${tag}Evil0000001`, {
    name: "Eve <img src=x onerror=window.__xss=1>"
  });
  const disabled = makeUser(`Ui${tag}Disabled001`, { role: 0, name: "Disabled User" });
  const unprovisioned = makeUser(`Ui${tag}Unprovi0001`, { name: "Unprovisioned User" });
  const users = [gm, alice, bob, carol, offline, evil, disabled, unprovisioned];
  const env = installFoundry({ user: gm, users });
  foundry.applications = {
    api: {
      ApplicationV2: class {
        constructor() { this.element = null; }
        render() { return this; }
        close() { this.closed = true; return this; }
      },
      DialogV2: {
        confirm: async () => true,
        prompt: async () => null,
        wait: async () => null
      }
    }
  };
  foundry.utils.cleanHTML = html => html;
  const containers = await makeContainers(env);
  containers.private.ownership = { default: 0 };
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  const reconciled = await reconcileDirectPermissions();
  assert.equal(reconciled.ok, true);
  for (const user of [alice, bob, carol, offline, evil]) {
    const provisioned = await privateStore.provisionFor(user);
    assert.ok(provisioned?.workspace && provisioned?.outbox);
  }
  sessionStorage.clear();
  gm.active = gmActive;
  return {
    gm, alice, bob, carol, offline, evil, disabled, unprovisioned, env, containers
  };
}

function outboxPage(world, user) {
  const binding = privateStore.provisioningRegistry()[user.id];
  return binding?.outboxPageId
    ? world.containers.private.pages.get(binding.outboxPageId) ?? null : null;
}

async function seedPrivateNote(world, user, body, { x = 320, y = 240 } = {}) {
  game.user = user;
  const page = privateStore.activeFor(user.id);
  const status = privateStore.inspectWorkspace(page);
  const made = privateStore.makeNote({
    body, x, y,
    cards: status.workspace.layout.cards,
    subBoards: status.workspace.layout.subBoards
  });
  status.workspace.notes[made.note.id] = made.note;
  status.workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(page, status.workspace, status.rev, { local: true });
  return made.note.id;
}

async function mountApp(user, { view = "private" } = {}) {
  game.user = user;
  const app = new JournalApp();
  const host = document.createElement("div");
  host.style.width = "1100px";
  host.style.height = "760px";
  document.body.append(host);
  app.element = host;
  app._onFirstRender();
  const redraw = async () => {
    app._replaceHTML(await app._renderHTML(await app._prepareContext()), host);
    app._onRender();
  };
  app.render = redraw;
  if (view === "private") app._setView("private");
  await redraw();
  return { app, host, redraw };
}

function assertSendButtonState(button, disabled) {
  assert.ok(button);
  assert.equal(button.disabled, disabled);
  assert.equal(button.getAttribute("aria-disabled"), String(disabled));
  assert.equal(button.classList.contains("disabled"), disabled);
}

async function closeApp(app, host) {
  try { await app?._onClose?.(); } catch { /* best effort cleanup */ }
  host?.remove?.();
}

function openPrivateSend(app, host, noteId) {
  app._privateWorkspace().selectedNoteId = noteId;
  app._transfers.syncSelectionControls();
  app._transfers.openSendPanel(host, null, noteId, "private");
  return host.querySelector(".journalinator-transfer-send");
}

/** Temporary coordinator-side QA wrapper may assign this hook to capture markup. */
function capturePopover(name, panel) {
  globalThis.__jnTransferUiCapture?.({ name, markup: panel?.outerHTML ?? "" });
}

async function waitFor(check, timeout = 2500) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

test("private chip copy and transfer heading readability keep both locales and CSS explicit", () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const en = JSON.parse(read("../lang/en.json"));
  const ru = JSON.parse(read("../lang/ru.json"));
  assert.equal(en["JN.Private.Chip"], "Private desk");
  assert.equal(ru["JN.Private.Chip"], "Личный стол");
  assert.equal(en["JN.Transfer.PeerVisibility"],
    "Only the recipient sees this offer in Journalinator. Other players can inspect the copy through Foundry.");
  assert.equal(ru["JN.Transfer.PeerVisibility"],
    "В Journalinator предложение видит только получатель. Другие игроки могут просмотреть копию через Foundry.");
  const css = read("../styles/journal/shell.css");
  const heading = css.match(/\.jn-transfer-head h4\s*\{([^}]*)\}/);
  assert.ok(heading, ".jn-transfer-head h4 rule exists");
  assert.match(heading[1], /color:\s*var\(--jn-text\)/);
  assert.match(heading[1], /font-family:\s*inherit/);
  assert.match(heading[1], /text-shadow:\s*none/);
  assert.match(heading[1], /font-size:\s*13px/);
  assert.match(heading[1], /font-weight:\s*600/);
  const popover = css.match(/\.jn-transfer-popover\s*\{([^}]*)\}/);
  assert.ok(popover, ".jn-transfer-popover rule exists");
  assert.match(popover[1], /z-index:\s*46/);
});

test("GM-less private note selection enables the real Send toolbar and submits through it", async () => {
  const world = await setupWorld();
  const noteId = await seedPrivateNote(world, world.alice,
    "# Real private toolbar\n\nREAL PRIVATE BODY");
  const { app, host } = await mountApp(world.alice);
  try {
    const workspace = app._privateWorkspace();
    workspace.focusNote(noteId);
    const send = host.querySelector('.jn-note-controls [data-action="send"]');
    assert.ok(send);
    assert.ok(send.closest(".jn-right-inspector"));
    assertSendButtonState(send, false);
    app._syncSelectionControls();
    assertSendButtonState(send, false);
    workspace.canvas._syncSelectionBar();
    app._syncSelectionControls();
    assertSendButtonState(send, false);

    send.click();
    const panel = host.querySelector(".journalinator-transfer-send");
    assert.equal(panel.hidden, false);
    assert.equal(panel.classList.contains("jn-inspector-send-panel"), true);
    assert.equal(workspace.canvas.rightInspector.activeOwner, "send");
    const select = panel.querySelector(".jn-transfer-recipient");
    select.value = world.bob.id;
    panel.querySelector(".jn-transfer-confirm").click();
    assert.equal(await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "info" && /Sent 1 note\(s\) to Bob\./.test(message))), true);
    const offers = readDirectOutbox(outboxPage(world, world.alice)).offers;
    assert.equal(Object.keys(offers).length, 1);
    assert.equal(Object.values(offers)[0].recipientId, world.bob.id);
  } finally {
    await closeApp(app, host);
  }
});

test("GM-less Send toolbar state agreement survives refresh for blocked and read-only selections", async () => {
  const world = await setupWorld();
  const noteId = await seedPrivateNote(world, world.alice,
    "# Blocked toolbar\n\nBLOCKED BODY");
  const { app, host } = await mountApp(world.alice);
  try {
    const workspace = app._privateWorkspace();
    workspace.focusNote(noteId);
    const send = host.querySelector('.jn-note-controls [data-action="send"]');
    assertSendButtonState(send, false);

    workspace.canvas.readOnly = true;
    workspace.canvas._syncSelectionBar();
    app._syncSelectionControls();
    assertSendButtonState(send, true);
    app._syncSelectionControls();
    assertSendButtonState(send, true);
    workspace.canvas.readOnly = false;
    workspace.canvas._syncSelectionBar();
    app._syncSelectionControls();
    assertSendButtonState(send, false);

    const layoutPage = world.containers.shared.pages.get(world.containers.ids.layoutPage);
    const aliceOutbox = outboxPage(world, world.alice);
    const originalSchema = layoutPage.system.schemaVersion;
    const originalReady = aliceOutbox.flags[MODULE_ID].privateOutbox.ready;
    layoutPage.system.schemaVersion = 1;
    aliceOutbox.flags[MODULE_ID].privateOutbox.ready = false;
    app._syncSelectionControls();
    assertSendButtonState(send, true);
    app._syncSelectionControls();
    assertSendButtonState(send, true);
    layoutPage.system.schemaVersion = originalSchema;
    aliceOutbox.flags[MODULE_ID].privateOutbox.ready = originalReady;
    app._syncSelectionControls();
    assertSendButtonState(send, false);
  } finally {
    await closeApp(app, host);
  }
});

test("disabled Send state class does not spread to unrelated selection controls", async () => {
  const world = await setupWorld();
  const first = await seedPrivateNote(world, world.alice, "# First\n\nONE", { x: 220, y: 220 });
  const second = await seedPrivateNote(world, world.alice, "# Second\n\nTWO", { x: 520, y: 220 });
  const { app, host } = await mountApp(world.alice);
  try {
    const workspace = app._privateWorkspace();
    workspace.canvas.selection.setSelection([first, second], first);
    app._syncSelectionControls();
    const controls = host.querySelector(".jn-note-controls");
    const send = controls.querySelector('[data-action="send"]');
    const stamp = controls.querySelector('[data-action="stamp"]');
    assertSendButtonState(send, false);
    assert.equal(stamp.disabled, true);
    assert.equal(stamp.getAttribute("aria-disabled"), "true");
    assert.equal(stamp.classList.contains("disabled"), false);
  } finally {
    await closeApp(app, host);
  }
});

test("shared Send toolbar click submits peer and self copies without GM", async () => {
  const world = await setupWorld();
  game.user = world.alice;
  const reply = await socket.requestEditReply({
    type: "createNote", body: "# Shared toolbar submit\n\nSHARED TOOLBAR BODY",
    layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 320, y: 240
  });
  assert.equal(reply.type, "noteCreated");
  const { app, host } = await mountApp(world.alice, { view: "shared" });
  try {
    const canvas = app._sharedCanvas();
    canvas.focusNote(reply.noteId);
    const send = host.querySelector('.jn-note-controls [data-action="send"]');
    assertSendButtonState(send, false);
    send.click();
    let panel = host.querySelector(".journalinator-transfer-send");
    assert.equal(panel.hidden, false);
    assert.equal(panel.classList.contains("jn-inspector-send-panel"), true);
    assert.equal(canvas.rightInspector.activeOwner, "send");
    let select = panel.querySelector(".jn-transfer-recipient");
    assert.equal(select.options[0].value, "__self__");
    select.value = world.bob.id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    assert.equal([...panel.querySelectorAll(".jn-transfer-hint")][1].textContent,
      game.i18n.localize("JN.Transfer.PeerVisibility"));
    panel.querySelector(".jn-transfer-confirm").click();
    assert.equal(await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "info" && /Sent 1 note\(s\) to Bob\./.test(message))), true);
    const offers = readDirectOutbox(outboxPage(world, world.alice)).offers;
    assert.equal(Object.keys(offers).length, 1);
    const offer = Object.values(offers)[0];
    assert.equal(offer.recipientId, world.bob.id);
    assert.equal(offer.sourceKind, "shared");
    assert.equal(offer.transfer.notes[0].note.id, reply.noteId);
    assert.equal(world.env.socketLog.length, 0);

    const beforePrivate = Object.keys(
      privateStore.read(privateStore.activeFor(world.alice.id)).notes).length;
    send.click();
    panel = host.querySelector(".journalinator-transfer-send");
    assert.equal(panel.hidden, false);
    select = panel.querySelector(".jn-transfer-recipient");
    assert.equal(select.value, "__self__");
    assert.equal([...panel.querySelectorAll(".jn-transfer-hint")][1].textContent,
      game.i18n.localize("JN.Transfer.SharedCopyOnly"));
    panel.querySelector(".jn-transfer-confirm").click();
    assert.equal(await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "info" && /Copied 1 note\(s\) into your private desk\./.test(message))), true);
    assert.equal(await waitFor(() => Object.keys(
      privateStore.read(privateStore.activeFor(world.alice.id)).notes).length === beforePrivate + 1),
    true);
    assert.equal(Object.values(privateStore.read(privateStore.activeFor(world.alice.id)).notes)
      .some(note => note.body.includes("SHARED TOOLBAR BODY")), true);
  } finally {
    await closeApp(app, host);
  }
});

test("shared Send selection state stays consistent for direct GM-less and relay chat cases", async () => {
  const world = await setupWorld();
  game.user = world.alice;
  const reply = await socket.requestEditReply({
    type: "createNote", body: "# Shared toolbar state", layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 320, y: 240
  });
  assert.equal(reply.type, "noteCreated");
  const { app, host } = await mountApp(world.alice, { view: "shared" });
  try {
    const canvas = app._sharedCanvas();
    canvas.focusNote(reply.noteId);
    const send = host.querySelector('.jn-note-controls [data-action="send"]');
    assertSendButtonState(send, false);
    app._syncSelectionControls();
    assertSendButtonState(send, false);

    await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);
    world.gm.active = false;
    canvas._syncSelectionBar();
    app._syncSelectionControls();
    assertSendButtonState(send, false);
    world.gm.active = true;
    canvas._syncSelectionBar();
    app._syncSelectionControls();
    assertSendButtonState(send, false);
  } finally {
    await closeApp(app, host);
  }
});

test("peer visibility hint follows direct peer selection and never appears for self, main or relay", async () => {
  const world = await setupWorld();
  const noteId = await seedPrivateNote(world, world.alice,
    "# Peer visibility hint\n\nPrivate body");
  game.user = world.alice;
  const sharedReply = await socket.requestEditReply({
    type: "createNote", body: "# Shared peer hint", layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 320, y: 240
  });
  assert.equal(sharedReply.type, "noteCreated");
  const { app, host } = await mountApp(world.alice);
  try {
    assert.match(host.querySelector(".jn-private-chip")?.textContent ?? "",
      /Private desk/);
    let panel = openPrivateSend(app, host, noteId);
    const hints = () => [...panel.querySelectorAll(".jn-transfer-hint")];
    assert.equal(hints().length, 2);
    assert.equal(hints()[1].textContent, game.i18n.localize("JN.Transfer.CopyOnly"));
    let select = panel.querySelector(".jn-transfer-recipient");
    select.value = world.bob.id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    assert.equal(hints()[1].textContent, game.i18n.localize("JN.Transfer.PeerVisibility"));
    select.value = "__main__";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    assert.equal(hints()[1].textContent, game.i18n.localize("JN.Transfer.CopyOnly"));
    app._transfers.closePanels(host);

    app._transfers.openSendPanel(host, null, sharedReply.noteId, "shared");
    panel = host.querySelector(".journalinator-transfer-send");
    const sharedHints = () => [...panel.querySelectorAll(".jn-transfer-hint")];
    assert.equal(sharedHints()[1].textContent,
      game.i18n.localize("JN.Transfer.SharedCopyOnly"));
    select = panel.querySelector(".jn-transfer-recipient");
    assert.equal(select.value, "__self__");
    select.value = world.bob.id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    assert.equal(sharedHints()[1].textContent,
      game.i18n.localize("JN.Transfer.PeerVisibility"));
    select.value = "__self__";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    assert.equal(sharedHints()[1].textContent,
      game.i18n.localize("JN.Transfer.SharedCopyOnly"));
    app._transfers.closePanels(host);

    await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);
    world.gm.active = true;
    app._transfers.openSendPanel(host, null, noteId, "private");
    panel = host.querySelector(".journalinator-transfer-send");
    const relayHint = () => [...panel.querySelectorAll(".jn-transfer-hint")][1];
    select = panel.querySelector(".jn-transfer-recipient");
    select.value = world.bob.id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    assert.equal(relayHint().textContent, game.i18n.localize("JN.Transfer.CopyOnly"));
    app._transfers.closePanels(host);
  } finally {
    await closeApp(app, host);
  }
});

test("direct send panel appends sorted provisioned peers, escapes names and sends once without GM", async () => {
  const world = await setupWorld();
  const noteId = await seedPrivateNote(world, world.alice,
    "# Secret < 5 & \"quoted\"\n\nPrivate body");
  const { app, host } = await mountApp(world.alice);
  try {
    assert.equal(game.users.activeGM, null);
    assert.ok(host.querySelector(".journalinator-topbar"));
    const inboxButton = host.querySelector(".journalinator-private-inbox");
    assert.ok(inboxButton);
    assert.equal(inboxButton.disabled, false);

    const panel = openPrivateSend(app, host, noteId);
    capturePopover("send-private-peers", panel);
    assert.equal(panel.hidden, false);
    const select = panel.querySelector(".jn-transfer-recipient");
    const options = [...select.options];
    assert.equal(options[0].value, "__main__");
    const expectedPeers = [world.bob, world.carol, world.evil, world.offline]
      .sort((left, right) => left.name.localeCompare(right.name));
    assert.deepEqual(options.slice(1).map(option => option.value),
      expectedPeers.map(user => user.id));
    const values = options.map(option => option.value);
    assert.equal(new Set(values).size, values.length, "self duplicates are not offered");
    for (const excluded of [world.gm, world.disabled, world.unprovisioned, world.alice]) {
      assert.equal(values.includes(excluded.id), false);
    }
    const offlineOption = options.find(option => option.value === world.offline.id);
    assert.match(offlineOption.textContent, /Zed Offline \(offline\)/);
    assert.equal(panel.querySelector("img"), null);
    assert.equal(panel.querySelector("script"), null);
    assert.equal(panel.querySelector(".jn-transfer-titles").textContent,
      "Secret < 5 & \"quoted\"");
    assert.match(panel.querySelector(".jn-transfer-titles").innerHTML, /&lt; 5 &amp; "quoted"/);
    assert.equal(globalThis.__xss, undefined);

    select.value = world.bob.id;
    const confirm = panel.querySelector(".jn-transfer-confirm");
    assert.equal(confirm.disabled, false);
    // Recipient eligibility is rechecked at submit, not only when the panel opened.
    const bobOutbox = outboxPage(world, world.bob);
    bobOutbox.flags[MODULE_ID].privateOutbox.ready = false;
    confirm.click();
    assert.equal(await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "warn" && message === game.i18n.localize("JN.Transfer.NoRecipients"))), true);
    assert.equal(panel.hidden, false);
    assert.equal(confirm.disabled, false);
    assert.equal(Object.keys(readDirectOutbox(outboxPage(world, world.alice)).offers).length, 0);
    bobOutbox.flags[MODULE_ID].privateOutbox.ready = true;
    confirm.click();
    confirm.click();
    const sent = await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "info" && /Sent 1 note\(s\) to Bob\./.test(message)));
    assert.equal(sent, true);
    assert.equal(panel.hidden, true);
    const offers = readDirectOutbox(outboxPage(world, world.alice)).offers;
    assert.equal(Object.keys(offers).length, 1);
    const offer = Object.values(offers)[0];
    assert.equal(offer.recipientId, world.bob.id);
    assert.match(offer.transfer.notes[0].note.body, /Private body/);
    assert.equal(world.env.socketLog.length, 0);
  } finally {
    await closeApp(app, host);
  }
});

test("direct private-to-peer send stays available when shared publication is unavailable", async () => {
  const world = await setupWorld();
  const noteId = await seedPrivateNote(world, world.alice,
    "# Peer without publish\n\nPEER BODY");
  const layoutPage = world.containers.shared.pages.get(world.containers.ids.layoutPage);
  layoutPage.system.schemaVersion = 1;
  const { app, host } = await mountApp(world.alice);
  try {
    assert.equal(app._sharedWritable(), false);
    const controls = document.createElement("div");
    controls.className = "jn-note-controls";
    const sendButton = document.createElement("button");
    sendButton.dataset.action = "send";
    controls.append(sendButton);
    host.prepend(controls);
    app._privateWorkspace().selectedNoteId = noteId;
    app._transfers.syncSelectionControls();
    assert.equal(sendButton.disabled, false);
    assert.equal(sendButton.getAttribute("aria-label"), game.i18n.localize("JN.Transfer.SendTo"));
    const panel = openPrivateSend(app, host, noteId);
    assert.equal(panel.hidden, false);
    const options = [...panel.querySelector(".jn-transfer-recipient").options];
    assert.equal(options.some(option => option.value === "__main__"), false);
    assert.ok(options.some(option => option.value === world.bob.id));
    assert.ok(panel.querySelector(".jn-transfer-destination-hint"));
    assert.equal(panel.querySelector(".jn-transfer-recipient").value, world.bob.id);
    assert.equal([...panel.querySelectorAll(".jn-transfer-hint")][1].textContent,
      game.i18n.localize("JN.Transfer.PeerVisibility"));
    panel.querySelector(".jn-transfer-recipient").value = world.bob.id;
    const confirm = panel.querySelector(".jn-transfer-confirm");
    assert.equal(confirm.disabled, false);
    confirm.click();
    assert.equal(await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "info" && /Sent 1 note\(s\) to Bob\./.test(message))), true);
    assert.equal(Object.keys(readDirectOutbox(outboxPage(world, world.alice)).offers).length, 1);
  } finally {
    await closeApp(app, host);
  }
});

test("direct inbox badge/list works without GM, escapes sender and accepts/declines with refreshed private view", async () => {
  const world = await setupWorld();
  const aliceNote = await seedPrivateNote(world, world.alice,
    "# Inbox Secret\n\nSECRET BODY NEVER MARKED");
  const evilNote = await seedPrivateNote(world, world.evil,
    "# Evil <img src=x onerror=window.__xss=3>\n\nEVIL BODY");
  const carolNote = await seedPrivateNote(world, world.carol,
    "# Hook Badge\n\nHOOK BODY");
  game.user = world.alice;
  const aliceSent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: world.bob.id,
    noteIds: [aliceNote], operationId: "UiAcceptOffer001"
  });
  assert.equal(aliceSent.type, "privateTransferApplied");
  game.user = world.evil;
  const evilSent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: world.bob.id,
    noteIds: [evilNote], operationId: "UiDeclineOffer01"
  });
  assert.equal(evilSent.type, "privateTransferApplied");
  game.user = world.carol;
  const carolSent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: world.bob.id,
    noteIds: [carolNote], operationId: "UiHookDecline01"
  });
  assert.equal(carolSent.type, "privateTransferApplied");

  // A GM reconnect and disconnect does not lose or expose pending offers.
  world.gm.active = true;
  game.user = world.bob;
  assert.equal(privateStore.directInbox().length, 3);
  world.gm.active = false;

  const { app, host } = await mountApp(world.bob);
  try {
    const inboxButton = host.querySelector(".journalinator-private-inbox");
    assert.ok(inboxButton);
    assert.equal(inboxButton.disabled, false);
    assert.equal(inboxButton.querySelector(".jn-transfer-badge")?.textContent, "3");
    // An outbox decision hook updates the badge in place without rebuilding the shell.
    game.user = world.bob;
    const carolItem = privateStore.directInbox().find(item => item.senderId === world.carol.id);
    await privateStore.declineDirectTransfer(carolItem.id, carolItem.fingerprint, world.bob.id);
    assert.equal(inboxButton.querySelector(".jn-transfer-badge")?.textContent, "2");
    assert.equal(host.querySelector(".journalinator-private-inbox"), inboxButton);
    assert.equal(host.querySelector(".journalinator-transfer-banner")?.disabled, false);
    const pending = app._transfers.pendingIncoming();
    assert.equal(pending.length, 2);
    assert.equal(JSON.stringify(pending).includes("SECRET BODY"), false);
    assert.equal(JSON.stringify(pending).includes("fingerprint"), false);

    const chip = host.querySelector(".jn-private-chip");
    assert.match(chip?.textContent ?? "", /Private desk/);
    assert.equal(chip?.querySelector("i"), null, "the private desk chip has no lock icon");
    const panelBefore = host.querySelector(".journalinator-transfer-inbox-panel");
    assert.ok(panelBefore);
    inboxButton.getBoundingClientRect = () => ({
      left: 14, top: 700, right: 54, bottom: 732, width: 40, height: 32
    });
    panelBefore.getBoundingClientRect = () => {
      const left = Number.parseFloat(panelBefore.style.left) || 0;
      const top = Number.parseFloat(panelBefore.style.top) || 0;
      return { left, top, right: left + 340, bottom: top + 220, width: 340, height: 220 };
    };
    inboxButton.click();
    const panel = host.querySelector(".journalinator-transfer-inbox-panel");
    capturePopover("inbox-direct", panel);
    assert.equal(panel.hidden, false);
    assert.equal(panel.style.position, "fixed");
    assert.equal(Number.parseFloat(panel.style.left), 62,
      "the inbox menu opens beside the left rail button, not at the screen corner");
    assert.ok(Number.parseFloat(panel.style.top) + 220 <= 760,
      "the inbox menu stays inside the app vertically");
    assert.equal(panel.querySelector(".jn-transfer-close"), null,
      "the inbox menu has no explicit close cross");
    assert.equal(panel.querySelectorAll(".jn-transfer-item").length, 2);
    assert.equal(panel.innerHTML.includes("SECRET BODY"), false);
    assert.equal(panel.innerHTML.includes("EVIL BODY"), false);
    assert.equal(panel.querySelector("img"), null);
    assert.equal(panel.querySelector("script"), null);
    assert.match(panel.textContent, /Eve <img src=x onerror=window\.__xss=1>/);
    const items = privateStore.directInbox();
    for (const item of items) {
      assert.equal(panel.innerHTML.includes(item.fingerprint), false,
        "receipt fingerprint never enters markup");
    }
    const aliceItem = items.find(item => item.senderId === world.alice.id);
    const evilItem = items.find(item => item.senderId === world.evil.id);
    const acceptButton = panel.querySelector(
      `.jn-transfer-accept[data-transfer-id="${aliceItem.id}"]`);
    assert.ok(acceptButton);
    acceptButton.click();
    const accepted = await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "info" && /Accepted 1 note\(s\)\./.test(message)));
    assert.equal(accepted, true);
    assert.equal(await waitFor(() =>
      Object.values(privateStore.read(privateStore.activeFor(world.bob.id)).notes)
        .some(note => note.body.includes("SECRET BODY"))), true);
    assert.equal(await waitFor(() =>
      [...host.querySelectorAll(".jn-card")].some(card => card.textContent.includes("Inbox Secret"))),
    true, "accepted copy refreshes the recipient private view");
    assert.equal(await waitFor(() =>
      host.querySelector(".journalinator-private-inbox .jn-transfer-badge")?.textContent === "1"),
    true);

    host.querySelector(".journalinator-private-inbox").click();
    const reopened = host.querySelector(".journalinator-transfer-inbox-panel");
    assert.equal(reopened.hidden, false);
    assert.equal(reopened.querySelectorAll(".jn-transfer-item").length, 1);
    const declineButton = reopened.querySelector(
      `.jn-transfer-decline[data-transfer-id="${evilItem.id}"]`);
    assert.ok(declineButton);
    declineButton.click();
    const declined = await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "info" && /Declined 1 note\(s\)\./.test(message)));
    assert.equal(declined, true);
    assert.equal(await waitFor(() => privateStore.directInbox().length === 0), true);
    assert.equal(Object.values(privateStore.read(privateStore.activeFor(world.bob.id)).notes)
      .some(note => note.body.includes("EVIL BODY")), false);
    assert.equal(await waitFor(() =>
      !host.querySelector(".journalinator-private-inbox .jn-transfer-badge")), true);
    host.querySelector(".journalinator-private-inbox").click();
    const emptyPanel = host.querySelector(".journalinator-transfer-inbox-panel");
    assert.ok(emptyPanel.querySelector(".jn-transfer-empty"));
    host.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    assert.equal(emptyPanel.hidden, true, "tapping outside dismisses the inbox menu");
  } finally {
    await closeApp(app, host);
  }
});

test("direct incoming offers stay invisible to a third party", async () => {
  const world = await setupWorld();
  const noteId = await seedPrivateNote(world, world.alice,
    "# For Bob Only\n\nPRIVATE BODY");
  game.user = world.alice;
  const sent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: world.bob.id,
    noteIds: [noteId], operationId: "ThirdPartyOffer1"
  });
  assert.equal(sent.type, "privateTransferApplied");
  game.user = world.carol;
  assert.deepEqual(privateStore.directInbox(), []);
  const { app, host } = await mountApp(world.carol);
  try {
    assert.equal(host.querySelector(".journalinator-private-inbox .jn-transfer-badge"), null);
    host.querySelector(".journalinator-private-inbox").click();
    const panel = host.querySelector(".journalinator-transfer-inbox-panel");
    assert.equal(panel.hidden, false);
    assert.equal(panel.querySelectorAll(".jn-transfer-item").length, 0);
    assert.ok(panel.querySelector(".jn-transfer-empty"));
    assert.equal(panel.innerHTML.includes("For Bob Only"), false);

    game.user = world.bob;
    const bobItem = privateStore.directInbox()[0];
    game.user = world.carol;
    const spoof = await socket.requestEditReply({
      type: "acceptPrivateTransfer",
      transferId: bobItem.id,
      fingerprint: bobItem.fingerprint
    });
    assert.equal(spoof.type, "privateTransferRejected");
    game.user = world.bob;
    assert.equal(privateStore.directInbox().length, 1);
    assert.equal(Object.values(privateStore.read(privateStore.activeFor(world.bob.id)).notes)
      .length, 0);
  } finally {
    await closeApp(app, host);
  }
});

test("direct peer send keeps one offerIntent through rejection, timeout and reload retry", async () => {
  const world = await setupWorld();
  const noteId = await seedPrivateNote(world, world.alice,
    "# Retry via UI\n\nRetry body");
  let mounted = await mountApp(world.alice);
  try {
    const outbox = outboxPage(world, world.alice);
    const originalUpdate = outbox.update.bind(outbox);
    const lockedMessage = game.i18n.localize("JN.Transfer.Locked");
    const staleMessage = game.i18n.localize("JN.Transfer.Stale");
    let panel = openPrivateSend(mounted.app, mounted.host, noteId);
    panel.querySelector(".jn-transfer-recipient").value = world.bob.id;
    outbox.update = async (changes, options) => {
      if (Object.keys(changes).some(key => key.includes("directTransferOutbox"))) {
        throw new Error(lockedMessage);
      }
      return originalUpdate(changes, options);
    };
    world.env.notifications.length = 0;
    panel.querySelector(".jn-transfer-confirm").click();
    assert.equal(panel.querySelector(".jn-transfer-confirm").disabled, true);
    const rejected = await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "warn" && message === lockedMessage));
    assert.equal(rejected, true);
    assert.equal(world.env.notifications.some(([level]) => level === "info"), false);
    assert.equal(panel.hidden, false);
    assert.equal(panel.querySelector(".jn-transfer-confirm").disabled, false);
    assert.equal(Object.keys(readDirectOutbox(outbox).offers).length, 0);

    const intentKey = [...Array(sessionStorage.length).keys()]
      .map(index => sessionStorage.key(index))
      .find(key => key?.startsWith("journalinator.offer.v1:"));
    assert.ok(intentKey);
    const operationId = JSON.parse(sessionStorage.getItem(intentKey)).operationId;
    outbox.update = originalUpdate;

    const backup = game.settings.get(MODULE_ID, DIRECT_BACKUP_SETTING);
    await game.settings.set(MODULE_ID, DIRECT_BACKUP_SETTING, {
      ...backup, status: "restoring"
    });
    world.env.notifications.length = 0;
    panel.querySelector(".jn-transfer-confirm").click();
    const uncertain = await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "warn" && message === staleMessage));
    assert.equal(uncertain, true);
    assert.equal(world.env.notifications.some(([level]) => level === "info"), false);
    assert.equal(panel.hidden, false);
    assert.equal(panel.querySelector(".jn-transfer-confirm").disabled, false);
    assert.equal(Object.keys(readDirectOutbox(outbox).offers).length, 0);
    await game.settings.set(MODULE_ID, DIRECT_BACKUP_SETTING, backup);

    await closeApp(mounted.app, mounted.host);
    mounted = await mountApp(world.alice);
    panel = openPrivateSend(mounted.app, mounted.host, noteId);
    panel.querySelector(".jn-transfer-recipient").value = world.bob.id;
    world.env.notifications.length = 0;
    panel.querySelector(".jn-transfer-confirm").click();
    panel.querySelector(".jn-transfer-confirm").click();
    const sent = await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "info" && /Sent 1 note\(s\) to Bob\./.test(message)));
    assert.equal(sent, true);
    const offers = readDirectOutbox(outbox).offers;
    assert.deepEqual(Object.keys(offers), [operationId]);
    assert.equal(sessionStorage.getItem(intentKey), null);
  } finally {
    if (mounted?.app) await closeApp(mounted.app, mounted.host);
  }
});

test("stale inbox display uses its displayed token, stays actionable and refreshes on outbox hook", async () => {
  const world = await setupWorld();
  const noteId = await seedPrivateNote(world, world.alice,
    "# Stale Display\n\nSTALE BODY");
  game.user = world.alice;
  const sent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: world.bob.id,
    noteIds: [noteId], operationId: "StaleDisplay001"
  });
  assert.equal(sent.type, "privateTransferApplied");
  game.user = world.bob;
  const { app, host } = await mountApp(world.bob);
  try {
    host.querySelector(".journalinator-private-inbox").click();
    const panel = host.querySelector(".journalinator-transfer-inbox-panel");
    const item = privateStore.directInbox()[0];
    const selector = `.jn-transfer-accept[data-transfer-id="${item.id}"]`;
    assert.ok(panel.querySelector(selector));
    const senderOutbox = outboxPage(world, world.alice);
    const raw = senderOutbox.flags[MODULE_ID].directTransferOutbox
      .offers.StaleDisplay001;
    raw.createdAt += 1000;
    raw.transfer.createdAt += 1000;
    const changedItem = privateStore.directInbox()[0];
    assert.notEqual(changedItem.fingerprint, item.fingerprint);
    const beforeNotes = Object.keys(
      privateStore.read(privateStore.activeFor(world.bob.id)).notes).length;

    world.env.notifications.length = 0;
    panel.querySelector(selector).click();
    const warned = await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "warn" && message === game.i18n.localize("JN.Transfer.Stale")));
    assert.equal(warned, true);
    assert.equal(panel.hidden, false);
    assert.equal(panel.querySelector(selector)?.disabled, false);
    assert.equal(Object.keys(
      privateStore.read(privateStore.activeFor(world.bob.id)).notes).length, beforeNotes);

    Hooks.callAll("updateJournalEntryPage", senderOutbox, {
      flags: {
        [MODULE_ID]: {
          directTransferOutbox: {
            offers: { StaleDisplay001: { createdAt: raw.createdAt } }
          }
        }
      }
    });
    panel.querySelector(selector).click();
    const accepted = await waitFor(() => world.env.notifications.some(([level, message]) =>
      level === "info" && /Accepted 1 note\(s\)\./.test(message)));
    assert.equal(accepted, true);
    assert.equal(await waitFor(() =>
      Object.values(privateStore.read(privateStore.activeFor(world.bob.id)).notes)
        .some(note => note.body.includes("STALE BODY"))), true);
  } finally {
    await closeApp(app, host);
  }
});

test("unrelated outbox hook refresh does not rebuild an open private editor", async () => {
  const world = await setupWorld();
  const bobNote = await seedPrivateNote(world, world.bob,
    "# Bob editing\n\nDraft text");
  const aliceNote = await seedPrivateNote(world, world.alice,
    "# Unrelated offer\n\nUNRELATED BODY");
  game.user = world.alice;
  const sent = await socket.requestEditReply({
    type: "sendPrivateTransfer", toUserId: world.carol.id,
    noteIds: [aliceNote], operationId: "UnrelatedOffr1"
  });
  assert.equal(sent.type, "privateTransferApplied");
  const { app, host } = await mountApp(world.bob);
  try {
    const workspace = app._privateWorkspace();
    await workspace.beginEditing(bobNote);
    const editorRoot = workspace.editor.editor.root;
    const textarea = editorRoot.querySelector("textarea.jn-source-input");
    assert.ok(textarea);
    textarea.value = "# Bob editing\n\nDraft kept";
    const senderOutbox = outboxPage(world, world.alice);
    await senderOutbox.update({ system: { unrelated: "touch" } });
    assert.equal(workspace.editor.isEditing, true);
    assert.equal(editorRoot.isConnected, true);
    assert.equal(workspace.editor.editor.root, editorRoot);
    assert.equal(textarea.isConnected, true);
    assert.equal(textarea.value, "# Bob editing\n\nDraft kept");
    assert.equal(host.querySelector(".journalinator-private-inbox .jn-transfer-badge"), null);
  } finally {
    await closeApp(app, host);
  }
});
