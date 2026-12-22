import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const gm = makeUser("GMuser0000000001", { isGM: true, name: "GM" });
const first = makeUser("Player000000001", { name: "First" });
const second = makeUser("Player000000002", { name: "Second" });
const third = makeUser("Player000000003", { name: "Third" });
const env = installFoundry({ user: gm, users: [gm, first, second, third] });
const containers = await makeContainers(env);
const {
  privateStore, emptyWorkspace, inspectWorkspace, normalizeWorkspace,
  WORKSPACE_FORMAT, NOTE_SCHEMA_VERSION, PrivateIncompatibleFormat, MAX_ACCEPTED_TRANSFERS
} = await import("../scripts/store/private-store.mjs");
const { buildPrivateTransfer } = await import("../scripts/private-transfer.mjs");
const { t } = await import("../scripts/i18n.mjs");
const { getLayout } = await import("../scripts/layouts/registry.mjs");
const { originFromBox } = await import("../scripts/sizing/geometry.mjs");

let sequence = 0;
const extraUsers = new Map();
const baseGetUser = game.users.get;
// The fake Foundry user directory is deliberately small. Register test users for the few store
// paths that resolve a recipient through game.users.get without changing production behaviour.
game.users.get = id => extraUsers.get(id) ?? baseGetUser(id);
function freshUser(label = "User") {
  sequence += 1;
  const user = makeUser(`PrivateUser${String(sequence).padStart(8, "0")}`, { name: `${label} ${sequence}` });
  extraUsers.set(user.id, user);
  return user;
}

async function freshPage(user = freshUser()) {
  return privateStore.createFor(user);
}

function addNote(workspace, body, { layout = "plain", x = 0, y = 0 } = {}) {
  const { note, card } = makeNoteOnTestBoard(privateStore, {
    body, layout, x, y, cards: workspace.layout.cards, notes: workspace.notes
  });
  workspace.notes[note.id] = note;
  workspace.layout.cards[note.id] = card;
  return { note, card };
}

test("creates one active owned workspace per profile", async () => {
  const user = freshUser("Owner");
  const page = await privateStore.createFor(user);
  assert.equal(page.type, "text");
  assert.equal(privateStore.findActive(user.id)?.id, page.id);
  assert.equal(privateStore.flags(page).state, "active");
  assert.equal(privateStore.flags(page).ownerUserId, user.id);
  assert.equal(page.ownership[user.id], CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER);
  assert.equal(privateStore.read(page).layout.subBoards.default.name, "Board 1");
  assert.equal(privateStore.flags(page).rev, 0);
  assert.equal((await privateStore.createFor(user)).id, page.id, "no duplicate workspace");
});

test("workspace names are unique and assign/accept preserves the owner permission path", async () => {
  const owner = freshUser("Owner");
  const recipient = freshUser("Recipient");
  const page = await privateStore.createFor(owner);
  const other = await privateStore.createFor(recipient);
  const previousUser = game.user;
  try {
    game.user = owner;
    await privateStore.rename(page, "Field notes");
    assert.equal(page.name, "Field notes");
    await assert.rejects(privateStore.rename(page, ""), /empty/);

    game.user = recipient;
    await assert.rejects(privateStore.rename(other, "field notes"), /already/);
    game.user = gm;
    await assert.rejects(privateStore.rename(page, "GM hijack"), /assigned|renamed/i,
      "GM cannot rename an assigned player desk");
  } finally {
    game.user = previousUser;
  }
  await privateStore.detach(page);
  assert.equal(privateStore.findActive(owner.id), null);

  const next = freshUser("Next");
  await privateStore.assign(page, next.id);
  assert.equal(privateStore.findPending(next.id)?.id, page.id);
  await privateStore.accept(page, next.id);
  assert.equal(privateStore.findActive(next.id)?.id, page.id);
  assert.equal(page.ownership[next.id], CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER);
  assert.equal(page.ownership[owner.id], undefined,
    "the previous owner loses document ownership after reassignment");
});

test("a removed owner's workspace is kept and becomes orphaned", async () => {
  const user = freshUser("Orphan");
  const page = await privateStore.createFor(user);
  assert.equal(await privateStore.orphanUser(user.id), 1);
  assert.equal(privateStore.flags(page).state, "orphaned");
  assert.equal(privateStore.flags(page).ownerUserId, null);
  assert.ok(privateStore.findById(page.id), "workspace data is not deleted");
});

