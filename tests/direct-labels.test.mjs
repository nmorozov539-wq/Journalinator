import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from "../scripts/store/write-mode.mjs";

const gm = makeUser("LabelsGM00000001", { isGM: true, name: "GM" });
const alice = makeUser("LabelsAlice00001", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
const setup = await reconcileDirectPermissions();
assert.equal(setup.ok, true);
const socket = await import("../scripts/socket.mjs");

globalThis.game.user = alice;

function layout() {
  return containers.shared.pages.get(containers.ids.layoutPage);
}

function labels() {
  return Object.values(layout().system.labels ?? {});
}

test("loose labels can be added, edited and removed directly", async () => {
  const before = env.socketLog.length;
  await socket.requestWrite({
    type: "addLabel", text: "Clue", x: 12, y: 34, size: 16, color: "red"
  });
  const added = labels().find(label => label.text === "Clue");
  assert.ok(added, "the loose label is written directly");
  assert.equal(added.noteId, "");
  assert.equal(env.socketLog.length, before, "no GM relay is used");

  const labelId = Object.entries(layout().system.labels)
    .find(([, label]) => label.text === "Clue")[0];
  await socket.requestWrite({
    type: "updateLabel", labelId, text: "Clue (edited)", x: 20, y: 40
  });
  assert.equal(layout().system.labels[labelId].text, "Clue (edited)");
  assert.equal(layout().system.labels[labelId].x, 20);

  await socket.requestWrite({ type: "removeLabel", labelId });
  assert.equal(Object.hasOwn(layout().system.labels, labelId), false);
});

test("two different label additions both survive", async () => {
  await socket.requestWrite({ type: "addLabel", text: "Left", x: 0, y: 0 });
  await socket.requestWrite({ type: "addLabel", text: "Right", x: 100, y: 0 });
  const texts = labels().map(label => label.text);
  assert.ok(texts.includes("Left"));
  assert.ok(texts.includes("Right"));
});

test("an attached stamp keeps its note reference", async () => {
  const created = await socket.requestEditReply({
    type: "createNote",
    body: "label target",
    layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 40, y: 60
  });
  assert.equal(created.type, "noteCreated");
  await socket.requestWrite({
    type: "addLabel", noteId: created.noteId, stamp: "flag", x: 4, y: 8
  });
  assert.ok(labels().some(label => label.noteId === created.noteId && label.stamp === "flag"));
});

test("pins and routes stay explicitly unavailable", async () => {
  const reply = await socket.requestEditReply({ type: "undoPinChange", undoId: "a" });
  assert.equal(reply.type, "pinRejected");
  assert.equal(reply.reason, "unsupportedDirect");
});
