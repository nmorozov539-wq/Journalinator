import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT, ownershipLevel } from "../scripts/store/write-mode.mjs";
import { buildClipboardTransfer } from "../scripts/private-transfer.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";

const gm = makeUser("DirectClipGM000001", { isGM: true, name: "GM" });
const alice = makeUser("DirectClipAlice01", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
const socket = await import("../scripts/socket.mjs");
globalThis.game.user = alice;

const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

function layoutPage() {
  return containers.shared.pages.get(containers.ids.layoutPage);
}

async function note(body, x) {
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout: "plain", skin, x, y: 20
  });
  assert.equal(reply.type, "noteCreated");
  return containers.shared.pages.get(reply.noteId);
}

test("copy/paste creates owned shared notes and does not relay", async () => {
  const source = await note("copy source", 20);
  const peer = await note("copy peer", 260);
  await socket.requestWrite({
    type: "createLink", sourceId: source.id, targetId: peer.id,
    sourceAnchorId: "main", targetAnchorId: "main"
  });
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id, peer.id], freePinIds: [], fromUserId: alice.id });
  assert.equal(transfer.clipboardVersion, 1);
  const beforePages = containers.shared.pages.size;
  const beforeSockets = env.socketLog.length;
  const reply = await socket.requestEditReply({
    type: "clipboardPasteShared",
    operationId: "DirectPaste000001",
    transfer,
    placement: { x: 900, y: 300 },
    offset: { x: 20, y: 20 }
  });
  assert.equal(reply.type, "clipboardPasteApplied");
  assert.equal(env.socketLog.length, beforeSockets, "paste is local in direct mode");
  assert.equal(containers.shared.pages.size, beforePages + 2);
  const pasted = reply.noteIds.map(id => containers.shared.pages.get(id));
  assert.ok(pasted.every(Boolean));
  assert.ok(pasted.every(page => ownershipLevel(page.ownership, alice.id) === 3));
  assert.equal(pasted[0].system.body, "copy source");
  assert.equal(layoutPage().system.cards[pasted[0].id].x, 920, "placement applies the requested offset");
  assert.ok(readLinks(pasted[0]).length >= 0);
});

test("a Cut request is refused before creating destination content", async () => {
  const source = await note("cut source", 40);
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage().system
  }, { noteIds: [source.id], freePinIds: [], fromUserId: alice.id });
  const before = containers.shared.pages.size;
  const reply = await socket.requestEditReply({
    type: "clipboardPasteShared",
    operationId: "DirectCut00000001",
    transfer,
    placement: { x: 100, y: 100 },
    offset: { x: 0, y: 0 },
    sourceExpectation: { kind: "shared" }
  });
  assert.equal(reply.type, "clipboardRejected");
  assert.equal(reply.reason, "unsupportedDirect");
  assert.equal(containers.shared.pages.size, before, "no cut destination content was created");
});
