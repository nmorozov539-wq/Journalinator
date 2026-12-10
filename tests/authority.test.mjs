import { test } from "node:test";
import assert from "node:assert/strict";
import { authorityLockName, createTabAuthority } from "../scripts/socket/authority.mjs";

/** Small Web Locks stand-in: one holder, FIFO waiters, auto-release after the callback resolves. */
class FakeLocks {
  constructor() { this.locks = new Map(); }
  async request(name, options, callback) {
    if (!this.locks.has(name)) this.locks.set(name, { held: false, waiters: [] });
    const state = this.locks.get(name);
    if (options?.ifAvailable && state.held) return callback(null);
    while (state.held) await new Promise(resolve => state.waiters.push(resolve));
    state.held = true;
    try {
      return await callback({ name, mode: "exclusive" });
    } finally {
      state.held = false;
      state.waiters.shift()?.();
    }
  }
}

const settled = () => new Promise(resolve => setTimeout(resolve, 0));

test("one GM tab holds the profile lock and a same-account tab stays a follower", async () => {
  const locks = new FakeLocks();
  const gained = [];
  const first = createTabAuthority({ isGM: true, locks, tabId: "first",
    onGain: () => gained.push("first") });
  await first.ready;
  assert.equal(first.leader, true);
  assert.equal(first.supported, true);

  const second = createTabAuthority({ isGM: true, locks, tabId: "second",
    onGain: () => { gained.push("second"); } });
  await second.ready;
  assert.equal(second.leader, false);
  assert.deepEqual(gained, ["first"]);

  // Closing/stopping the leader releases the browser lock; the waiting tab is promoted.
  first.stop();
  for (let index = 0; index < 20 && !second.leader; index++) await settled();
  assert.equal(second.leader, true);
  assert.deepEqual(gained, ["first", "second"]);

  second.stop();
});

test("a browser without Web Locks keeps the pre-existing single-authority fallback", async () => {
  const authority = createTabAuthority({ isGM: true, locks: null });
  assert.equal(await authority.ready, true);
  assert.equal(authority.leader, true);
  assert.equal(authority.supported, false);
  authority.stop();
});

test("players are never held behind a GM profile lock", async () => {
  const locks = new FakeLocks();
  const gm = createTabAuthority({ isGM: true, locks });
  await gm.ready;
  const player = createTabAuthority({ isGM: false, locks });
  assert.equal(await player.ready, true);
  assert.equal(player.leader, true);
  gm.stop();
  player.stop();
});


test("the active GM can take over while the former GM account still holds its own tab lock", async () => {
  const locks = new FakeLocks();
  const old = createTabAuthority({ locks, lockName: authorityLockName("world", "former-gm") });
  const next = createTabAuthority({ locks, lockName: authorityLockName("world", "current-gm") });
  const follower = createTabAuthority({ locks, lockName: authorityLockName("world", "current-gm") });
  try {
    assert.equal(await old.ready, true);
    assert.equal(await next.ready, true);
    assert.equal(await follower.ready, false);
  } finally {
    follower.stop();
    old.stop();
    next.stop();
  }
});
