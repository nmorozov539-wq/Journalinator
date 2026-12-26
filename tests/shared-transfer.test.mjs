import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Hooks, JournalEntryPage, installFoundry, makeContainers, makeUser
} from "./fake-foundry.mjs";

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;

const gm = makeUser("SharedGm00000001", { isGM: true, name: "GM" });
const recipient = makeUser("SharedRecipient01", { name: "Recipient" });
const sender = makeUser("SharedSender00001", { name: "Sender" });
const env = installFoundry({ user: gm, users: [gm, recipient, sender] });
const containers = await makeContainers(env);
const socket = await import("../scripts/socket.mjs");
const { registerSocket, requestWrite } = socket;
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
const { readDirectOutbox } = await import("../scripts/store/private-store/direct-transfers.mjs");
containers.private.ownership = { default: 0 };
await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
assert.equal((await reconcileDirectPermissions()).ok, true);
assert.deepEqual((await privateStore.provisionEligible()).failures, []);
for (const user of [recipient, sender]) {
  const page = privateStore.activeFor(user.id);
  const status = privateStore.inspectWorkspace(page);
  status.workspace.layout.subBoards = structuredClone({
    default: { x: -100, y: -100, width: 3000, height: 2000, name: "Test board" }
  });
  await privateStore.save(page, status.workspace, status.rev);
}
const { handleSharedTransferMessage } =
  await import("../scripts/socket/handlers/transfers.mjs");
const {
  buildSharedTransfer, importPrivateTransfer, MAX_TRANSFER_TEXT
} = await import("../scripts/private-transfer.mjs");
const edit = await import("../scripts/edit-session.mjs");
const activity = await import("../scripts/activity.mjs");
registerSocket();
activity.registerActivityHooks();

const layoutPage = () => containers.shared.pages.get(containers.ids.layoutPage);
const testBoards = { default: { x: -100, y: -100, width: 3000, height: 2000,
  name: 'Test board' } };
layoutPage().system.subBoards = structuredClone(testBoards);
const historyPage = () => containers.history.pages.get(containers.ids.historyPage);
const activityPage = () => containers.shared.pages.get(containers.ids.activityPage);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 1000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await sleep(5);
  }
  return true;
}

function skin(extra = {}) {
  return {
    paper: "amber",
    font: "default",
    torn: false,
    backgroundImage: null,
    tiltSeed: 11,
    ...extra
  };
}

function attachment(extra = {}) {
  return {
    mainPinEnabled: true,
    mainSnapRadius: 24,
    minorSnapRadius: 6,
    pinStyle: "default",
    ...extra
  };
}

function v2Card(x, y, extra = {}) {
  return {
    x,
    y,
    sizing: extra.sizing ?? { mode: "manual", width: 300, minHeight: 150 },
    autoSizeOrigin: extra.autoSizeOrigin ?? { x: x + 150, y },
    rotation: extra.rotation ?? 0,
    ports: extra.ports ?? ["right"],
    anchors: extra.anchors ?? {
      main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id }
    }
  };
}

async function makeSharedNote(body, extra = {}) {
  const page = await JournalEntryPage.create({
    name: `jn-note-${foundry.utils.randomID()}`,
    type: NOTE_TYPE,
    system: {
      schemaVersion: 2,
      body,
      revision: 0,
      layout: extra.layout ?? "plain",
      skin: skin(extra.skin),
      attachment: attachment(extra.attachment),
      links: extra.links ?? [],
      authorId: gm.id,
      createdAt: 10,
      updatedAt: 20,
      deleted: null,
      lastSave: null
    }
  }, { parent: containers.shared });
  await layoutPage().update({
    [`system.cards.${page.id}`]: v2Card(extra.x ?? 0, extra.y ?? 0, extra.card)
  });
  return page;
}

function sharedBody(body) {
  return [...containers.shared.pages.values()].find(page =>
    page.type === NOTE_TYPE && page.system.body === body);
}

