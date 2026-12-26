/**
 * Round 46 private workspace snapshot adoption characterization.
 *
 * Covers stale asynchronous save results after a newer snapshot/page switch and
 * refresh of read-only permission state after a confirmed reassignment.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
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
const gm = makeUser("Round46GM00000001", { isGM: true, name: "GM" });
const owner = makeUser("Round46Owner00001", { name: "Owner" });
const second = makeUser("Round46Second0001", { name: "Second" });
const env = installFoundry({ user: owner, users: [gm, owner, second], worldId: "round46-world" });
const containers = await makeContainers(env);
foundry.utils.cleanHTML = value => value;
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
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");

let sequence = 0;
const extraUsers = new Map();
const baseGet = game.users.get;
game.users.get = id => extraUsers.get(id) ?? baseGet(id);
function freshUser(label) {
  sequence += 1;
  const user = makeUser(`Round46User${String(sequence).padStart(8, "0")}`, { name: `${label} ${sequence}` });
  extraUsers.set(user.id, user);
  return user;
}

async function createPageFor(user) {
  game.user = user;
  return privateStore.createFor(user);
}

test("a delayed private save acknowledgement cannot overwrite a newer adopted snapshot", async () => {
  const user = freshUser("StaleAck");
  const page = await createPageFor(user);
  const workspace = new PrivateWorkspace();
  workspace.setPage(page);
  const initial = privateStore.read(page);
  initial.layout.labels.first = {
    text: "initial", x: 0, y: 0, size: 14, color: "", stamp: "",
    noteId: "", corner: "top-left"
  };
  await privateStore.save(page, initial, 0);
  workspace.reloadWorkspace();

  const originalSave = privateStore.save;
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  let savedResolve;
  const saved = new Promise(resolve => { savedResolve = resolve; });
  privateStore.save = async (...args) => {
    const result = await originalSave.apply(privateStore, args);
    savedResolve(result);
    await gate;
    return result;
  };
  try {
    const delayed = workspace.persistWorkspace(data => {
      data.layout.labels.first.text = "delayed";
    }, { silent: true, notify: false });
    const written = await saved;
    assert.equal(written.rev, 2);

    // An independent writer advances the same workspace while the first reply is delayed.
    const newer = privateStore.read(page);
    newer.layout.labels.first.text = "newer";
    await originalSave.call(privateStore, page, newer, privateStore.flags(page).rev);
    workspace.reloadWorkspace();
    assert.equal(workspace.workspace.layout.labels.first.text, "newer");

    releaseGate();
    const result = await delayed;
    assert.equal(result.ok, true);
    assert.equal(workspace.workspace.layout.labels.first.text, "newer",
      "the delayed acknowledgement must not regress the newer adopted revision");
    assert.equal(privateStore.read(page).layout.labels.first.text, "newer");
  } finally {
    privateStore.save = originalSave;
  }
});

test("a failed save from a previous page reports no new page revision and leaves the pair intact", async () => {
  const first = freshUser("FirstPage");
  const pageA = await createPageFor(first);
  const other = freshUser("SecondPage");
  const pageB = await createPageFor(other);
  const workspace = new PrivateWorkspace();
  game.user = first;
  workspace.setPage(pageA);

  const originalSave = privateStore.save;
  let startedResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  let releaseReject;
  const rejectGate = new Promise(resolve => { releaseReject = resolve; });
  privateStore.save = async (...args) => {
    if (args[0] === pageA) {
      startedResolve();
      await rejectGate;
      throw new Error("simulated storage failure");
    }
    return originalSave.apply(privateStore, args);
  };
  try {
    const pending = workspace.persistWorkspace(data => {
      data.layout.labels.pending = {
        text: "pending", x: 0, y: 0, size: 14, color: "", stamp: "",
        noteId: "", corner: "top-left"
      };
    }, { notify: false });
    await started;
    workspace.setPage(pageB);
    const before = structuredClone(workspace.workspace);
    releaseReject();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.reason, "pageChanged",
      "an old page failure must not inspect or report the newly selected page");
    assert.equal(result.rev, null);
    assert.equal(workspace.page.id, pageB.id);
    assert.deepEqual(workspace.workspace, before, "the new page snapshot is untouched");
  } finally {
    privateStore.save = originalSave;
  }
});

test("reload refreshes the mounted canvas read-only state after reassignment", async () => {
  const user = freshUser("Reassigned");
  const recipient = freshUser("Recipient");
  const page = await createPageFor(user);
  const workspace = new PrivateWorkspace();
  workspace.setPage(page);
  workspace.canvas.readOnly = false;
  try {
    game.user = gm;
    await privateStore.detach(page);
    await privateStore.assign(page, recipient.id);
    await privateStore.accept(page, recipient.id);
    game.user = user;
    assert.equal(workspace.reloadWorkspace(), true);
    assert.equal(workspace.page.id, page.id);
    assert.equal(workspace.canvas.readOnly, true,
      "a reassigned workspace is refreshed as read-only");
  } finally {
    game.user = user;
  }
});

test("removing the active page clears canvas workspace state without a write", async () => {
  const user = freshUser("Removed");
  const page = await createPageFor(user);
  const workspace = new PrivateWorkspace();
  workspace.setPage(page);
  workspace.selectedNoteId = "note";
  workspace.canvas.selection.setPrimaryNote("note");
  workspace.canvas.visualBoards.selectedId = "board";
  workspace.canvas.hasCentered = true;
  workspace.canvas.viewUserInitiated = true;
  workspace.canvas.view = { x: 40, y: 50, k: 1.5 };
  const before = JSON.stringify(privateStore.read(page));
  assert.equal(workspace.handlePageRemoved(page.id), true);
  assert.equal(workspace.page, null);
  assert.equal(workspace.workspace, null);
  assert.equal(workspace.selectedNoteId, null);
  assert.equal(workspace.canvas.visualBoards.selectedId, null);
  assert.equal(workspace.canvas.hasCentered, false);
  assert.equal(workspace.canvas.viewUserInitiated, false);
  assert.deepEqual(workspace.canvas.view, { x: 0, y: 0, k: 1 });
  assert.equal(JSON.stringify(privateStore.read(page)), before, "cleanup writes nothing");
});
