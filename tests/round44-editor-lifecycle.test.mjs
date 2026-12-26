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
const owner = makeUser("Round44Owner00001", { name: "Owner" });
const env = installFoundry({ user: owner, users: [owner] });
await makeContainers(env);
const users = new Map([[owner.id, owner]]);
const baseGet = game.users.get;
game.users.get = id => users.get(id) ?? baseGet(id);

let userSeq = 0;
let noteSeq = 0;
function freshUser() {
  userSeq += 1;
  const user = makeUser(`Round44User${String(userSeq).padStart(8, "0")}`, {
    name: `Round44 User ${userSeq}`
  });
  users.set(user.id, user);
  return user;
}

const { privateStore } = await import("../scripts/store/private-store.mjs");
const { makeNoteOnTestBoard } = await import("./board-fixtures.mjs");
const { default: PrivateNoteEditor } = await import("../scripts/app/private-editor.mjs");
const { default: NoteEditor } = await import("../scripts/app/editor.mjs");
const {
  PrivateEditCoordinator, findPrivateCoordinator
} = await import("../scripts/private/private-session.mjs");

function spy(object, method) {
  const original = object[method];
  let count = 0;
  object[method] = function (...args) {
    count += 1;
    return original.apply(this, args);
  };
  return {
    get count() { return count; },
    restore() { object[method] = original; }
  };
}

async function makePageWithNotes(bodies = ["# Original\n\nBody"]) {
  const user = freshUser();
  game.user = user;
  const page = await privateStore.createFor(user);
  const workspace = privateStore.read(page);
  const noteIds = [];
  for (const body of bodies) {
    noteSeq += 1;
    const made = makeNoteOnTestBoard(privateStore, {
      body,
      layout: "plain",
      noteId: `Round44Note${String(noteSeq).padStart(8, "0")}`,
      cards: {}
    });
    workspace.notes[made.note.id] = made.note;
    workspace.layout.cards[made.note.id] = made.card;
    noteIds.push(made.note.id);
  }
  await privateStore.save(page, workspace, 0);
  return { user, page, noteIds };
}

function makeEditor(page) {
  const host = document.createElement("div");
  document.body.append(host);
  const closed = [];
  const states = [];
  const changed = [];
  const content = [];
  const requests = [];
  const editor = new PrivateNoteEditor({
    getPage: () => privateStore.findById(page.id) ?? page,
    getNote: id => {
      const current = privateStore.findById(page.id);
      if (!current) return null;
      const workspace = privateStore.read(current);
      const note = workspace.notes?.[id];
      return note ? privateStore.noteView(current, note) : null;
    },
    reloadWorkspace: () => {},
    onClosed: info => { closed.push(info); },
    onState: status => { states.push(status); },
    onNoteChanged: info => { changed.push(info); },
    onContentChange: info => { content.push(info); },
    onRequestEdit: id => { requests.push(id); }
  });
  return { editor, host, closed, states, changed, content, requests };
}

test("private editor close owns shutdown once across overlapping close calls", async () => {
  const { page, noteIds } = await makePageWithNotes();
  const ctx = makeEditor(page);
  const opened = await ctx.editor.open(noteIds[0], { host: ctx.host });
  assert.equal(opened.ok, true);
  const inner = ctx.editor.editor;
  const coordinator = ctx.editor.coordinator;
  const session = inner._session;
  const release = spy(coordinator, "release");
  const dispose = spy(coordinator, "dispose");
  const deactivate = spy(inner, "deactivate");
  const sessionDispose = spy(session, "dispose");
  try {
    const [first, second] = await Promise.all([ctx.editor.close(), ctx.editor.close()]);
    assert.equal(first?.ok, true);
    assert.equal(second?.ok, true);
    assert.equal(ctx.closed.length, 1, "close calls notify onClosed once");
    assert.equal(ctx.closed[0].noteId, noteIds[0]);
    assert.equal(ctx.closed[0].reason, "done");
    assert.equal(dispose.count, 1, "the coordinator is disposed once");
    assert.equal(deactivate.count, 1, "the inner editor is deactivated once");
    assert.equal(sessionDispose.count, 0, "a normal close does not force-dispose the session");
    assert.equal(release.count, 1, "the local lock is released once");
    assert.equal(ctx.editor.isEditing, false);
    assert.equal(ctx.editor.editor, null);
    assert.equal(ctx.editor.coordinator, null);
    assert.equal(ctx.editor.transport, null);
    assert.equal(ctx.editor.noteId, null);
    assert.equal(findPrivateCoordinator(page.id, noteIds[0]), null);
    assert.equal(coordinator.state().byUs, false);
  } finally {
    release.restore();
    dispose.restore();
    deactivate.restore();
    sessionDispose.restore();
    ctx.host.remove();
  }
});