function pendingFor(title, userId = recipient.id) {
  return privateStore.pendingTransfers(userId)
    .find(record => record.summary?.titles?.includes(title));
}

function outboxPage(user) {
  const binding = privateStore.provisioningRegistry()[user.id];
  return binding?.outboxPageId
    ? game.journal.get(game.settings.get(MODULE_ID, "containerIds").private)
      ?.pages?.get?.(binding.outboxPageId) ?? null
    : null;
}

function outboxState(user = sender) {
  return readDirectOutbox(outboxPage(user));
}

async function sendDirect(user, message) {
  game.user = user;
  return socket.requestEditReply(message);
}

async function acceptDirect(operationId, user = recipient) {
  game.user = user;
  const item = privateStore.directInbox().find(entry => entry.operationId === operationId);
  assert.ok(item, `offer ${operationId} is visible in the recipient inbox`);
  const accepted = await socket.requestEditReply({
    type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
  });
  assert.equal(accepted.type, "privateTransferApplied", JSON.stringify(accepted));
  return { item, accepted };
}

function warnCount() {
  return env.notifications.filter(entry => entry[0] === "warn").length;
}

test("shared v2 pages pack body/layout/skin/attachment/links and transferable pins", async () => {
  const alpha = await makeSharedNote("# Shared Alpha\n\nVisible body", {
    layout: "profile",
    skin: { paper: "parchment", font: "serif", torn: true, backgroundImage: "worlds/paper.webp" },
    attachment: { pinStyle: "brass" },
    x: 100,
    y: 200,
    card: { sizing: { mode: "manual", width: 300, minHeight: 170 }, rotation: 4 }
  });
  const beta = await makeSharedNote("Shared beta body", { x: 500, y: 200 });
  const outside = await makeSharedNote("Outside body", { x: 900, y: 200 });
  alpha.system.links = [
    {
      id: "shared-internal",
      targetId: beta.id,
      label: "To beta",
      direction: "one",
      routeAnchors: [
        { noteId: beta.id, anchorId: "main" },
        { noteId: outside.id, anchorId: "main" }
      ],
      sourcePinRef: "p:alphaPin",
      targetPinRef: `n:${beta.id}:main`,
      hint: true,
      hidden: true
    },
    {
      id: "shared-external",
      targetId: outside.id,
      label: "External",
      direction: "one"
    }
  ];
  await layoutPage().update({
    "system.labels": {
      alphaLabel: {
        text: "Attached alpha", x: 1, y: 2, size: 16, color: "#c79848",
        stamp: "skull", noteId: alpha.id, corner: "bottom-right"
      },
      freeLabel: { text: "Free label", x: 0, y: 0, size: 14, color: "", stamp: "", noteId: "" },
      outsideLabel: { text: "Outside label", x: 0, y: 0, noteId: outside.id }
    },
    "system.pins": {
      alphaPin: { noteId: alpha.id, x: 0.25, y: 0.75, isDefault: false },
      betaPin: { noteId: beta.id, x: 0.5, y: 0.5, isDefault: false },
      outsidePin: { noteId: outside.id, x: 0.5, y: 0.5, isDefault: false },
      alphaOrphan: { noteId: alpha.id, x: 0.4, y: 0.4, isDefault: false },
      freePin: { noteId: "", x: 30, y: 40, isDefault: false }
    },
    "system.pinLinks": {
      internal: { source: "p:alphaPin", target: "p:betaPin" },
      external: { source: "p:alphaPin", target: "p:outsidePin" },
      orphan: { source: "p:alphaOrphan", target: "p:outsidePin" },
      free: { source: "p:freePin", target: "p:betaPin" }
    }
  });

  const packed = buildSharedTransfer(containers.shared.pages, layoutPage().system,
    [alpha.id, beta.id], { fromUserId: gm.id, toUserId: recipient.id });

  assert.equal(packed.transferVersion, 2);
  assert.deepEqual(packed.summary, {
    count: 2,
    titles: ["Shared Alpha", "Shared beta body"],
    droppedLinks: 1,
    droppedWaypoints: 1
  });
  const packedAlpha = packed.notes.find(entry => entry.note.id === alpha.id);
  assert.deepEqual(Object.keys(packedAlpha.note).sort(), [
    "attachment", "authorId", "body", "createdAt", "id", "layout", "links", "revision",
    "schemaVersion", "skin", "updatedAt"
  ]);
  assert.equal(packedAlpha.note.body, "# Shared Alpha\n\nVisible body");
  assert.equal(packedAlpha.note.layout, "profile");
  assert.equal(packedAlpha.note.skin.paper, "parchment");
  assert.equal(packedAlpha.note.attachment.pinStyle, "brass");
  assert.equal(packedAlpha.note.revision, 0);
  assert.equal(packedAlpha.note.links[0].routeAnchors.length, 2);
  assert.equal(Object.hasOwn(packedAlpha.note.links[0], "hint"), false);
  assert.equal(Object.hasOwn(packedAlpha.note.links[0], "hidden"), false);
  assert.deepEqual(packedAlpha.card.sizing, { mode: "manual", width: 300, minHeight: 170 });
  assert.equal(Object.hasOwn(packedAlpha.card, "width"), false);
  assert.deepEqual(Object.keys(packedAlpha.labels), ["alphaLabel"]);
  assert.deepEqual(Object.keys(packedAlpha.pins), ["alphaPin"]);
  assert.deepEqual(Object.keys(packed.pinLinks), ["internal"]);
  assert.ok(!JSON.stringify(packed).includes("Free label"));
  assert.ok(!JSON.stringify(packed).includes("Outside label"));

  const imported = importPrivateTransfer({
    format: 3,
    notes: {},
    layout: { cards: {}, labels: {}, pins: {}, pinLinks: {}, viewport: null,
      subBoards: structuredClone(testBoards) },
    trash: [],
    history: {}
  }, packed, recipient.id);
  assert.equal(imported.imported.length, 2);
  assert.equal(imported.droppedLinks, 1);
  assert.equal(imported.droppedWaypoints, 1);
  const importedAlpha = imported.workspace.notes[imported.imported[0]];
  assert.equal(importedAlpha.authorId, gm.id, "pasted copies keep the source note author");
  assert.equal(importedAlpha.revision, 0);
  assert.equal(importedAlpha.links.length, 1);
  assert.equal(importedAlpha.links[0].targetId, imported.imported[1]);
  assert.equal(importedAlpha.links[0].routeAnchors.length, 1);
  assert.equal(Object.hasOwn(imported.workspace.layout.cards[imported.imported[0]], "width"), false);
});

