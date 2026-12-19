import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from "../scripts/store/write-mode.mjs";
import { setDirectSaveSettleMsForTests } from "../scripts/socket/direct-editor.mjs";
import { cardPinOrigin } from "../scripts/sizing/geometry.mjs";
import { containsCorkPoint } from "../scripts/visual-boards.mjs";
import { t } from "../scripts/i18n.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

const gm = makeUser("TrashGM000000001", { isGM: true, name: "GM" });
const alice = makeUser("TrashAlice000001", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
setDirectSaveSettleMsForTests(0);
const socket = await import("../scripts/socket.mjs");
globalThis.game.user = alice;

function layout() {
  return containers.shared.pages.get(containers.ids.layoutPage);
}

function board(x = 0, y = 0, width = 1200, height = 900, name = "Board") {
  return { x, y, width, height, name, createdBy: alice.id };
}

async function createNote({ x = 30, y = 40, body = "# Trash target\n\nKeep this body." } = {}) {
  const reply = await socket.requestEditReply({
    type: "createNote",
    body,
    layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x, y
  });
  assert.equal(reply.type, "noteCreated");
  return reply;
}

async function waitFor(check, timeout = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}

test("direct deleteNotes trashes the page and removes only its card", async () => {
  const created = await createNote();
  const page = containers.shared.pages.get(created.noteId);
  assert.ok(layout().system.cards[created.noteId]);
  const applied = await socket.requestWriteApplied({
    type: "deleteNotes", noteIds: [created.noteId], undoId: "TrashUndo0000001"
  });
  assert.equal(applied, true);
  assert.ok(page.system.deleted, "the page keeps its trash metadata");
  assert.equal(page.system.deleted.by, alice.id);
  assert.equal(page.system.body, "# Trash target\n\nKeep this body.");
  assert.equal(Object.hasOwn(layout().system.cards, created.noteId), false);
});

test("direct restoreNote puts the card back at the saved position and clears the marker", async () => {
  const created = await createNote();
  await socket.requestWriteApplied({
    type: "deleteNotes", noteIds: [created.noteId], undoId: "TrashUndo0000002"
  });
  await socket.requestWrite({ type: "restoreNote", noteId: created.noteId });
  const page = containers.shared.pages.get(created.noteId);
  assert.equal(page.system.deleted, null);
  assert.equal(layout().system.cards[created.noteId].x, 30);
  assert.equal(layout().system.cards[created.noteId].y, 40);
  assert.equal(page.system.body, "# Trash target\n\nKeep this body.");
});

test("a late move after trash cannot reduce restore to a partial card", async () => {
  const created = await createNote();
  const original = structuredClone(layout().system.cards[created.noteId]);
  await socket.requestWriteApplied({
    type: "deleteNotes", noteIds: [created.noteId], undoId: "TrashUndo0000004"
  });
  // Simulate a move request that read the live note before the delete and wrote only x/y after
  // the card key was removed. Restore must rebuild the saved card, not reuse this fragment.
  layout().system.cards[created.noteId] = { x: 900, y: 910 };
  await socket.requestWrite({ type: "restoreNote", noteId: created.noteId });
  const card = layout().system.cards[created.noteId];
  assert.equal(card.x, 900, "the later position is preserved");
  assert.equal(card.y, 910);
  assert.deepEqual(card.sizing, original.sizing);
  assert.ok(card.anchors?.main, "anchors are restored");
  assert.deepEqual(card.ports, original.ports);
});

test("a save after trash is rejected and does not revive the note", async () => {
  const created = await createNote();
  const grant = await socket.requestEditReply({
    type: "beginNoteEdit", noteId: created.noteId, clientSessionId: "trash-save-session"
  });
  assert.equal(grant.type, "noteEditGranted");
  const blocked = await socket.requestWriteApplied({
    type: "deleteNotes", noteIds: [created.noteId], undoId: "TrashUndo0000003"
  });
  assert.equal(blocked, false, "even the current editor cannot trash the note");
  assert.equal(containers.shared.pages.get(created.noteId).system.deleted, null);
  await socket.requestEditReply({ type: "endNoteEdit", noteId: created.noteId, lease: grant.lease });
  await socket.requestWriteApplied({
    type: "deleteNotes", noteIds: [created.noteId], undoId: "TrashUndo0000003"
  });
  const bodyBefore = containers.shared.pages.get(created.noteId).system.body;
  const rejected = await socket.requestEditReply({
    type: "saveNoteBody",
    noteId: created.noteId,
    lease: grant.lease,
    sequence: 1,
    baseRevision: 0,
    body: "revived?",
    geometry: null,
    eventIds: []
  });
  assert.equal(rejected.type, "noteSaveRejected");
  assert.equal(rejected.reason, "leaseLost");
  assert.equal(containers.shared.pages.get(created.noteId).system.body, bodyBefore);
  assert.equal(Object.hasOwn(layout().system.cards, created.noteId), false);
});

test("direct dispatcher restores on the saved board without GM and validates explicit destinations", async () => {
  const previousActive = gm.active;
  const originalBoards = structuredClone(layout().system.subBoards);
  const socketCount = env.socketLog.length;
  gm.active = false;
  try {
    layout().system.subBoards = { a: board(0, 0), b: board(1400, 0) };
    const created = await createNote({ x: 100, y: 100, body: "# Board placement" });
    const noteId = created.noteId;
    const deleted = await socket.requestWriteApplied({
      type: "deleteNotes", noteIds: [noteId], undoId: "TrashUndo0000010"
    });
    assert.equal(deleted, true);
    layout().system.subBoards.a = board(3000, 2000);

    const movedReply = await socket.requestEditReply({ type: "restoreNote", noteId });
    assert.equal(movedReply.type, "noteRestoreApplied");
    const movedCard = layout().system.cards[noteId];
    assert.equal(movedCard.boardId, "a");
    assert.equal(containsCorkPoint(layout().system.subBoards.a, cardPinOrigin(movedCard)), true);

    // Wood on the saved board is relocated within that board, never to the desk.
    await socket.requestWriteApplied({
      type: "deleteNotes", noteIds: [noteId], undoId: "TrashUndo0000011"
    });
    const page = containers.shared.pages.get(noteId);
    const wood = { ...page.system.deleted.lastCard, x: 100, y: 0, autoSizeOrigin: { x: 220, y: 0 } };
    await page.update({ "system.deleted": { ...page.system.deleted, lastCard: wood } });
    const woodReply = await socket.requestEditReply({ type: "restoreNote", noteId });
    assert.equal(woodReply.type, "noteRestoreApplied");
    const woodCard = layout().system.cards[noteId];
    assert.equal(woodCard.boardId, "a");
    assert.equal(containsCorkPoint(layout().system.subBoards.a, cardPinOrigin(woodCard)), true);

    // Explicit destination on the other local board; an occupied point stays on that board.
    const occupant = await createNote({ x: 1500, y: 220, body: "# Occupant" });
    await socket.requestWriteApplied({
      type: "deleteNotes", noteIds: [noteId], undoId: "TrashUndo0000012"
    });
    const occupantBefore = structuredClone(layout().system.cards[occupant.noteId]);
    const explicitReply = await socket.requestEditReply({
      type: "restoreNote", noteId,
      boardId: "b", point: { x: 1600, y: 220 }
    });
    assert.equal(explicitReply.type, "noteRestoreApplied");
    const explicitCard = layout().system.cards[noteId];
    assert.equal(explicitCard.boardId, "b");
    assert.equal(containsCorkPoint(layout().system.subBoards.b, cardPinOrigin(explicitCard)), true);
    assert.deepEqual(layout().system.cards[occupant.noteId], occupantBefore);

    // Missing original board refuses through the dispatcher and leaves trash recoverable.
    await socket.requestWriteApplied({
      type: "deleteNotes", noteIds: [noteId], undoId: "TrashUndo0000013"
    });
    layout().system.subBoards = { a: board(0, 0) };
    const refused = await socket.requestEditReply({ type: "restoreNote", noteId });
    assert.equal(refused.type, "noteRestoreRejected");
    assert.equal(refused.ok, false);
    assert.equal(refused.failed.reason, "missingBoard");
    assert.ok(page.system.deleted);
    assert.equal(layout().system.cards[noteId], undefined);
    assert.equal(env.socketLog.length, socketCount, "direct restore emits no relay traffic");
  } finally {
    layout().system.subBoards = originalBoards;
    gm.active = previousActive;
  }
});

test("direct shared trash dialog restores to chosen boards and keeps search on refusal", async () => {
  const previousActive = gm.active;
  const previousApplications = globalThis.foundry.applications;
  const originalBoards = structuredClone(layout().system.subBoards);
  const dialogs = [];
  globalThis.foundry.applications = {
    api: {
      DialogV2: {
        wait: async options => { dialogs.push(options); return null; },
        confirm: async () => true
      }
    }
  };
  const { createUndoController } = await import("../scripts/app/journal-app/undo.mjs");
  const controller = createUndoController({
    _currentView: () => "shared",
    _sharedCanvas: () => null,
    _privateWorkspace: () => null
  });
  gm.active = false;
  try {
    const alphaId = "AlphaBoard000001";
    const betaId = "BetaBoard000001";
    const sameAId = "SameAaBoard0001";
    const sameBId = "SameBbBoard0002";
    const evilId = "EvilBoard000001";
    layout().system.subBoards = {
      [alphaId]: board(0, 0, 1200, 900, "Alpha"),
      [betaId]: board(1400, 0, 1200, 900, "Beta"),
      [sameAId]: board(2800, 0, 1200, 900, "Same"),
      [sameBId]: board(4200, 0, 1200, 900, "Same"),
      [evilId]: board(5600, 0, 1200, 900, 'Zed <img src=x onerror=alert(1)> & "q"')
    };
    const openDialog = async () => {
      dialogs.length = 0;
      await controller.openTrash();
      const dialog = dialogs.at(-1);
      const element = document.createElement("div");
      document.body.append(element);
      element.innerHTML = dialog.content;
      let closed = false;
      dialog.render(null, { element, close() { closed = true; } });
      return { element, isClosed: () => closed };
    };

    const explicit = await createNote({ x: 50, y: 60, body: "# Shared explicit" });
    const deleted = await socket.requestWriteApplied({
      type: "deleteNotes", noteIds: [explicit.noteId], undoId: "TrashUndoShared001"
    });
    assert.equal(deleted, true);
    let view = await openDialog();
    const select = view.element.querySelector("select.jn-trash-destination");
    assert.ok(select, "shared trash has one destination select when entries exist");
    assert.equal(view.element.querySelectorAll("select").length, 1);
    const search = view.element.querySelector(".jn-trash-search");
    const results = view.element.querySelector(".jn-trash-results");
    assert.ok(search.compareDocumentPosition(select) & Node.DOCUMENT_POSITION_FOLLOWING,
      "the select sits below search");
    assert.ok(select.compareDocumentPosition(results) & Node.DOCUMENT_POSITION_FOLLOWING,
      "the select sits outside and above results");
    assert.match(view.element.querySelector("label.jn-trash-restore-to")?.textContent ?? "",
      new RegExp(t("JN.Trash.RestoreTo")));
    assert.deepEqual([...select.options].map(option => [option.value, option.textContent]), [
      ["", t("JN.Trash.OriginalBoard")],
      [alphaId, "Alpha"],
      [betaId, "Beta"],
      [sameAId, "Same · SameAa"],
      [sameBId, "Same · SameBb"],
      [evilId, 'Zed <img src=x onerror=alert(1)> & "q"']
    ]);
    assert.equal(view.element.querySelector("img"), null, "malicious board name is escaped");
    select.value = betaId;
    view.element.querySelector(`.jn-trash-restore[data-id="${explicit.noteId}"]`).click();
    assert.equal(await waitFor(() => view.isClosed()), true);
    const beta = layout().system.subBoards[betaId];
    const restoredCard = layout().system.cards[explicit.noteId];
    assert.equal(restoredCard.boardId, betaId);
    assert.equal(containsCorkPoint(beta, cardPinOrigin(restoredCard)), true);
    const restoredPin = cardPinOrigin(restoredCard);
    assert.ok(Math.abs(restoredPin.x - (beta.x + beta.width / 2)) < 1e-6);
    assert.ok(Math.abs(restoredPin.y - (beta.y + beta.height / 2)) < 1e-6);
    view.element.remove();

    const target = await createNote({ x: 120, y: 160, body: "# Search target\n\nKeep me" });
    await socket.requestWriteApplied({
      type: "deleteNotes", noteIds: [target.noteId], undoId: "TrashUndoShared002"
    });
    view = await openDialog();
    const staleSelect = view.element.querySelector("select.jn-trash-destination");
    const staleSearch = view.element.querySelector(".jn-trash-search");
    staleSelect.value = betaId;
    staleSearch.value = "Search target";
    staleSearch.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(view.element.querySelectorAll(".jn-trash-restore").length, 1);
    const staleRestore = view.element.querySelector(`.jn-trash-restore[data-id="${target.noteId}"]`);
    assert.ok(staleRestore);
    delete layout().system.subBoards[betaId];
    env.notifications.length = 0;
    staleRestore.click();
    assert.equal(await waitFor(() => env.notifications.some(entry =>
      entry[0] === "warn" && entry[1] === t("JN.Trash.ChooseBoard"))), true);
    assert.equal(view.isClosed(), false, "a stale selected board keeps the dialog open");
    assert.equal(containers.shared.pages.get(target.noteId).system.deleted != null, true,
      "a deleted selected board never falls back to the saved board");
    assert.equal(layout().system.cards[target.noteId], undefined);
    assert.equal(staleSelect.value, betaId, "destination survives rejection");
    assert.equal(staleSearch.value, "Search target", "search survives rejection");

    const movedBeta = board(3000, 1000, 1200, 900, "Beta");
    layout().system.subBoards[betaId] = movedBeta;
    staleRestore.click();
    assert.equal(await waitFor(() => view.isClosed()), true);
    const retriedCard = layout().system.cards[target.noteId];
    assert.equal(retriedCard.boardId, betaId);
    assert.equal(containsCorkPoint(movedBeta, cardPinOrigin(retriedCard)), true);
    const retriedPin = cardPinOrigin(retriedCard);
    assert.ok(Math.abs(retriedPin.x - (movedBeta.x + movedBeta.width / 2)) < 1e-6);
    assert.ok(Math.abs(retriedPin.y - (movedBeta.y + movedBeta.height / 2)) < 1e-6);
    view.element.remove();
  } finally {
    controller.disposeKeydown();
    if (previousApplications === undefined) delete globalThis.foundry.applications;
    else globalThis.foundry.applications = previousApplications;
    layout().system.subBoards = originalBoards;
    gm.active = previousActive;
  }
});

test("permanent emptyTrash stays unavailable in direct mode", async () => {
  const reply = await socket.requestEditReply({ type: "emptyTrash" });
  assert.equal(reply.type, "writeRejected");
  assert.equal(reply.reason, "unsupportedDirect");
});

test("the trash toolbar button is available in direct mode", async () => {
  globalThis.foundry.applications = { api: { DialogV2: {} } };
  const { renderToolbar } = await import("../scripts/app/journal-app/topbar.mjs");
  const html = renderToolbar({
    context: {
      canManagePrivate: false, appearanceAvailable: true, themeList: [],
      themeChoice: "stylized", authors: [], directWrite: true, sharedWritable: true
    },
    privateView: false,
    offline: false,
    directWrite: true,
    selectionMode: "all",
    filterAuthors: new Set(),
    layoutFilter: "",
    excludeMainPins: false,
    sharedPinActive: false,
    privatePinActive: false
  });
  const button = html.match(/<button[^>]*journalinator-trash[^>]*>/)?.[0] ?? "";
  assert.ok(button, "the trash button is rendered");
  assert.doesNotMatch(button, /\bdisabled\b/,
    "direct mode can open the trash and restore with narrow writes");
});