test("rejected private close vetoes teardown and keeps the draft until one cleanup", async () => {
  const { page, noteIds } = await makePageWithNotes([
    "# Original\n\nBody", "# Other\n\nKeep"
  ]);
  const ctx = makeEditor(page);
  const opened = await ctx.editor.open(noteIds[0], { host: ctx.host });
  assert.equal(opened.ok, true);
  const inner = ctx.editor.editor;
  const coordinator = ctx.editor.coordinator;
  const session = inner._session;
  const textarea = inner.element.querySelector(".jn-source-input");
  textarea.value = "# Drafted\n\nKeep me";
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  session.flushDraft();
  assert.ok([...env.storage.values()].some(value => String(value).includes("Drafted")),
    "the local draft was persisted before close");
  const release = spy(coordinator, "release");
  const dispose = spy(coordinator, "dispose");
  const deactivate = spy(inner, "deactivate");
  const sessionDispose = spy(session, "dispose");
  // Another tab saves the same workspace before close, so the close flush/end loses its CAS.
  await privateStore.save(page, privateStore.read(page), privateStore.flags(page).rev);
  let failed;
  failed = await ctx.editor.close();
  try {
    assert.equal(failed?.ok, false);
    assert.equal(failed?.reason, "staleRevision");
    assert.equal(privateStore.read(page).notes[noteIds[0]].body, "# Original\n\nBody",
      "the failed close did not overwrite the newer confirmed body");
    assert.equal(ctx.editor.isEditing, true, "a rejected close keeps the editor alive");
    assert.equal(ctx.editor.editor, inner);
    assert.equal(ctx.editor.coordinator, coordinator);
    assert.equal(ctx.editor.noteId, noteIds[0]);
    assert.equal(ctx.closed.length, 0);
    assert.equal(dispose.count, 0, "a vetoed close does not dispose the coordinator");
    assert.equal(deactivate.count, 0, "a vetoed close does not deactivate the editor");
    assert.equal(sessionDispose.count, 0, "a vetoed close does not dispose the session");
    assert.ok([...env.storage.values()].some(value => String(value).includes("Drafted")),
      "the local draft survives the rejected close");

    await ctx.editor.destroy();
    assert.equal(ctx.closed.length, 1, "destroy performs one final close cleanup");
    assert.equal(ctx.closed[0].noteId, noteIds[0]);
    assert.equal(dispose.count, 1);
    assert.equal(deactivate.count, 1);
    assert.equal(ctx.editor.editor, null);
    assert.equal(ctx.editor.isEditing, false);
    assert.ok([...env.storage.values()].some(value => String(value).includes("Drafted")),
      "the local draft survives final teardown");
  } finally {
    release.restore();
    dispose.restore();
    deactivate.restore();
    sessionDispose.restore();
    ctx.host.remove();
  }
});

test("rapid private close/reopen creates one fresh coordinator and keeps callbacks ordered", async () => {
  const { page, noteIds } = await makePageWithNotes(["# First\n\nA", "# Second\n\nB"]);
  const ctx = makeEditor(page);
  const first = await ctx.editor.open(noteIds[0], { host: ctx.host });
  assert.equal(first.ok, true);
  const oldInner = ctx.editor.editor;
  const oldCoordinator = ctx.editor.coordinator;
  const oldDispose = spy(oldCoordinator, "dispose");
  try {
    const closing = ctx.editor.close();
    const opening = ctx.editor.open(noteIds[1], { host: ctx.host });
    const [, opened] = await Promise.all([closing, opening]);
    assert.equal(opened?.ok, true);
    assert.equal(ctx.editor.isEditing, true);
    assert.equal(ctx.editor.noteId, noteIds[1]);
    assert.notEqual(ctx.editor.editor, oldInner);
    assert.equal(findPrivateCoordinator(page.id, noteIds[0]), null);
    assert.equal(findPrivateCoordinator(page.id, noteIds[1]), ctx.editor.coordinator);
    assert.equal(oldDispose.count, 1);
    assert.deepEqual(ctx.closed.map(info => info.noteId), [noteIds[0]]);
    await ctx.editor.close();
    assert.deepEqual(ctx.closed.map(info => info.noteId), [noteIds[0], noteIds[1]]);
  } finally {
    oldDispose.restore();
    ctx.host.remove();
  }
});