test("shared→private send stores a v2 offer and acceptance creates an independent copy", async () => {
  const source = await makeSharedNote("# Copper Job\n\nAsk at the gate.", {
    x: 40, y: 60, card: { sizing: { mode: "manual", width: 260, minHeight: 120 } }
  });
  const before = JSON.stringify(source.system);

  const sent = await sendDirect(sender, {
    type: "sendSharedToPrivate", toUserId: recipient.id, noteIds: [source.id],
    operationId: "CopperDirectOffer1"
  });
  assert.equal(sent.type, "privateTransferApplied");
  assert.equal(sent.action, "sent");
  const offer = outboxState(sender).offers.CopperDirectOffer1;
  assert.ok(offer, "the sender's trusted outbox stores a pending v2 offer");
  assert.equal(offer.transfer.transferVersion, 2);
  assert.equal(offer.transfer.notes[0].note.schemaVersion, 2);
  assert.equal(offer.transfer.notes[0].note.body, "# Copper Job\n\nAsk at the gate.");
  assert.equal(Object.hasOwn(offer.transfer.notes[0].note, "blocks"), false);

  const { accepted } = await acceptDirect("CopperDirectOffer1");
  assert.equal(accepted.count, 1);
  const page = privateStore.findActive(recipient.id);
  const notes = Object.values(privateStore.read(page).notes);
  const copy = notes.find(note => note.body === "# Copper Job\n\nAsk at the gate.");
  assert.ok(copy, "the recipient receives the v2 body");
  assert.equal(copy.schemaVersion, 2);
  assert.equal(copy.revision, 0);
  assert.equal(copy.authorId, gm.id, "sent copies keep the source note author");
  assert.notEqual(copy.id, source.id);
  assert.equal(copy.layout, "plain");
  assert.equal(Object.hasOwn(copy, "blocks"), false);
  assert.equal(Object.hasOwn(copy, "title"), false);
  const card = privateStore.read(page).layout.cards[copy.id];
  assert.deepEqual(card.sizing, { mode: "manual", width: 260, minHeight: 120 });
  assert.equal(Object.hasOwn(card, "width"), false);
  assert.equal(JSON.stringify(source.system), before, "the shared source remains unchanged");
  assert.equal(sharedBody("# Copper Job\n\nAsk at the gate.").id, source.id);
});