test("save is a workspace rev CAS and never invents or migrates notes", async () => {
  const page = await freshPage();
  const workspace = privateStore.read(page);
  const { note } = addNote(workspace, "# Field\n\nText");
  const saved = await privateStore.save(page, workspace, 0);
  assert.equal(saved.rev, 1);
  assert.equal(privateStore.read(page).notes[note.id].body, "# Field\n\nText");
  await assert.rejects(privateStore.save(page, workspace, 0), /another session/);
});

test("older private formats are rejected without writing or showing empty v2 notes", async () => {
  const page = await freshPage();
  const legacy = {
    format: 2,
    notes: {
      old: {
        id: "old", schemaVersion: 1, title: "Old",
        blocks: [{ blockId: "b", text: "legacy body" }]
      }
    },
    layout: { cards: { old: { x: 0, y: 0, width: 200, height: 90 } }, labels: {}, viewport: null },
    trash: []
  };
  const raw = JSON.stringify(legacy);
  privateStore.flags(page).workspace = raw;
  const storedBefore = privateStore.flags(page).workspace;

  const status = inspectWorkspace(page);
  assert.equal(status.ok, false);
  assert.equal(status.reason, "legacy-format");
  assert.equal(status.workspace, null);
  assert.throws(() => privateStore.read(page), PrivateIncompatibleFormat);
  assert.throws(() => normalizeWorkspace(legacy), PrivateIncompatibleFormat);
  assert.equal(privateStore.flags(page).workspace, storedBefore, "inspection never rewrites old data");
  assert.equal(privateStore.flags(page).rev, 0);
});

test("makeNote builds the v2 note/view and a rotated auto-size origin", () => {
  const { note, card } = makeNoteOnTestBoard(privateStore, {
    body: "# A title", layout: "profile", x: 40, y: 50, cards: {}
  });
  assert.equal(note.schemaVersion, NOTE_SCHEMA_VERSION);
  assert.equal(note.layout, "profile");
  assert.equal(note.body, "# A title");
  assert.equal(note.revision, 0);
  for (const removed of [
    "title", "kind", "style", "presentation", "targetHeading", "label", "image",
    "blocks", "contributions", "editCount", "hint", "formerNames", "actorRef"
  ]) {
    assert.equal(Object.hasOwn(note, removed), false, `note must not carry ${removed}`);
  }
  assert.deepEqual(card.sizing, { mode: "auto", width: null, minHeight: null });
  const definition = getLayout("profile");
  const box = {
    x: card.x, y: card.y, w: definition.widths[0], h: definition.minHeight,
    rotation: card.rotation
  };
  assert.deepEqual(card.autoSizeOrigin, originFromBox(box, card.rotation),
    "tilted cards seed the rotated main-pin origin, not origin.y === card.y");
  assert.equal(card.x, 40);
  assert.equal(card.y, 50);

  const page = privateStore.findActive(first.id) ?? null;
  const view = privateStore.noteView(page, note);
  assert.equal(view.name, "A title");
  assert.equal(view.system.body, "# A title");
  assert.equal(view.system.schemaVersion, 2);
  for (const removed of ["title", "kind", "style", "secret", "label", "presentation", "blocks"]) {
    assert.equal(Object.hasOwn(view.system, removed), false);
  }
});

test("derived labels use the v2 body and never an internal page name", async () => {
  const page = await freshPage();
  const workspace = privateStore.read(page);
  const titled = addNote(workspace, "# Visible title\n\nBody").note;
  const plain = addNote(workspace, "Just the body").note;
  const empty = addNote(workspace, "").note;
  const image = addNote(workspace, "![alt](worlds/pic.webp)").note;
  await privateStore.save(page, workspace, 0);
  const read = privateStore.read(page);
  assert.equal(privateStore.noteView(page, read.notes[titled.id]).name, "Visible title");
  assert.equal(privateStore.noteView(page, read.notes[plain.id]).name, "Just the body");
  assert.equal(privateStore.noteView(page, read.notes[empty.id]).name, t("JN.Search.EmptyNote"));
  assert.equal(privateStore.noteView(page, read.notes[image.id]).name, t("JN.Search.ImageNote"));
});

