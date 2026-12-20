import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import {
  MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING
} from "../scripts/store/write-mode.mjs";

const gm = makeUser("OffBoardGM0000001", { isGM: true, name: "GM" });
const alice = makeUser("OffBoardAlice001", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { createCreationController } = await import("../scripts/app/journal-app/creation.mjs");

globalThis.game.user = alice;
gm.active = false;

function creationController() {
  return createCreationController({
    _currentView: () => "shared",
    _sharedWritable: () => true,
    _sharedCanvas: () => ({
      newCardPosition: () => ({ x: 1300, y: 200 }),
      root: { isConnected: false }
    }),
    _privateWorkspace: () => null,
    _warnIncompatible() {},
    _warnLocked() {},
    _beginEditing() { return { ok: true }; },
    element: null
  });
}

test("off-board note creation shows one specific board message instead of the generic unavailable warning", async () => {
  const warningsBefore = env.notifications.length;
  const notesBefore = [...containers.shared.pages.values()]
    .filter(page => page.type === `${MODULE_ID}.note`).length;
  const creation = creationController();

  const result = await creation.createSelectedNote({ x: 1300, y: 200 });

  assert.equal(result, null);
  assert.equal([...containers.shared.pages.values()]
    .filter(page => page.type === `${MODULE_ID}.note`).length, notesBefore,
  "an off-board initial placement creates no note page");
  const warnings = env.notifications.slice(warningsBefore)
    .filter(([level]) => level === "warn").map(([, text]) => text);
  assert.deepEqual(warnings, ["Notes can only be created on a board."]);
});

test("template creation off-board uses the same single specific message", async () => {
  const warningsBefore = env.notifications.length;
  const creation = creationController();
  const result = await creation.createFromTemplate("blank", { x: 1300, y: 200 });
  assert.equal(result, null);
  const warnings = env.notifications.slice(warningsBefore)
    .filter(([level]) => level === "warn").map(([, text]) => text);
  assert.deepEqual(warnings, ["Notes can only be created on a board."]);
});

test("other createNote refusals keep distinct reasons without a generic unavailable warning", async () => {
  const { dispatchDirect } = await import("../scripts/socket/direct.mjs");
  const notificationsBefore = env.notifications.length;
  const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
  const invalid = await dispatchDirect({
    type: "createNote", body: "", layout: "plain", skin, x: Number.NaN, y: 20
  }, { expectReply: true });
  assert.equal(invalid.type, "noteCreateRejected");
  assert.equal(invalid.reason, "invalid");
  const offBoard = await dispatchDirect({
    type: "createNote", body: "", layout: "plain", skin, x: 1300, y: 200
  }, { expectReply: true });
  assert.equal(offBoard.type, "noteCreateRejected");
  assert.equal(offBoard.reason, "offBoard");
  assert.equal(env.notifications.length, notificationsBefore,
    "the dispatcher does not add its own generic warning on creation failure");
});
