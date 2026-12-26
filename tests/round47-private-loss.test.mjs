/**
 * Round 47a private active desk loss via update/replacement.
 *
 * Reproduces the stale private editor/lock when the mounted active page is orphaned,
 * detached or replaced through update hooks, while pinning pending offers, unrelated
 * updates, transient lookup failures, stale events and local draft recovery.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true,
  url: "http://localhost/"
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
const { makeNoteOnTestBoard, TEST_SUB_BOARDS } = await import("./board-fixtures.mjs");
const gm = makeUser("Round47Gm00000001", { isGM: true, name: "GM" });
const initialOwner = makeUser("Round47Owner000001", { name: "Owner" });
const env = installFoundry({ user: initialOwner, users: [gm, initialOwner], worldId: "round47-world" });
const containers = await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { return this; }
    },
    DialogV2: {
      confirm: async () => true,
      prompt: async () => null,
      wait: async () => null
    }
  }
};

const { privateStore } = await import("../scripts/store/private-store.mjs");
const { findPrivateCoordinator } = await import("../scripts/private/private-session.mjs");
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { createDocumentRouter } = await import("../scripts/app/journal-app/document-router.mjs");
const { workspaceSnapshotState } = await import("../scripts/app/private-workspace/snapshot.mjs");

let userSequence = 0;
const extraUsers = new Map();
const baseGet = game.users.get;
game.users.get = id => extraUsers.get(id) ?? baseGet(id);
function freshUser() {
  userSequence += 1;
  const user = makeUser(`Round47User${String(userSequence).padStart(8, "0")}`, {
    name: `Round47 User ${userSequence}`
  });
  extraUsers.set(user.id, user);
  return user;
}

async function createActivePage(user) {
  game.user = user;
  return privateStore.createFor(user);
}

async function addNote(page, body) {
  const data = privateStore.read(page);
  data.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
  const { note, card } = makeNoteOnTestBoard(privateStore, {
    body,
    layout: "plain",
    x: 10,
    y: 10,
    cards: data.layout.cards,
    notes: data.notes
  });
  data.notes[note.id] = note;
  data.layout.cards[note.id] = card;
  await privateStore.save(page, data, privateStore.flags(page).rev);
  return note;
}

async function addNoteAsGM(page, body) {
  const previous = game.user;
  game.user = gm;
  try {
    return await addNote(page, body);
  } finally {
    game.user = previous;
  }
}

async function mountJournalApp() {
  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.append(host);
  app.element = host;
  app._onFirstRender();
  const redraw = async () => {
    app._replaceHTML(await app._renderHTML(await app._prepareContext()), host);
    app._onRender();
  };
  app.render = redraw;
  await redraw();
  app.rendered = true;
  app._setView("private");
  await redraw();
  return { app, host, redraw };
}

async function waitFor(check, timeout = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}

function spawnCounters(coordinator, inner, session) {
  const calls = { release: 0, coordinatorDispose: 0, sessionDispose: 0, deactivate: 0 };
  const originalRelease = coordinator.release.bind(coordinator);
  coordinator.release = () => {
    calls.release += 1;
    return originalRelease();
  };
  const originalCoordinatorDispose = coordinator.dispose.bind(coordinator);
  coordinator.dispose = () => {
    calls.coordinatorDispose += 1;
    return originalCoordinatorDispose();
  };
  const originalSessionDispose = session.dispose.bind(session);
  session.dispose = () => {
    calls.sessionDispose += 1;
    return originalSessionDispose();
  };
  const originalDeactivate = inner.deactivate.bind(inner);
  inner.deactivate = () => {
    calls.deactivate += 1;
    return originalDeactivate();
  };
  return calls;
}

async function openDirtyEditor(workspace, note, text, closed = null) {
  const begin = await workspace.beginEditing(note.id);
  assert.equal(begin.ok, true, "the private note editor opens");
  const privateEditor = workspace.editor;
  const inner = privateEditor.editor;
  const coordinator = privateEditor.coordinator;
  const session = inner._session;
  if (closed) {
    const originalClosed = privateEditor.callbacks.onClosed;
    privateEditor.callbacks.onClosed = info => {
      closed.push(info);
      return originalClosed?.(info);
    };
  }
  const calls = spawnCounters(coordinator, inner, session);
  const textarea = inner.element.querySelector("textarea.jn-source-input");
  textarea.value = text;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  session.flushDraft();
  assert.ok([...env.storage.values()].some(value => String(value).includes(text.split("\n")[0])),
    "the local recovery draft was persisted while dirty");
  return { privateEditor, inner, coordinator, session, textarea, calls };
}

async function cleanupApp(app, host, pages = []) {
  await app?._onClose?.();
  host?.remove();
  for (const page of pages) {
    const current = page && privateStore.findById(page.id);
    if (current) await privateStore.remove(current).catch(() => {});
  }
}

test("orphan update releases a dirty private editor once, preserves the draft and refreshes the shell", async () => {
  const previousUser = game.user;
  const user = freshUser();
  game.user = user;
  const page = await createActivePage(user);
  const note = await addNote(page, "# Original\n\nBody");
  const { app, host } = await mountJournalApp();
  const workspace = app._privateWorkspace();
  try {
    const closed = [];
    const opened = await openDirtyEditor(workspace, note, "# Drafted orphan\n\nKeep me", closed);
    const storedWorkspaceBefore = privateStore.flags(page).workspace;
    const originalSave = privateStore.save;
    let saveCalls = 0;
    privateStore.save = async (...args) => {
      saveCalls += 1;
      return originalSave.apply(privateStore, args);
    };
    try {
      await privateStore.detach(page);
    } finally {
      privateStore.save = originalSave;
    }
    assert.equal(await waitFor(() => !workspace.editor.isEditing
      && Boolean(host.querySelector(".jn-private-gate"))), true,
    "the stale editor releases and the previously deferred shell render reaches the gate");
    assert.equal(workspace.page, null);
    assert.equal(workspace.workspace, null);
    assert.deepEqual(workspaceSnapshotState(workspace), { pageId: null, rev: null });
    assert.equal(opened.privateEditor.isEditing, false);
    assert.equal(opened.privateEditor.editor, null);
    assert.equal(opened.privateEditor.coordinator, null);
    assert.equal(opened.privateEditor.transport, null);
    assert.equal(opened.privateEditor.noteId, null);
    assert.equal(findPrivateCoordinator(page.id, note.id), null);
    assert.equal(opened.calls.release, 1, "the local lock releases exactly once");
    assert.equal(opened.calls.coordinatorDispose, 1);
    assert.equal(opened.calls.sessionDispose, 1);
    assert.equal(opened.calls.deactivate, 1);
    assert.equal(closed.length, 1);
    assert.equal(closed[0].noteId, note.id);
    assert.equal(closed[0].reason, "pageRemoved");
    assert.equal(saveCalls, 0, "page loss never saves to the unowned page");
    assert.equal(privateStore.flags(page).workspace, storedWorkspaceBefore,
      "the stored workspace body is untouched");
    assert.ok([...env.storage.values()].some(value => String(value).includes("Drafted orphan")),
      "the local recovery draft survives loss");
  } finally {
    await cleanupApp(app, host, [page]);
    game.user = previousUser;
  }
});

test("another-tab replacement releases the old dirty editor once, mounts the new desk and allows close/reopen plus stale updates", async () => {
  const previousUser = game.user;
  const user = freshUser();
  game.user = user;
  const oldPage = await createActivePage(user);
  const oldNote = await addNote(oldPage, "# Old desk\n\nBody");
  const newPage = await privateStore.createStored();
  const newNote = await addNoteAsGM(newPage, "# New desk\n\nBody");
  const { app, host } = await mountJournalApp();
  const workspace = app._privateWorkspace();
  try {
    const closed = [];
    const opened = await openDirtyEditor(workspace, oldNote, "# Drafted replacement\n\nKeep me", closed);
    const oldWorkspaceBefore = privateStore.flags(oldPage).workspace;
    const originalSave = privateStore.save;
    let saveCalls = 0;
    privateStore.save = async (...args) => {
      saveCalls += 1;
      return originalSave.apply(privateStore, args);
    };
    try {
      await privateStore.assign(newPage, user.id);
      assert.equal(workspace.editor.isEditing, true,
        "a pending replacement offer alone does not release the active editor");
      assert.equal(opened.calls.release, 0);
      await privateStore.accept(newPage, user.id);
    } finally {
      privateStore.save = originalSave;
    }
    assert.equal(await waitFor(() => workspace.page?.id === newPage.id
      && !workspace.editor.isEditing
      && !host.querySelector(".jn-private-offer")), true,
    "the new active desk mounts while the old editor is gone");
    assert.equal(opened.calls.release, 1);
    assert.equal(opened.calls.coordinatorDispose, 1);
    assert.equal(opened.calls.deactivate, 1);
    assert.equal(closed.length, 1);
    assert.equal(closed[0].reason, "pageRemoved");
    assert.equal(saveCalls, 0, "replacement never saves the old dirty draft to either page");
    assert.equal(privateStore.flags(oldPage).workspace, oldWorkspaceBefore);
    assert.equal(findPrivateCoordinator(oldPage.id, oldNote.id), null);
    assert.ok([...env.storage.values()].some(value => String(value).includes("Drafted replacement")));

    const newOpened = await workspace.beginEditing(newNote.id);
    assert.equal(newOpened.ok, true, "the note on the replacement desk opens");
    const newEditor = workspace.editor;
    const newInner = newEditor.editor;
    const newCoordinator = newEditor.coordinator;
    const newTextarea = newInner.element.querySelector("textarea.jn-source-input");
    newTextarea.value = "# New draft\n\nKeep new";
    newTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    const newRelease = newCoordinator.release.bind(newCoordinator);
    let newReleaseCalls = 0;
    newCoordinator.release = () => {
      newReleaseCalls += 1;
      return newRelease();
    };
    // A stale update hook for the replaced page must not tear down the current editor.
    Hooks.callAll("updateJournalEntryPage", oldPage, { "system.x": 1 });
    Hooks.callAll("updateJournalEntryPage", { id: oldPage.id, parent: { id: containers.private.id }, flags: {} }, { "system.x": 2 });
    assert.equal(workspace.editor, newEditor);
    assert.equal(workspace.editor.isEditing, true);
    assert.equal(workspace.editor.editor, newInner);
    assert.equal(workspace.editor.coordinator, newCoordinator);
    assert.equal(newReleaseCalls, 0);
    assert.equal(newTextarea.value, "# New draft\n\nKeep new");
    assert.equal(opened.calls.release, 1, "the old replacement release is not repeated");

    await workspace.editor.close();
    assert.equal(workspace.editor.isEditing, false, "the new editor closes cleanly");
    const reopened = await workspace.beginEditing(newNote.id);
    assert.equal(reopened.ok, true, "the replacement note reopens after close");
    assert.equal(workspace.editor.isEditing, true);
  } finally {
    await cleanupApp(app, host, [oldPage, newPage]);
    game.user = previousUser;
  }
});

test("pending offers, unrelated updates and transient lookups preserve the dirty private editor and lock", async () => {
  const previousUser = game.user;
  const user = freshUser();
  game.user = user;
  const page = await createActivePage(user);
  const note = await addNote(page, "# Active\n\nBody");
  const offer = await privateStore.createStored();
  const { app, host } = await mountJournalApp();
  const workspace = app._privateWorkspace();
  try {
    const opened = await openDirtyEditor(workspace, note, "# Still dirty\n\nKeep me");
    await privateStore.assign(offer, user.id);
    assert.equal(workspace.editor.isEditing, true, "a pending offer keeps the active editor");
    assert.equal(workspace.editor.editor, opened.inner);
    assert.equal(workspace.editor.coordinator, opened.coordinator);
    assert.equal(findPrivateCoordinator(page.id, note.id), opened.coordinator);
    assert.equal(opened.calls.release, 0);

    // Unrelated/other-page updates and another owner's private page never release this editor.
    Hooks.callAll("updateJournalEntryPage", offer, { name: "Renamed offer" });
    Hooks.callAll("updateJournalEntryPage", {
      id: "OtherPrivatePage", parent: { id: containers.private.id }, flags: {}
    }, { name: "Other" });
    assert.equal(workspace.editor.isEditing, true);
    assert.equal(workspace.editor.editor, opened.inner);
    assert.equal(opened.calls.release, 0);

    const originalFindActive = privateStore.findActive;
    const originalFindPending = privateStore.findPending;
    try {
      privateStore.findActive = () => { throw new Error("transient active lookup failure"); };
      assert.doesNotThrow(() => Hooks.callAll("updateJournalEntryPage", page, { name: page.name }));
      assert.equal(workspace.editor.isEditing, true, "a transient active lookup failure keeps the editor");
      assert.equal(workspace.editor.editor, opened.inner);
      assert.equal(opened.calls.release, 0);

      privateStore.findActive = () => null;
      assert.doesNotThrow(() => Hooks.callAll("updateJournalEntryPage", page, { name: page.name }));
      assert.equal(workspace.editor.isEditing, true,
        "a contradictory null lookup for a still-active page keeps the editor");
      assert.equal(workspace.editor.editor, opened.inner);
      assert.equal(opened.calls.release, 0);

      privateStore.findActive = originalFindActive;
      privateStore.findPending = () => { throw new Error("transient pending lookup failure"); };
      assert.doesNotThrow(() => Hooks.callAll("updateJournalEntryPage", page, { name: page.name }));
      assert.equal(workspace.editor.isEditing, true, "a transient pending lookup failure keeps the editor");
      assert.equal(workspace.editor.editor, opened.inner);
      assert.equal(opened.calls.release, 0);
    } finally {
      privateStore.findActive = originalFindActive;
      privateStore.findPending = originalFindPending;
    }
    assert.equal(findPrivateCoordinator(page.id, note.id), opened.coordinator);
    assert.equal(opened.textarea.value, "# Still dirty\n\nKeep me");
  } finally {
    await cleanupApp(app, host, [page, offer]);
    game.user = previousUser;
  }
});

test("a lost dirty draft is offered as local recovery when the same desk becomes active again", async () => {
  const previousUser = game.user;
  const user = freshUser();
  game.user = user;
  const page = await createActivePage(user);
  const note = await addNote(page, "# Recoverable\n\nBody");
  const { app, host } = await mountJournalApp();
  const workspace = app._privateWorkspace();
  try {
    const opened = await openDirtyEditor(workspace, note, "# Recover this text\n\nLocal only");
    await privateStore.detach(page);
    assert.equal(await waitFor(() => workspace.page === null && !workspace.editor.isEditing), true);
    assert.equal(opened.calls.release, 1);
    assert.ok([...env.storage.values()].some(value => String(value).includes("Recover this text")));

    await privateStore.assign(page, user.id);
    await privateStore.accept(page, user.id);
    assert.equal(await waitFor(() => workspace.page?.id === page.id
      && Boolean(host.querySelector(".jn-private-body .jn-canvas"))), true,
    "the recovered desk can be mounted again");
    await workspace.reloadWorkspace();
    const opening = workspace.beginEditing(note.id);
    assert.equal(await waitFor(() => Boolean(document.body.querySelector(".jn-recovery"))), true,
      "reopening the note offers the preserved local draft");
    document.body.querySelector('.jn-recovery [data-action="recover"]').click();
    const result = await opening;
    assert.equal(result.ok, true, "the recovered local draft opens for editing");
    const textarea = workspace.editor.editor.element.querySelector("textarea.jn-source-input");
    assert.equal(textarea.value, "# Recover this text\n\nLocal only");
  } finally {
    await cleanupApp(app, host, [page]);
    game.user = previousUser;
  }
});

test("private router confirms replacement loss across update order, pending offers and lookup failures", () => {
  const calls = { removed: [], shell: 0, reloaded: [], privateChrome: 0 };
  let currentPageId = "ActiveDesk47A";
  let activeId = "ActiveDesk47A";
  let pendingId = null;
  let lookupFailure = false;
  let reloadError = null;
  const originalFindActive = privateStore.findActive;
  const originalFindPending = privateStore.findPending;
  const router = createDocumentRouter({
    getView: () => "private",
    privatePageId: () => currentPageId,
    handlePrivatePageRemoved: pageId => {
      calls.removed.push(pageId);
      if (currentPageId === pageId) currentPageId = null;
    },
    reloadPrivateWorkspace: pageId => {
      calls.reloaded.push(pageId);
      if (reloadError) throw reloadError;
    },
    refreshPrivateChrome: () => { calls.privateChrome += 1; },
    refreshInbox: () => {},
    scheduleShellRender: () => { calls.shell += 1; },
    scheduleBoardRefresh: () => {},
    invalidatePendingBoardHint: () => {},
    refreshBoard: () => {},
    refreshSharedNote: () => false,
    updateFilterIndicator: () => {}
  });
  try {
    privateStore.findActive = () => {
      if (lookupFailure) throw new Error("transient private active lookup");
      return activeId ? { id: activeId } : null;
    };
    privateStore.findPending = () => {
      if (lookupFailure) throw new Error("transient private pending lookup");
      return pendingId ? { id: pendingId } : null;
    };
    const oldDoc = { id: "ActiveDesk47A", parent: { id: containers.private.id }, flags: {} };
    const newDoc = { id: "ActiveDesk47B", parent: { id: containers.private.id }, flags: {} };

    router.setRenderedPrivatePendingId(null);
    pendingId = "OfferDesk47";
    router.handlePageChange(newDoc, "update", { "system.x": 1 });
    assert.deepEqual(calls.removed, [], "a pending offer never removes the active editor");
    assert.equal(calls.shell, 1);
    router.setRenderedPrivatePendingId("OfferDesk47");
    router.setRenderedPrivatePendingId(null);
    pendingId = null;

    lookupFailure = true;
    router.handlePageChange(oldDoc, "update", { "system.x": 2 });
    assert.deepEqual(calls.removed, [], "transient lookup failures leave the editor mounted");
    assert.equal(calls.shell, 1, "a failed lookup does not schedule a destructive refresh");
    lookupFailure = false;

    // Replacement with the new active document arriving while the old local cache still
    // reports it active: no premature removal; the old page's update then confirms loss once.
    activeId = "ActiveDesk47A";
    router.handlePageChange(newDoc, "update", { "system.x": 3 });
    assert.deepEqual(calls.removed, []);
    activeId = "ActiveDesk47B";
    router.handlePageChange(oldDoc, "update", { "system.x": 4 });
    assert.deepEqual(calls.removed, ["ActiveDesk47A"]);
    assert.equal(calls.shell, 2, "confirmed loss schedules the shell refresh");

    // A stale update for the old page after the new page is mounted never touches it.
    currentPageId = "ActiveDesk47B";
    router.handlePageChange(oldDoc, "update", { "system.x": 5 });
    assert.deepEqual(calls.removed, ["ActiveDesk47A"]);
    assert.deepEqual(calls.reloaded, []);

    // New active first in the store order confirms the old mounted page is no longer active.
    currentPageId = "ActiveDesk47A";
    activeId = "ActiveDesk47B";
    router.handlePageChange(newDoc, "update", { "system.x": 6 });
    assert.deepEqual(calls.removed, ["ActiveDesk47A", "ActiveDesk47A"]);
    assert.equal(calls.shell, 3);
  } finally {
    privateStore.findActive = originalFindActive;
    privateStore.findPending = originalFindPending;
    router.dispose();
  }
});