test("v2 links, anchors, pins and sizing survive a workspace roundtrip", async () => {
  const page = await freshPage();
  const workspace = privateStore.read(page);
  const { note, card } = addNote(workspace, "# Roundtrip\n\nBody");
  const target = addNote(workspace, "# Target", { x: 400, y: 0 }).note;
  note.links = [{
    id: "link", targetId: target.id, label: "thread", direction: "one",
    color: "link1", lineStyle: "dashed", sourceAnchorId: "main",
    sourcePinRef: "", targetPinRef: "", routeAnchors: [{ noteId: target.id, anchorId: "main" }],
    material: "double", thickness: 3, slack: 0.1, pattern: "alternating",
    ends: "loose", secondaryColor: "link2",
    sourceSide: "right", targetSide: "left",
    sourcePoint: { x: 1, y: 0.5 }, targetPoint: { x: 0, y: 0.5 }
  }];
  card.anchors.minor = { kind: "minor", x: 0.2, y: 0.3, createdBy: gm.id };
  card.sizing = { mode: "manual", width: 320, minHeight: 240 };
  card.autoSizeOrigin = { x: 100, y: 0 };
  workspace.layout.pins.free = { noteId: "", x: 700, y: 300, isDefault: false };
  workspace.layout.pinLinks.plink = { source: `n:${note.id}:main`, target: "p:free" };
  await privateStore.save(page, workspace, 0);

  const read = privateStore.read(page);
  const link = read.notes[note.id].links[0];
  assert.equal(link.targetId, target.id);
  assert.equal(link.material, "double");
  assert.deepEqual(link.routeAnchors, [{ noteId: target.id, anchorId: "main" }]);
  assert.deepEqual(read.layout.cards[note.id].sizing, { mode: "manual", width: 320, minHeight: 240 });
  assert.deepEqual(read.layout.cards[note.id].anchors.minor,
    { kind: "minor", x: 0.2, y: 0.3, createdBy: gm.id });
  assert.deepEqual(read.layout.pins.free, { noteId: "", x: 700, y: 300, isDefault: false });
  assert.ok(read.layout.pinLinks.plink);
  assert.deepEqual(normalizeWorkspace(read), read, "normalization is idempotent");
});

test("private transfer inbox stores v2 copies and acceptance never touches shared stores", async () => {
  const sender = freshUser("Sender");
  const recipient = freshUser("Recipient");
  const senderPage = await privateStore.createFor(sender);
  const workspace = privateStore.read(senderPage);
  const { note } = addNote(workspace, "# Copy me\n\nSource body");
  await privateStore.save(senderPage, workspace, 0);

  const transfer = buildPrivateTransfer(privateStore.read(senderPage), [note.id], {
    fromUserId: sender.id, toUserId: recipient.id
  });
  assert.equal(transfer.transferVersion, 2);
  transfer.id = foundry.utils.randomID();
  await privateStore.addTransfer(transfer);
  assert.equal(privateStore.pendingTransfers(recipient.id).length, 1);

  const accepted = await privateStore.acceptTransfer(transfer.id, recipient.id);
  assert.equal(accepted.count, 1);
  const recipientPage = privateStore.findActive(recipient.id);
  assert.ok(recipientPage);
  const recipientWorkspace = privateStore.read(recipientPage);
  const copied = Object.values(recipientWorkspace.notes)[0];
  assert.notEqual(copied.id, note.id, "copy gets a fresh id");
  assert.equal(copied.body, "# Copy me\n\nSource body");
  assert.equal(copied.revision, 0);
  assert.equal(privateStore.read(senderPage).notes[note.id].body, "# Copy me\n\nSource body",
    "the source note remains");
  assert.equal(privateStore.transfer(transfer.id), null);
  assert.equal(privateStore.acceptedTransfers(recipientPage).includes(transfer.id), true);

  const historyPage = containers.history.pages.get(containers.ids.historyPage);
  const activityPage = containers.shared.pages.get(containers.ids.activityPage);
  assert.deepEqual(historyPage.system.snapshots, {});
  assert.deepEqual(activityPage.system.activity, {});
});