test("a shared note sent to your own private canvas imports directly with no pending offer", async () => {
  const source = await makeSharedNote("# Self Copy\n\nOnly the visible line.", {
    x: 0, y: 0
  });
  const pendingBefore = Object.keys(privateStore.transfers()).length;
  const outboxBefore = Object.keys(outboxState(sender).offers).length;

  const selfRequest = { type: "sendSharedToPrivate", operationId: "SharedSelfOffer01",
    toUserId: sender.id, noteIds: [source.id] };
  const selfReply = await sendDirect(sender, selfRequest);
  assert.equal(selfReply.type, "privateTransferApplied");
  assert.equal(Object.keys(privateStore.transfers()).length, pendingBefore,
    "a self-copy is never stored as a pending transfer");
  assert.equal(Object.keys(outboxState(sender).offers).length, outboxBefore,
    "a self-copy never writes a peer offer");
  const page = privateStore.findActive(sender.id);
  const copy = Object.values(privateStore.read(page).notes)
    .find(note => note.body === "# Self Copy\n\nOnly the visible line.");
  assert.ok(copy, "the copy landed in the sender's own private page");
  const noteCount = Object.keys(privateStore.read(page).notes).length;
  await sendDirect(sender, selfRequest);
  assert.equal(Object.keys(privateStore.read(page).notes).length, noteCount,
    "a repeated self-copy acknowledgement does not import twice");
  assert.equal(copy.authorId, gm.id);
  assert.equal(sharedBody("# Self Copy\n\nOnly the visible line.").id, source.id);
});

test("a locked shared source is rejected before any transfer or private write", async () => {
  const source = await makeSharedNote("# Locked Source\n\nDo not copy half an edit.", {
    x: 700, y: 700
  });
  const before = JSON.stringify(source.system);
  const outboxBefore = Object.keys(outboxState(sender).offers).length;
  const recipientPageBefore = privateStore.findActive(recipient.id)?.id ?? null;
  const recipientNotesBefore = recipientPageBefore
    ? Object.keys(privateStore.read(privateStore.findActive(recipient.id)).notes).length : 0;
  const lease = edit.grantLease({
    noteId: source.id,
    userId: recipient.id,
    userName: recipient.name,
    userColor: recipient.color,
    clientSessionId: "locked-source-tab",
    requestId: "locked-source-request",
    revision: 0
  });
  assert.ok(lease.lease);

  let rejected;
  try {
    rejected = await sendDirect(sender, {
      type: "sendSharedToPrivate", toUserId: recipient.id, noteIds: [source.id],
      operationId: "LockedDirectOffer1"
    });
  } finally {
    const current = edit.leaseFor(source.id);
    if (current) edit.releaseLease(current, "test-cleanup");
  }
  assert.equal(rejected.type, "privateTransferRejected");
  assert.equal(rejected.reason, "locked");
  assert.equal(Object.keys(outboxState(sender).offers).length, outboxBefore,
    "no outbox offer was created");
  assert.equal(JSON.stringify(source.system), before, "the locked shared source is untouched");
  assert.equal(privateStore.findActive(recipient.id)?.id ?? null, recipientPageBefore);
  if (recipientPageBefore) {
    assert.equal(Object.keys(privateStore.read(privateStore.findActive(recipient.id)).notes).length,
      recipientNotesBefore, "no private copy was imported");
  }
});

