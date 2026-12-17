import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from "../scripts/store/write-mode.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
import { directCapabilities } from "../scripts/socket/direct.mjs";

const gm = makeUser("DirectLinksGM0001", { isGM: true, name: "GM" });
const alice = makeUser("DirectLinksAlice1", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
const socket = await import("../scripts/socket.mjs");
globalThis.game.user = alice;

const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

async function createNote(body) {
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout: "plain", skin, x: 10, y: 10
  });
  assert.equal(reply.type, "noteCreated");
  return reply.noteId;
}

test("direct link create/update/delete uses keyed storage and no relay", async () => {
  const source = await createNote("source");
  const target = await createNote("target");
  const before = env.socketLog.length;
  const created = await socket.requestEditReply({
    type: "createLink",
    sourceId: source,
    targetId: target,
    sourceAnchorId: "main",
    targetAnchorId: "main"
  });
  assert.equal(created.type, "writeApplied", "a boolean direct success is an applied reply");
  assert.equal(env.socketLog.length, before, "no relay command leaves the client");
  const page = containers.shared.pages.get(source);
  assert.equal(page.system.linkStorageVersion, 1);
  assert.equal(readLinks(page).length, 1);
  const link = readLinks(page)[0];
  assert.equal(link.targetId, target);

  assert.equal(await socket.requestWrite({
    type: "updateLink", noteId: source, linkId: link.id, fields: { label: "Clue" }
  }), true);
  assert.equal(readLinks(page)[0].label, "Clue");

  assert.equal(await socket.requestWrite({
    type: "deleteLink", noteId: source, linkId: link.id
  }), true);
  assert.equal(readLinks(page).length, 0);
  assert.ok(page.system.linkTombstones[link.id], "delete leaves a tombstone");
});

test("direct capabilities advertise links and keep unsupported graph commands explicit", () => {
  const caps = directCapabilities();
  for (const type of [
    "createLink", "updateLink", "deleteLink", "routeNoteOnLink", "detachRouteNote",
    "clearThreadPins", "visualBoard", "boardPinAction", "deletePins", "normalizePins",
    "clipboardPasteShared"
  ]) {
    assert.ok(caps.supported.includes(type), `${type} is supported`);
    assert.equal(caps.unsupported.includes(type), false, `${type} is not listed unsupported`);
  }
});