test("pending transfers expire, enforce the per-sender cap and are pruned with a removed user", async () => {
  const sender = freshUser("Bulk sender");
  const recipient = freshUser("Bulk recipient");
  const senderPage = await privateStore.createFor(sender);
  const workspace = privateStore.read(senderPage);
  const { note } = addNote(workspace, "# Bulk");
  await privateStore.save(senderPage, workspace, 0);

  const base = buildPrivateTransfer(privateStore.read(senderPage), [note.id], {
    fromUserId: sender.id, toUserId: recipient.id
  });
  for (let index = 0; index < 5; index += 1) {
    await privateStore.addTransfer({ ...foundry.utils.deepClone(base), id: `bulk-${index}`,
      createdAt: Date.now() + index });
  }
  await assert.rejects(
    privateStore.addTransfer({ ...foundry.utils.deepClone(base), id: "bulk-over" }),
    /too many|full/i
  );

  await privateStore.pruneTransfersForUser(sender.id);
  assert.equal(privateStore.pendingTransfers(recipient.id).length, 0);
});

test("private store never writes shared history, activity or a shared note page", async () => {
  const before = {
    history: structuredClone(containers.history.pages.get(containers.ids.historyPage).system),
    activity: structuredClone(containers.shared.pages.get(containers.ids.activityPage).system),
    sharedPages: containers.shared.pages.size
  };
  const page = await freshPage();
  const workspace = privateStore.read(page);
  addNote(workspace, "# Private only");
  await privateStore.save(page, workspace, 0);
  assert.deepEqual(containers.history.pages.get(containers.ids.historyPage).system, before.history);
  assert.deepEqual(containers.shared.pages.get(containers.ids.activityPage).system, before.activity);
  assert.equal(containers.shared.pages.size, before.sharedPages);
});

test("a stale player workspace cannot save after detach or reassignment", async () => {
  const original = game.user;
  const owner = freshUser("Save owner");
  const next = freshUser("Save next");
  const page = await privateStore.createFor(owner);
  const workspace = privateStore.read(page);
  addNote(workspace, "# Owned");
  try {
    game.user = owner;
    const saved = await privateStore.save(page, workspace, 0, { origin: "client" });
    assert.equal(saved.rev, 1);
    const stale = privateStore.read(page);

    game.user = gm;
    await privateStore.detach(page);
    game.user = owner;
    await assert.rejects(privateStore.save(page, stale, 1, { origin: "client" }), /no longer assigned|permission/,
      "the former owner cannot save from a stale workspace after detach");

    game.user = gm;
    await privateStore.assign(page, next.id);
    await privateStore.accept(page, next.id);
    const nextWorkspace = privateStore.read(page);
    game.user = next;
    assert.equal((await privateStore.save(page, nextWorkspace, privateStore.flags(page).rev, { origin: "client" })).rev,
      privateStore.flags(page).rev, "the new owner can save");
    game.user = owner;
    await assert.rejects(privateStore.save(page, stale, privateStore.flags(page).rev, { origin: "client" }),
      /no longer assigned|permission/,
      "the previous owner stays locked out after reassignment");
  } finally {
    game.user = original;
  }
});

test("an active owner flag without document ownership cannot save", async () => {
  const original = game.user;
  const owner = freshUser("Flag only");
  const page = await privateStore.createFor(owner);
  const workspace = privateStore.read(page);
  try {
    game.user = owner;
    page.ownership[owner.id] = CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE;
    await assert.rejects(privateStore.save(page, workspace, 0, { origin: "client" }), /permission/);
  } finally {
    game.user = original;
  }
});

test("inconsistent assignment flags cannot route a transfer into the wrong workspace", async () => {
  const recipient = freshUser("Route recipient");
  const intruder = freshUser("Route intruder");
  const page = await privateStore.createFor(recipient);
  // Flags still name the recipient, but document ownership belongs to someone else. The
  // destination resolver must reject it instead of importing into a journal the recipient
  // cannot read.
  page.ownership = {
    default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE,
    [intruder.id]: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER
  };
  assert.throws(() => privateStore.activeFor(recipient.id), /inconsistent/i);

  const other = freshUser("Route pending");
  const pendingRecipient = freshUser("Route pending recipient");
  const pending = await privateStore.createFor(other);
  await privateStore.detach(pending);
  await privateStore.assign(pending, pendingRecipient.id);
  // A half-accepted offer must not also name an active owner.
  privateStore.flags(pending).ownerUserId = other.id;
  assert.throws(() => privateStore.pendingFor(pendingRecipient.id), /inconsistent|not/i);
});