test("shared→private and private→private transfers produce no shared activity", async () => {
  game.user = gm;
  const source = await makeSharedNote("# Quiet Copy\n\nNo shared counters.", { x: 300, y: 700 });
  const activityBefore = JSON.stringify(activityPage().system.activity ?? {});
  const historyBefore = JSON.stringify(historyPage().system);

  const sharedSent = await sendDirect(sender, {
    type: "sendSharedToPrivate", toUserId: recipient.id, noteIds: [source.id],
    operationId: "QuietDirectOffer01"
  });
  assert.equal(sharedSent.type, "privateTransferApplied");
  await acceptDirect("QuietDirectOffer01");

  const senderPage = privateStore.activeFor(sender.id);
  const workspace = privateStore.inspectWorkspace(senderPage);
  const made = privateStore.makeNote({
    body: "# Private Quiet\n\nPrivate body only",
    noteId: "PrivateQuiet01",
    cards: workspace.workspace.layout.cards,
    subBoards: workspace.workspace.layout.subBoards
  });
  workspace.workspace.notes[made.note.id] = made.note;
  workspace.workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(senderPage, workspace.workspace, workspace.rev);
  const privateRequest = {
    type: "sendPrivateTransfer", operationId: "QuietPrivateOffer01",
    toUserId: recipient.id, noteIds: [made.note.id]
  };
  const privateSent = await sendDirect(sender, privateRequest);
  assert.equal(privateSent.type, "privateTransferApplied");
  await acceptDirect("QuietPrivateOffer01");
  const retried = await sendDirect(sender, privateRequest);
  assert.equal(retried.type, "privateTransferApplied");
  game.user = recipient;
  assert.equal(privateStore.directInbox().some(item => item.operationId === "QuietPrivateOffer01"), false,
    "an accepted offer cannot reappear on a late sender retry");

  assert.equal(JSON.stringify(activityPage().system.activity ?? {}), activityBefore,
    "private copies never write shared activity");
  assert.equal(JSON.stringify(historyPage().system), historyBefore,
    "private copies never write shared history");
});

