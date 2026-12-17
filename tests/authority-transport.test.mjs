import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import {
  createTabAuthority, resetWriteAuthorityForTests, startWriteAuthority
} from "../scripts/socket/authority.mjs";

class FakeLocks {
  constructor() { this.held = false; this.waiters = []; }
  async request(_name, options, callback) {
    if (options?.ifAvailable && this.held) return callback(null);
    while (this.held) await new Promise(resolve => this.waiters.push(resolve));
    this.held = true;
    try { return await callback({ name: _name }); }
    finally { this.held = false; this.waiters.shift()?.(); }
  }
}

const gm = makeUser("AuthorityGM00001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const layout = containers.shared.pages.get(containers.ids.layoutPage);
const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const created = await socket.requestEditReply({
  type: "createNote", body: "# Authority", layout: "plain", skin, x: 10, y: 10
});

test("a non-leading GM tab forwards writes instead of applying them twice", async () => {
  const locks = new FakeLocks();
  // Another tab of the same account already owns the profile lock.
  const leader = createTabAuthority({ isGM: true, locks, tabId: "leader" });
  await leader.ready;
  const follower = startWriteAuthority({ isGM: true, locks, tabId: "follower" });
  await follower.ready;
  assert.equal(follower.leader, false);

  const before = structuredClone(layout.system.cards[created.noteId]);
  const start = env.socketLog.length;
  await socket.requestWrite({ type: "moveCard", noteId: created.noteId, x: 400, y: 400 });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(layout.system.cards[created.noteId], before,
    "the follower never applies the command locally");
  const sent = env.socketLog.slice(start).map(entry => entry.message)
    .find(message => message.type === "moveCard");
  assert.ok(sent, "the follower forwards the write to the active-GM user");
  assert.ok(sent.originClientSessionId, "the request identifies its originating tab");

  leader.stop();
  for (let index = 0; index < 20 && !follower.leader; index++) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.equal(follower.leader, true);
  await socket.requestWrite({ type: "moveCard", noteId: created.noteId, x: 500, y: 500 });
  assert.equal(layout.system.cards[created.noteId].x, 500,
    "the promoted tab resumes local authority");
  resetWriteAuthorityForTests();
});

test.after(() => resetWriteAuthorityForTests());