test("expired offers can be removed and swept without a new transfer", async () => {
  const { TRANSFER_TTL_MS } = await import("../scripts/store/private-store.mjs");
  const sender = freshUser("Expiry sender");
  const recipient = freshUser("Expiry recipient");
  const senderPage = await privateStore.createFor(sender);
  const workspace = privateStore.read(senderPage);
  const { note } = addNote(workspace, "# Expire me");
  await privateStore.save(senderPage, workspace, 0);
  const base = buildPrivateTransfer(privateStore.read(senderPage), [note.id], {
    fromUserId: sender.id, toUserId: recipient.id
  });

  await privateStore.addTransfer({ ...foundry.utils.deepClone(base), id: "expired-remove" });
  await privateStore.addTransfer({ ...foundry.utils.deepClone(base), id: "expired-sweep" });
  const old = Date.now() - TRANSFER_TTL_MS - 1;
  privateStore.rawTransfers()["expired-remove"].createdAt = old;
  privateStore.rawTransfers()["expired-sweep"].createdAt = old;
  assert.equal(privateStore.transfers()["expired-remove"], undefined,
    "the UI view keeps hiding expired offers");
  assert.ok(privateStore.rawTransfers()["expired-remove"], "the stored record remains until removed");

  assert.equal(await privateStore.removeTransfer("expired-remove"), true);
  assert.equal(privateStore.rawTransfers()["expired-remove"], undefined,
    "removal operates on the stored (expired) record");
  assert.equal(await privateStore.expireTransfers(), 1);
  assert.equal(privateStore.rawTransfers()["expired-sweep"], undefined,
    "the authority sweep drops expired flags without a new transfer");
});

test("user cleanup continues after one workspace update fails and reports the failures", async () => {
  const removed = freshUser("Partial removed");
  const other = freshUser("Partial other");
  const recipient = freshUser("Partial recipient");
  const first = await privateStore.createFor(removed);
  const second = await privateStore.createFor(other);
  privateStore.flags(second).ownerUserId = removed.id;
  privateStore.flags(second).state = "active";

  const workspace = privateStore.read(first);
  const { note } = addNote(workspace, "# Partial");
  await privateStore.save(first, workspace, 0);
  const packed = buildPrivateTransfer(privateStore.read(first), [note.id], {
    fromUserId: removed.id, toUserId: recipient.id
  });
  await privateStore.addTransfer({ id: "partial-transfer", ...packed });

  const original = first.update;
  first.update = async () => { throw new Error("workspace update failed"); };
  let error;
  try {
    await privateStore.orphanUser(removed.id).catch(caught => { error = caught; });
  } finally {
    first.update = original;
  }
  assert.ok(error, "the partial cleanup is reported");
  assert.equal(error.failures.some(entry => entry.pageId === first.id && entry.stage === "workspace"),
    true);
  assert.equal(privateStore.flags(second).state, "orphaned",
    "the later page is still orphaned after an earlier failure");
  assert.equal(privateStore.rawTransfers()["partial-transfer"], undefined,
    "offer cleanup is attempted separately");
});