test("private→shared publish attributes the copy to the publisher without shared activity", async () => {
  game.user = sender;
  const senderPage = privateStore.activeFor(sender.id);
  const workspace = privateStore.inspectWorkspace(senderPage).workspace;
  const first = privateStore.makeNote({
    body: "# Publish One\n\nImported alpha body",
    noteId: "PublishNote00001",
    x: 40,
    y: 40,
    cards: workspace.layout.cards, subBoards: workspace.layout.subBoards
  });
  const second = privateStore.makeNote({
    body: "Publish two body",
    noteId: "PublishNote00002",
    x: 400,
    y: 40,
    cards: { ...workspace.layout.cards, [first.note.id]: first.card },
    subBoards: workspace.layout.subBoards
  });
  first.note.links = [{
    id: "publish-internal",
    targetId: second.note.id,
    label: "to two",
    direction: "one",
    routeAnchors: [{ noteId: second.note.id, anchorId: "main" }]
  }];
  workspace.notes[first.note.id] = first.note;
  workspace.notes[second.note.id] = second.note;
  workspace.layout.cards[first.note.id] = first.card;
  workspace.layout.cards[second.note.id] = second.card;
  workspace.layout.labels.publishLabel = {
    text: "Published label", x: 1, y: 2, size: 14, color: "", stamp: "",
    noteId: first.note.id, corner: "bottom-right"
  };
  workspace.history[first.note.id] = [{
    id: "publish-snapshot", at: 1, authorId: sender.id, revision: 0,
    body: "# Publish One\n\nOlder private body"
  }];
  const status = privateStore.inspectWorkspace(senderPage);
  await privateStore.save(senderPage, workspace, status.rev);
  const sourceBefore = JSON.stringify(privateStore.read(senderPage));
  const sharedHistoryBefore = JSON.stringify(historyPage().system);
  const activityBefore = JSON.stringify(activityPage().system.activity ?? {});

  const request = {
    type: "publishPrivateNotes",
    operationId: "PublishDirectRound12B",
    noteIds: [first.note.id, second.note.id]
  };
  const publishedReply = await sendDirect(sender, request);
  assert.equal(publishedReply.type, "publishApplied");
  assert.equal(publishedReply.noteIds.length, 2);
  const publishedIds = [...publishedReply.noteIds];
  const pageCountAfterPublish = containers.shared.pages.size;
  const replayed = await sendDirect(sender, request);
  assert.equal(replayed.type, "publishApplied");
  assert.deepEqual(replayed.noteIds, publishedIds);
  assert.equal(containers.shared.pages.size, pageCountAfterPublish);
  assert.ok(publishedIds.every(id => containers.shared.pages.get(id)));
  assert.equal(containers.shared.pages.filter(page => publishedIds.includes(page.id)).length, 2,
    "a repeated publication intent keeps the same destination pages");

  const publishedOne = sharedBody("# Publish One\n\nImported alpha body");
  const publishedTwo = sharedBody("Publish two body");
  assert.ok(publishedOne && publishedTwo, "both private notes were published as new shared pages");
  assert.equal(publishedOne.system.authorId, sender.id);
  assert.equal(publishedOne.system.revision, 0);
  assert.equal(publishedOne.system.schemaVersion, 2);
  assert.equal(publishedOne.system.links.length, 1);
  assert.equal(publishedOne.system.links[0].targetId, publishedTwo.id,
    "links between published notes are remapped to the new shared ids");
  assert.equal(publishedOne.system.links[0].label, "to two");
  const card = layoutPage().system.cards[publishedOne.id];
  assert.deepEqual(card.sizing, first.card.sizing);
  assert.equal(Object.hasOwn(card, "width"), false);
  const label = Object.values(layoutPage().system.labels)
    .find(entry => entry.noteId === publishedOne.id && entry.text === "Published label");
  assert.ok(label, "attached labels are published with the copy");

  assert.equal(JSON.stringify(historyPage().system), sharedHistoryBefore,
    "private history is never copied into shared history");
  assert.equal(JSON.stringify(privateStore.read(senderPage)), sourceBefore,
    "the private source workspace and its history remain untouched");
  assert.equal(JSON.stringify(activityPage().system.activity ?? {}), activityBefore,
    "direct publication by a player does not write GM-relay activity");
});