test("failed private open cleans up its coordinator and editor once", async () => {
  const { page, noteIds, user } = await makePageWithNotes(["# Locked\n\nBody"]);
  const blocker = new PrivateEditCoordinator({
    worldId: game.world.id,
    userId: user.id,
    workspacePageId: page.id,
    noteId: noteIds[0],
    sessionId: "round44-other-tab"
  });
  assert.equal(blocker.acquire().ok, true);
  const originalDeactivate = NoteEditor.prototype.deactivate;
  let deactivations = 0;
  NoteEditor.prototype.deactivate = function (...args) {
    deactivations += 1;
    return originalDeactivate.apply(this, args);
  };
  const originalDispose = PrivateEditCoordinator.prototype.dispose;
  let disposals = 0;
  PrivateEditCoordinator.prototype.dispose = function (...args) {
    disposals += 1;
    return originalDispose.apply(this, args);
  };
  const ctx = makeEditor(page);
  let result;
  try {
    result = await ctx.editor.open(noteIds[0], { host: ctx.host });
  } finally {
    NoteEditor.prototype.deactivate = originalDeactivate;
    PrivateEditCoordinator.prototype.dispose = originalDispose;
    blocker.dispose();
    blocker.release();
  }
  try {
    assert.equal(result?.ok, false);
    assert.equal(result?.reason, "locked");
    assert.equal(deactivations, 1, "a failed open deactivates once");
    assert.equal(disposals, 1, "a failed open disposes its coordinator once");
    assert.equal(ctx.closed.length, 1);
    assert.equal(ctx.closed[0].noteId, noteIds[0]);
    assert.equal(ctx.editor.isEditing, false);
    assert.equal(ctx.editor.editor, null);
    assert.equal(ctx.editor.coordinator, null);
    assert.equal(ctx.editor.transport, null);
    assert.equal(ctx.editor.noteId, null);
    assert.equal(findPrivateCoordinator(page.id, noteIds[0]), null);
  } finally {
    ctx.host.remove();
  }
});

test("stale private editor callbacks never touch the reopened editor", async () => {
  const { page, noteIds } = await makePageWithNotes(["# First\n\nA", "# Second\n\nB"]);
  const ctx = makeEditor(page);
  const first = await ctx.editor.open(noteIds[0], { host: ctx.host });
  assert.equal(first.ok, true);
  const oldInner = ctx.editor.editor;
  const oldCoordinator = ctx.editor.coordinator;
  const oldDispose = spy(oldCoordinator, "dispose");
  const oldDeactivate = spy(oldInner, "deactivate");
  try {
    await ctx.editor.close();
    assert.equal(ctx.closed.length, 1);
    assert.equal(oldDispose.count, 1);
    assert.equal(oldDeactivate.count, 1);
    const second = await ctx.editor.open(noteIds[1], { host: ctx.host });
    assert.equal(second.ok, true);
    const newInner = ctx.editor.editor;
    const newCoordinator = ctx.editor.coordinator;
    assert.notEqual(newInner, oldInner);
    assert.notEqual(newCoordinator, oldCoordinator);
    const counts = {
      closed: ctx.closed.length,
      states: ctx.states.length,
      changed: ctx.changed.length,
      content: ctx.content.length,
      requests: ctx.requests.length
    };
    // A late callback from the discarded editor must clean only its own resources.
    oldInner._onState?.({ state: "editing" });
    oldInner._onNoteChanged?.({ noteId: noteIds[0] });
    oldInner._onContentChange?.({ noteId: noteIds[0] });
    oldInner._onRequestEdit?.(noteIds[0]);
    oldInner._onClose?.({ noteId: noteIds[0], reason: "done", result: { ok: true } });
    assert.equal(ctx.editor.editor, newInner);
    assert.equal(ctx.editor.coordinator, newCoordinator);
    assert.equal(ctx.editor.noteId, noteIds[1]);
    assert.equal(ctx.editor.isEditing, true);
    assert.equal(ctx.closed.length, counts.closed);
    assert.equal(ctx.states.length, counts.states);
    assert.equal(ctx.changed.length, counts.changed);
    assert.equal(ctx.content.length, counts.content);
    assert.equal(ctx.requests.length, counts.requests);
    assert.equal(oldDispose.count, 1, "stale close does not dispose the old coordinator again");
    assert.equal(oldDeactivate.count, 1, "stale close does not deactivate the old editor again");
    await ctx.editor.close();
    assert.equal(ctx.closed.length, counts.closed + 1);
    assert.equal(ctx.closed.at(-1).noteId, noteIds[1]);
  } finally {
    oldDispose.restore();
    oldDeactivate.restore();
    ctx.host.remove();
  }
});