test("acceptance survives an offer-removal failure and never reimports a deleted copy", async () => {
  const sender = freshUser("Retry sender");
  const recipient = freshUser("Retry recipient");
  const senderPage = await privateStore.createFor(sender);
  const source = privateStore.read(senderPage);
  const { note } = addNote(source, "# Retry me");
  await privateStore.save(senderPage, source, 0);
  const packed = buildPrivateTransfer(privateStore.read(senderPage), [note.id], {
    fromUserId: sender.id, toUserId: recipient.id
  });
  const transferId = "retry-remove-failure";
  await privateStore.addTransfer({ id: transferId, ...packed });

  const originalRemove = privateStore.removeTransfer;
  let failOnce = true;
  privateStore.removeTransfer = async id => {
    if (failOnce) { failOnce = false; throw new Error("offer removal failed"); }
    return originalRemove.call(privateStore, id);
  };
  try {
    await assert.rejects(privateStore.acceptTransfer(transferId, recipient.id),
      /remove|failed/i);
  } finally {
    privateStore.removeTransfer = originalRemove;
  }
  const recipientPage = privateStore.findActive(recipient.id);
  const importedIds = Object.keys(privateStore.read(recipientPage).notes);
  assert.equal(importedIds.length, 1);
  assert.ok(privateStore.transfer(transferId), "the offer remains after a removal failure");

  for (let index = 0; index < MAX_ACCEPTED_TRANSFERS; index++) {
    await privateStore.saveAccepted(recipientPage, privateStore.read(recipientPage),
      privateStore.flags(recipientPage).rev, `later-receipt-${index}`);
  }
  assert.ok(privateStore.acceptedTransfers(recipientPage).includes(transferId),
    "a receipt still referenced by an offer survives rollover");

  const retry = await privateStore.acceptTransfer(transferId, recipient.id);
  assert.equal(retry.alreadyAccepted, true);
  assert.equal(privateStore.transfer(transferId), null);
  assert.equal(Object.keys(privateStore.read(recipientPage).notes).length, 1);

  // Simulate a duplicate pending record (for example another client failed to remove it) after
  // the user deliberately trashes the imported note. Receipts must win over note presence.
  await privateStore.container().update({
    [`flags.fvtt-journalinator.transfers.${transferId}`]: { id: transferId, ...packed }
  });
  const current = privateStore.read(recipientPage);
  const deleted = current.notes[importedIds[0]];
  current.trash.unshift({ note: deleted, card: current.layout.cards[deleted.id], deletedAt: Date.now() });
  delete current.notes[deleted.id];
  delete current.layout.cards[deleted.id];
  await privateStore.save(recipientPage, current, privateStore.flags(recipientPage).rev);
  const last = await privateStore.acceptTransfer(transferId, recipient.id);
  assert.equal(last.alreadyAccepted, true);
  assert.equal(Object.keys(privateStore.read(recipientPage).notes).length, 0,
    "a deliberate trash is not undone by re-importing the whole offer");
  assert.equal(privateStore.transfer(transferId), null);
});

test("GM-serialized private saves reject the second same-revision writer explicitly", async () => {
  const { handlePrivateSave } = await import("../scripts/socket/handlers/private.mjs");
  const original = game.user;
  const writer = freshUser("Save writer");
  const intruder = freshUser("Save intruder");
  const page = await privateStore.createFor(writer);
  const first = privateStore.read(page);
  addNote(first, "# First writer");
  const second = foundry.utils.deepClone(first);
  addNote(second, "# Second writer");
  try {
    game.user = gm;
    const applied = await handlePrivateSave({
      type: "privateSave", pageId: page.id, expectedRev: 0,
      workspace: JSON.stringify(first)
    }, writer.id);
    assert.equal(applied.type, "privateSaveApplied");
    assert.equal(applied.workspaceRev, 1);

    const stale = await handlePrivateSave({
      type: "privateSave", pageId: page.id, expectedRev: 0,
      workspace: JSON.stringify(second)
    }, writer.id);
    assert.equal(stale.type, "privateSaveRejected");
    assert.equal(stale.reason, "staleRevision");
    assert.equal(stale.workspaceRev, 1);
    assert.match(privateStore.read(page).notes[Object.keys(privateStore.read(page).notes)[0]].body,
      /First writer/, "the accepted change is not overwritten");

    const denied = await handlePrivateSave({
      type: "privateSave", pageId: page.id, expectedRev: 1, workspace: JSON.stringify(second)
    }, intruder.id);
    assert.equal(denied.type, "privateSaveRejected");
    assert.equal(denied.reason, "active");
  } finally {
    game.user = original;
  }
});

test("player workspace saves route through the GM transport when one is installed", async () => {
  const { setPrivateSaveTransport } = await import("../scripts/store/private-store.mjs");
  const original = game.user;
  const writer = freshUser("Routed writer");
  const page = await privateStore.createFor(writer);
  const workspace = privateStore.read(page);
  addNote(workspace, "# Routed");
  const calls = [];
  setPrivateSaveTransport(async payload => {
    calls.push(payload);
    return { workspace: payload.workspace, rev: 7 };
  });
  try {
    game.user = writer;
    const saved = await privateStore.save(page, workspace, 0, { origin: "client" });
    assert.equal(calls.length, 1, "the player does not write the page directly");
    assert.equal(calls[0].page.id, page.id);
    assert.equal(saved.rev, 7);
    const { privateCanvasHistory } = await import("../scripts/store/private-store/canvas-history.mjs");
    assert.equal(privateCanvasHistory(page).state().canUndo, true, "the owner records the confirmed edit");
    assert.equal(privateStore.flags(page).rev, 0, "the fake GM transport owns the write");
  } finally {
    setPrivateSaveTransport(null);
    game.user = original;
  }
});