test("creation provenance survives shared→private and private→shared transfers", async () => {
  const sharedSource = await makeSharedNote("# Provenance shared source\n\nBody", { x: 900, y: 900 });
  await sharedSource.update({ "system.creationTypeId": "document" });

  const sent = await sendDirect(sender, {
    type: "sendSharedToPrivate", toUserId: recipient.id, noteIds: [sharedSource.id],
    operationId: "ProvenanceOffer0001"
  });
  assert.equal(sent.type, "privateTransferApplied");
  const offer = outboxState(sender).offers.ProvenanceOffer0001;
  assert.ok(offer);
  assert.equal(offer.transfer.notes[0].note.creationTypeId, "document",
    "shared→private packing keeps validated provenance");
  await acceptDirect("ProvenanceOffer0001");
  const recipientPage = privateStore.findActive(recipient.id);
  const privateCopy = Object.values(privateStore.read(recipientPage).notes)
    .find(note => note.body === "# Provenance shared source\n\nBody");
  assert.ok(privateCopy);
  assert.equal(privateCopy.creationTypeId, "document",
    "shared→private acceptance preserves provenance in private storage");

  game.user = sender;
  const senderPage = privateStore.activeFor(sender.id);
  const workspace = privateStore.inspectWorkspace(senderPage).workspace;
  const made = privateStore.makeNote({
    body: "# Provenance private source\n\nBody",
    noteId: "ProvenancePublish1",
    creationTypeId: "profile",
    x: 200,
    y: 200,
    cards: workspace.layout.cards,
    notes: workspace.notes,
    subBoards: workspace.layout.subBoards
  });
  workspace.notes[made.note.id] = made.note;
  workspace.layout.cards[made.note.id] = made.card;
  const status = privateStore.inspectWorkspace(senderPage);
  await privateStore.save(senderPage, workspace, status.rev);
  const publishedReply = await sendDirect(sender, {
    type: "publishPrivateNotes", operationId: "PublishProvenance12B",
    noteIds: [made.note.id]
  });
  assert.equal(publishedReply.type, "publishApplied");
  const published = sharedBody("# Provenance private source\n\nBody");
  assert.ok(published);
  assert.equal(published.system.creationTypeId, "profile",
    "private→shared publishing keeps provenance outside the appearance envelope");

  const legacy = await makeSharedNote("# Provenance-free source\n\nOld body", { x: 1500, y: 900 });
  const legacySent = await sendDirect(sender, {
    type: "sendSharedToPrivate", toUserId: recipient.id, noteIds: [legacy.id],
    operationId: "LegacyProvenanceOffer"
  });
  assert.equal(legacySent.type, "privateTransferApplied");
  const legacyOffer = outboxState(sender).offers.LegacyProvenanceOffer;
  assert.ok(legacyOffer);
  assert.equal(Object.hasOwn(legacyOffer.transfer.notes[0].note, "creationTypeId"), false,
    "old shared notes without provenance still pack");
  await acceptDirect("LegacyProvenanceOffer");
  const legacyCopy = Object.values(privateStore.read(privateStore.findActive(recipient.id)).notes)
    .find(note => note.body === "# Provenance-free source\n\nOld body");
  assert.ok(legacyCopy, "old notes without provenance still transfer");
  assert.equal(Object.hasOwn(legacyCopy, "creationTypeId"), false);
});

test("an oversized shared transfer is rejected without a pending offer", async () => {
  const source = await makeSharedNote("x".repeat(MAX_TRANSFER_TEXT + 1), { x: 1200, y: 1200 });
  const offerCountBefore = Object.keys(outboxState(sender).offers).length;
  const rejected = await sendDirect(sender, {
    type: "sendSharedToPrivate", toUserId: recipient.id, noteIds: [source.id],
    operationId: "OversizedDirectOffer"
  });
  assert.equal(rejected.type, "privateTransferRejected");
  assert.equal(rejected.reason, "tooLarge");
  assert.equal(Object.keys(outboxState(sender).offers).length, offerCountBefore);
  game.user = recipient;
  assert.equal(privateStore.directInbox().some(item =>
    item.operationId === "OversizedDirectOffer"), false);
});

