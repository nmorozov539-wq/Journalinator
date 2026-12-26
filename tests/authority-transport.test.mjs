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
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const layout = containers.shared.pages.get(containers.ids.layoutPage);
const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const created = await socket.requestEditReply({
  type: "createNote", body: "# Authority", layout: "plain", skin, x: 10, y: 10
});

test("GM write authority still elects one profile leader tab and promotes a waiting follower", async () => {
  const locks = new FakeLocks();
  // Another tab of the same account already owns the profile lock.
  const leader = createTabAuthority({ isGM: true, locks, tabId: "leader" });
  await leader.ready;
  const follower = startWriteAuthority({ isGM: true, locks, tabId: "follower" });
  await follower.ready;
  assert.equal(leader.leader, true);
  assert.equal(follower.leader, false, "a same-account GM follower waits for authority");

  // Independent shared writes stay local on whichever tab receives the user action. The
  // authority lock remains the election used by active-GM administration/provisioning.
  await socket.requestWrite({ type: "moveCard", noteId: created.noteId, x: 400, y: 400 });
  assert.equal(layout.system.cards[created.noteId].x, 400);

  leader.stop();
  for (let index = 0; index < 20 && !follower.leader; index++) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.equal(follower.leader, true, "closing the leader promotes the waiting tab");
  await socket.requestWrite({ type: "moveCard", noteId: created.noteId, x: 500, y: 500 });
  assert.equal(layout.system.cards[created.noteId].x, 500);
  void env;
  resetWriteAuthorityForTests();
});

test.after(() => resetWriteAuthorityForTests());