test("a queued GM-mediated player save rechecks ownership at execution time", async () => {
  const { handlePrivateSave } = await import("../scripts/socket/handlers/private.mjs");
  const player = freshUser("Queued owner");
  const page = await privateStore.createFor(player);
  const workspace = privateStore.read(page);
  let start, unblock;
  const started = new Promise(resolve => { start = resolve; });
  const gate = new Promise(resolve => { unblock = resolve; });
  const update = page.update.bind(page);
  let first = true;
  page.update = async (changes, options) => {
    if (first && Object.keys(changes).some(key => key.endsWith(".workspace"))) {
      first = false;
      start();
      await gate;
      throw new Error("Intentional write failure");
    }
    return update(changes, options);
  };
  try {
    const blocker = assert.rejects(privateStore.save(page, workspace, 0), /Intentional write failure/);
    await started;
    const pending = handlePrivateSave({ type: "privateSave", pageId: page.id, expectedRev: 0,
      workspace: JSON.stringify(workspace) }, player.id);
    // Model an authoritative page update arriving from another browser profile.
    await page.update({
      "flags.fvtt-journalinator.private.ownerUserId": null,
      "flags.fvtt-journalinator.private.state": "orphaned"
    });
    await page.update({ ownership: { default: 0 } }, { recursive: false });
    unblock();
    await blocker;
    assert.equal((await pending).type, "privateSaveRejected");
    assert.equal(privateStore.flags(page).rev, 0);
  } finally {
    unblock();
    page.update = update;
  }
});

test("pending flags and absence of an owner do not authorize an invitation on their own", async () => {
  const owner = freshUser("Former owner");
  const receiver = freshUser("Recipient of a real invite");
  const page = await privateStore.createFor(owner);
  await privateStore.detach(page);
  await privateStore.initializePendingAssignments();
  await page.update({
    "flags.fvtt-journalinator.private.state": "pending",
    "flags.fvtt-journalinator.private.pendingOwnerUserId": receiver.id
  });
  assert.throws(() => privateStore.pendingFor(receiver.id), /inconsistent/i);
  await privateStore.assign(page, receiver.id);
  assert.equal(privateStore.pendingFor(receiver.id)?.id, page.id);
  await privateStore.accept(page, receiver.id);
  assert.equal(privateStore.activeFor(receiver.id)?.id, page.id);
  assert.equal(privateStore.pendingAssignments().entries[page.id], undefined);
});

test("an interrupted accept after its ownership grant can be retried by the invitee", async () => {
  const owner = freshUser("Partial accept owner");
  const receiver = freshUser("Partial accept receiver");
  const page = await privateStore.createFor(owner);
  await privateStore.detach(page);
  await privateStore.initializePendingAssignments();
  await privateStore.assign(page, receiver.id);
  // Simulate the failure point between granting OWNER and activating the page flags:
  // the transfer consumed the assignment entry but the page is still pending.
  await page.update({ ownership: { default: 0, [receiver.id]: 3 } }, { recursive: false });
  await privateStore.container().update({
    [`flags.fvtt-journalinator.pendingAssignments.entries.-=${page.id}`]: null
  });
  assert.equal(privateStore.pendingFor(receiver.id)?.id, page.id);
  await privateStore.accept(page, receiver.id);
  assert.equal(privateStore.activeFor(receiver.id)?.id, page.id);
  assert.equal(privateStore.pendingAssignments().entries[page.id], undefined);
});