test("persistent outbox failures keep shared and private offers retryable once", async () => {
  const sharedSource = await makeSharedNote("# Inbox failure shared", { x: 900, y: 680 });
  const senderPage = privateStore.activeFor(sender.id);
  game.user = sender;
  const workspace = privateStore.inspectWorkspace(senderPage).workspace;
  const made = privateStore.makeNote({
    body: "# Inbox failure private",
    noteId: "InboxFailurePrivate1", x: 220, y: 220,
    cards: workspace.layout.cards, subBoards: workspace.layout.subBoards
  });
  workspace.notes[made.note.id] = made.note;
  workspace.layout.cards[made.note.id] = made.card;
  const saveStatus = privateStore.inspectWorkspace(senderPage);
  await privateStore.save(senderPage, workspace, saveStatus.rev);
  const outbox = outboxPage(sender);
  const originalUpdate = outbox.update.bind(outbox);
  const restore = () => { outbox.update = originalUpdate; };
  try {
    for (const [type, sourceId, operationId, expectedBody, marker] of [
      ["sendPrivateTransfer", made.note.id, "PersistPrivateOffer1", "# Inbox failure private", "private"],
      ["sendSharedToPrivate", sharedSource.id, "PersistSharedOffer01", "# Inbox failure shared", "shared"]
    ]) {
      const request = { type, toUserId: recipient.id, noteIds: [sourceId], operationId };
      outbox.update = async (changes, options) => {
        if (Object.keys(changes).some(key => key.includes(`offers.${operationId}`))) {
          throw new Error("persistent outbox write failure");
        }
        return originalUpdate(changes, options);
      };
      game.user = sender;
      const first = await socket.requestEditReply(request);
      const second = await socket.requestEditReply(request);
      assert.equal(first.type, "privateTransferRejected");
      assert.equal(second.type, "privateTransferRejected");
      assert.equal(outboxState(sender).offers[operationId], undefined);
      restore();
      const restored = await socket.requestEditReply(request);
      assert.equal(restored.type, "privateTransferApplied");
      assert.equal(outboxState(sender).offers[operationId].transfer.notes[0].note.body,
        expectedBody);
      game.user = recipient;
      const item = privateStore.directInbox().find(entry => entry.operationId === operationId);
      assert.ok(item);
      const accepted = await socket.requestEditReply({
        type: "acceptPrivateTransfer", transferId: item.id, fingerprint: item.fingerprint
      });
      assert.equal(accepted.type, "privateTransferApplied");
      await sendDirect(sender, request);
      game.user = recipient;
      assert.equal(privateStore.directInbox().some(entry => entry.operationId === operationId), false,
        `${marker} accepted offer does not reappear on a late sender retry`);
    }

    for (const [type, sourceId, operationId, expectedBody] of [
      ["sendPrivateTransfer", made.note.id, "AmbiguousInboxOffer1", "# Inbox failure private"],
      ["sendSharedToPrivate", sharedSource.id, "AmbiguousSharedOffer1", "# Inbox failure shared"]
    ]) {
      const request = { type, toUserId: recipient.id, noteIds: [sourceId], operationId };
      outbox.update = async (changes, options) => {
        if (Object.keys(changes).some(key => key.includes(`offers.${operationId}`))) {
          await originalUpdate(changes, options);
          throw new Error("outbox acknowledgement lost");
        }
        return originalUpdate(changes, options);
      };
      game.user = sender;
      const uncertain = await socket.requestEditReply(request);
      assert.equal(uncertain.type, "privateTransferApplied",
        "a verified persisted outbox write is reported honestly despite the lost ack");
      assert.equal(outboxState(sender).offers[operationId].transfer.notes[0].note.body,
        expectedBody);
      restore();

      if (type === "sendPrivateTransfer") {
        const changed = privateStore.inspectWorkspace(senderPage);
        changed.workspace.notes[made.note.id].body = "# edited after sending private offer";
        await privateStore.save(senderPage, changed.workspace, changed.rev);
      } else {
        await sharedSource.update({ "system.body": "# edited after sending shared offer" });
      }
      const retried = await sendDirect(sender, request);
      assert.equal(retried.type, "privateTransferApplied");
      assert.equal(outboxState(sender).offers[operationId].transfer.notes[0].note.body,
        expectedBody, "retry keeps the original offer snapshot after its source changes");
      game.user = recipient;
      const inboxItem = privateStore.directInbox().find(entry => entry.operationId === operationId);
      assert.ok(inboxItem);
      const accepted = await socket.requestEditReply({
        type: "acceptPrivateTransfer", transferId: inboxItem.id, fingerprint: inboxItem.fingerprint
      });
      assert.equal(accepted.type, "privateTransferApplied");
      const page = privateStore.findActive(recipient.id);
      const noteCount = Object.keys(privateStore.read(page).notes).length;
      await sendDirect(sender, request);
      assert.equal(Object.keys(privateStore.read(page).notes).length, noteCount,
        "a consumed offer never duplicates its import on sender retry");
    }
  } finally {
    restore();
  }
});
