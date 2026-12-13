import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from "../scripts/store/write-mode.mjs";

const gm = makeUser("DispatchGM000001", { isGM: true, name: "GM" });
const alice = makeUser("DispatchAlice001", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
const setup = await reconcileDirectPermissions();
assert.equal(setup.ok, true);
const socket = await import("../scripts/socket.mjs");

globalThis.game.user = alice;

function layout() {
  return containers.shared.pages.get(containers.ids.layoutPage);
}

test("a known unsupported clipboard command is refused explicitly, not as an uncertain timeout", async () => {
  const before = env.socketLog.length;
  const reply = await socket.requestEditReply({
    type: "clipboardPasteShared",
    operationId: "dispatch-clipboard-1",
    transfer: { notes: [] },
    placement: { x: 0, y: 0 }
  });
  assert.equal(reply.type, "clipboardRejected");
  assert.equal(reply.reason, "unsupportedDirect");
  assert.equal(env.socketLog.length, before, "the refusal stays local");
});

test("a known unsupported link command is refused with a link reply and no layout change", async () => {
  const cardsBefore = structuredClone(layout().system.cards);
  const reply = await socket.requestEditReply({
    type: "createLink",
    sourceId: "AAAAAAAAAAAAAAAA",
    targetId: "BBBBBBBBBBBBBBBB"
  });
  assert.equal(reply.type, "linkRejected");
  assert.equal(reply.reason, "unsupportedDirect");
  assert.deepEqual(layout().system.cards, cardsBefore);
});

test("a direct layout write is refused while stored data is incompatible", async () => {
  const bad = await JournalEntryPage.create({
    name: "incompatible-note",
    type: `${MODULE_ID}.note`,
    system: { schemaVersion: 1, body: "legacy", revision: 0 }
  }, { parent: containers.shared });
  layout().system.cards[bad.id] = { x: 1, y: 1 };
  const before = structuredClone(layout().system.cards[bad.id]);
  const result = await socket.requestWrite({ type: "moveCard", noteId: bad.id, x: 50, y: 60 });
  assert.equal(result, false);
  assert.deepEqual(layout().system.cards[bad.id], before);
});

test("private workspace setup still relays to the active GM in direct mode", async () => {
  const before = env.socketLog.length;
  await socket.requestWrite({ type: "privateCreate" });
  const emitted = env.socketLog.slice(before);
  assert.equal(emitted.length, 1, "exactly one relay message leaves the player");
  assert.equal(emitted[0].message.type, "privateCreate");
  assert.deepEqual(emitted[0].options.recipients, [gm.id]);
});