test("an offline save rejects a stale local workspace after reading the server revision", async () => {
  const player = freshUser("Offline owner");
  const page = await privateStore.createFor(player);
  const local = privateStore.read(page);
  const other = await privateStore.createFor(freshUser("Other workspace"));
  const latest = {
    id: page.id, ownership: page.ownership,
    flags: structuredClone(page.flags)
  };
  latest.flags["fvtt-journalinator"].private.rev = 1;
  const documentClass = page.constructor;
  const originalDatabase = documentClass.database;
  const originalUser = game.user;
  const priorGMActive = gm.active;
  documentClass.database = { get: async () => [other, latest] };
  try {
    game.user = player;
    gm.active = false;
    await assert.rejects(privateStore.save(page, local, 0, { origin: "client" }), /another tab/i);
    assert.equal(privateStore.flags(page).rev, 0, "the stale local snapshot was never written");
  } finally {
    gm.active = priorGMActive;
    game.user = originalUser;
    if (originalDatabase) documentClass.database = originalDatabase;
    else delete documentClass.database;
  }
});

test('simultaneous private opens create one default board', async () => {
  const user = freshUser('Concurrent board');
  const pages = await Promise.all([privateStore.createFor(user), privateStore.createFor(user), privateStore.createFor(user)]);
  assert.ok(pages.every(page => page.id === pages[0].id));
  const workspace = privateStore.read(pages[0]);
  assert.deepEqual(Object.keys(workspace.layout.subBoards), ['default']);
});

test('intentional last-board removal remains empty on a later private open',async()=>{
  const user=freshUser('Empty desk');
  const page=await privateStore.createFor(user);
  const workspace=privateStore.read(page);
  delete workspace.layout.subBoards.default;
  await privateStore.save(page,workspace,privateStore.flags(page).rev);
  assert.equal((await privateStore.createFor(user)).id,page.id);
  assert.deepEqual(privateStore.read(page).layout.subBoards,{});
});

test('16-character owner can reopen after detach and reassignment without touching prior pages',async()=>{
  const owner=makeUser('OwnerA0000000001',{name:'Original'});
  const recipient=makeUser('OwnerB0000000001',{name:'Recipient'});
  extraUsers.set(owner.id,owner);extraUsers.set(recipient.id,recipient);
  const firstPage=await privateStore.createFor(owner);
  assert.equal(firstPage.id,owner.id);
  const firstSnapshot=privateStore.read(firstPage);
  await privateStore.detach(firstPage);
  const secondPage=await privateStore.createFor(owner);
  assert.notEqual(secondPage.id,firstPage.id);
  assert.equal(privateStore.state(firstPage),'orphaned');
  assert.deepEqual(privateStore.read(firstPage),firstSnapshot);
  await privateStore.detach(secondPage);
  await privateStore.assign(firstPage,recipient.id);
  await privateStore.accept(firstPage,recipient.id);
  const thirdPage=await privateStore.createFor(owner);
  assert.notEqual(thirdPage.id,firstPage.id);
  assert.notEqual(thirdPage.id,secondPage.id);
  assert.equal((await privateStore.createFor(owner)).id,thirdPage.id);
  assert.equal(privateStore.ownerId(firstPage),recipient.id);
  assert.deepEqual(privateStore.read(firstPage),firstSnapshot);
});

test('private board management follows the current owner after reassignment',async()=>{
  const owner=makeUser('OwnerC0000000001',{name:'Former owner'});
  const recipient=makeUser('OwnerD0000000001',{name:'Current owner'});
  extraUsers.set(owner.id,owner);extraUsers.set(recipient.id,recipient);
  const page=await privateStore.createFor(owner);
  await privateStore.detach(page);
  await privateStore.assign(page,recipient.id);
  await privateStore.accept(page,recipient.id);
  const {visualBoardAction}=await import('../scripts/app/private-workspace/visual-boards.mjs');
  const ws={page,workspace:privateStore.read(page),writeTail:Promise.resolve(),
    persistWorkspace:async mutator=>{
      const status=privateStore.inspectWorkspace(page);
      if(mutator(status.workspace)===false) return {ok:false};
      const saved=await privateStore.save(page,status.workspace,status.rev,{origin:'client'});
      ws.workspace=saved.workspace;return {ok:true};
    }};
  const previous=game.user;
  try {
    game.user=owner;
    assert.equal(await visualBoardAction(ws,{action:'rename',id:'default',name:'Old owner'}),false);
    game.user=recipient;
    assert.equal(await visualBoardAction(ws,{action:'rename',id:'default',name:'New owner'}),true);
    assert.equal(privateStore.read(page).layout.subBoards.default.name,'New owner');
    assert.equal(privateStore.read(page).layout.subBoards.default.createdBy,owner.id);
  } finally {game.user=previous;}
});
