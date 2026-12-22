import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import {
  DIRECT_BACKUP_SETTING, DIRECT_BACKUP_VERSION, captureDirectBackup, directModeSetupStatus,
  directModeWritable, reconcileDirectPermissions, restoreFromBackup
} from "../scripts/store/direct-permissions.mjs";
import {
  MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT, WRITE_MODE_RELAY, ownershipLevel
} from "../scripts/store/write-mode.mjs";

const NOTE_TYPE = `${MODULE_ID}.note`;
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const ACTIVITY_TYPE = `${MODULE_ID}.activity`;
const HISTORY_TYPE = `${MODULE_ID}.history`;

let sequence = 0;
function testId(prefix) {
  sequence += 1;
  return `${prefix}${String(sequence).padStart(10, "0")}`;
}

function usersCollection(list) {
  const map = new Map(list.map(user => [user.id, user]));
  return {
    get: id => map.get(id),
    get activeGM() { return list.find(user => user.isGM && user.active) ?? null; },
    [Symbol.iterator]: () => map.values()
  };
}

/**
 * A fresh world per test. `game.users` can be replaced so a later-added or removed user can be
 * simulated without rebuilding the journal containers.
 */
async function makeWorld({ bobRole = 1, users = null } = {}) {
  const gm = makeUser(testId("PermGM"), { isGM: true, name: "GM" });
  const alice = makeUser(testId("PermAlice"), { name: "Alice" });
  const bob = makeUser(testId("PermBob"), { name: "Bob", role: bobRole });
  const initial = users ?? [gm, alice, bob];
  const env = installFoundry({ user: gm, users: initial, worldId: `perm-world-${sequence}` });
  const containers = await makeContainers(env);
  const world = {
    gm,
    alice,
    bob,
    env,
    containers,
    setUsers(list) {
      globalThis.game.users = usersCollection(list);
    },
    layout() {
      return containers.shared.pages.get(containers.ids.layoutPage);
    },
    activity() {
      return containers.shared.pages.get(containers.ids.activityPage);
    },
    historyPage() {
      return containers.history.pages.get(containers.ids.historyPage);
    },
    backup() {
      return game.settings.get(MODULE_ID, DIRECT_BACKUP_SETTING);
    }
  };
  globalThis.game.user = gm;
  return world;
}

async function enableDirect(world) {
  globalThis.game.user = world.gm;
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  return reconcileDirectPermissions();
}

async function returnToRelay(world) {
  globalThis.game.user = world.gm;
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);
  return reconcileDirectPermissions();
}

function backupHasWrittenMarker(value) {
  const scan = node => {
    if (!node || typeof node !== "object") return false;
    if (node.grants && typeof node.grants === "object") {
      for (const grant of Object.values(node.grants)) {
        if (grant?.written === true) return true;
      }
    }
    return Object.values(node).some(scan);
  };
  return scan(value);
}

/**
 * Records every backup setting write with the ownership map visible at that moment.
 *  - `dropWritten` simulates death after the document update but before the marker is persisted.
 *  - `throwAfter` lets only N backup writes land, simulating death during setup or rollback.
 */
function captureBackupWrites(world, { dropWritten = false, throwAfter = Infinity } = {}) {
  const settings = globalThis.game.settings;
  const originalSet = settings.set;
  const snapshots = [];
  let count = 0;
  settings.set = async (moduleId, key, value) => {
    if (moduleId !== MODULE_ID || key !== DIRECT_BACKUP_SETTING) {
      return originalSet(moduleId, key, value);
    }
    count += 1;
    if (count > throwAfter) throw new Error("simulated client death before the next backup write");
    snapshots.push({
      backup: structuredClone(value),
      sharedOwnership: structuredClone(world.containers.shared.ownership),
      written: backupHasWrittenMarker(value)
    });
    if (dropWritten && backupHasWrittenMarker(value)) return value;
    // Foundry serializes settings values; store an independent copy so later in-memory marker
    // mutations cannot masquerade as a persisted write.
    return originalSet(moduleId, key, structuredClone(value));
  };
  return {
    snapshots,
    restore() { settings.set = originalSet; }
  };
}

function ownershipOf(document) {
  return document.ownership ?? {};
}

function assertKeyAbsent(map, userId, message) {
  assert.equal(Object.hasOwn(map, userId), false, message ?? `ownership key ${userId} must be absent`);
}

test("a role-0 player promoted after setup is recorded and fully removed on rollback", async () => {
  const world = await makeWorld({ bobRole: 0 });
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };

  await enableDirect(world);
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.alice.id), 3);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.bob.id,
    "role-0 Bob is not part of the first setup");
  assertKeyAbsent(ownershipOf(world.layout()), world.bob.id);

  // Bob is promoted later. The next reconcile must record his prior (absent) state before granting.
  world.bob.role = 1;
  const promoted = await reconcileDirectPermissions();
  assert.equal(promoted.ok, true);
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.bob.id), 3);
  assert.equal(ownershipLevel(ownershipOf(world.layout()), world.bob.id), 3);

  const backup = world.backup();
  assert.equal(backup.version, DIRECT_BACKUP_VERSION);
  assert.equal(backup.documents.shared.grants[world.bob.id].present, false);
  assert.equal(backup.documents.layout.grants[world.bob.id].present, false);

  const restored = await returnToRelay(world);
  assert.equal(restored.restored, true);
  assert.equal(world.backup(), null, "the backup is cleared only after a verified restore");
  assertKeyAbsent(ownershipOf(world.containers.shared), world.bob.id,
    "Bob did not own the parent before direct mode, so the key is deleted");
  assertKeyAbsent(ownershipOf(world.layout()), world.bob.id);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.alice.id);
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.bob.id), 0);
});

test("a user added after setup is captured before receiving grants", async () => {
  const world = await makeWorld();
  world.setUsers([world.gm, world.alice]);
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };

  await enableDirect(world);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.bob.id);

  world.setUsers([world.gm, world.alice, world.bob]);
  world.bob.role = 1;
  const added = await reconcileDirectPermissions();
  assert.equal(added.ok, true);
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.bob.id), 3);
  assert.equal(ownershipLevel(ownershipOf(world.layout()), world.bob.id), 3);

  const backup = world.backup();
  assert.deepEqual(backup.documents.shared.grants[world.bob.id], {
    present: false,
    value: null,
    effective: 0,
    applied: 3,
    written: true
  });

  await returnToRelay(world);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.bob.id);
  assertKeyAbsent(ownershipOf(world.layout()), world.bob.id);
});

test("a role downgrade revokes the grant without losing the original prior state", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  await enableDirect(world);
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.alice.id), 3);

  const firstBackup = structuredClone(world.backup());
  world.alice.role = 0;
  const downgraded = await reconcileDirectPermissions();
  assert.equal(downgraded.ok, true);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.alice.id,
    "a role-0 user must not keep the direct-mode grant");
  assertKeyAbsent(ownershipOf(world.layout()), world.alice.id);
  const downgradedGrant = world.backup().documents.shared.grants[world.alice.id];
  assert.deepEqual(
    {
      present: downgradedGrant.present,
      value: downgradedGrant.value,
      effective: downgradedGrant.effective
    },
    {
      present: firstBackup.documents.shared.grants[world.alice.id].present,
      value: firstBackup.documents.shared.grants[world.alice.id].value,
      effective: firstBackup.documents.shared.grants[world.alice.id].effective
    },
    "revocation does not overwrite the first-recorded prior state");
  assert.equal(downgradedGrant.applied, null, "our grant is recorded as removed");
  assert.equal(downgradedGrant.written, true, "the verified revocation is durable");

  // Promotion again re-uses the same prior record; first write still wins.
  world.alice.role = 1;
  await reconcileDirectPermissions();
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.alice.id), 3);
  assert.deepEqual(world.backup().documents.shared.grants[world.alice.id],
    firstBackup.documents.shared.grants[world.alice.id]);

  await returnToRelay(world);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.alice.id);
});

test("rollback distinguishes an inherited explicit key from an absent key", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  world.activity().ownership = { default: -1, [world.alice.id]: -1 };

  await enableDirect(world);
  assert.equal(world.activity().ownership[world.alice.id], 0,
    "INHERIT is pinned to an explicit capped level");
  assert.equal(world.activity().ownership[world.bob.id], 0,
    "an absent user is granted the same safe explicit level");

  const backup = world.backup();
  const grants = backup.documents.pages[world.activity().id].grants;
  assert.deepEqual(grants[world.alice.id], {
    present: true,
    value: -1,
    effective: -1,
    applied: 0,
    written: true
  });
  assert.equal(grants[world.bob.id].present, false);

  await returnToRelay(world);
  assert.equal(world.activity().ownership.default, -1, "the prior inherited default is restored");
  assert.equal(world.activity().ownership[world.alice.id], -1,
    "an explicitly inherited key is restored to -1, not deleted or set to 0");
  assertKeyAbsent(world.activity().ownership, world.bob.id,
    "a key absent before direct mode is deleted rather than written as 0");
  assert.equal(world.backup(), null);
});

test("repeated setup is idempotent and does not rewrite the backup", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };

  const first = await enableDirect(world);
  assert.equal(first.ok, true);
  const snapshot = JSON.stringify(world.backup());
  const sharedSnapshot = structuredClone(world.containers.shared.ownership);
  const layoutSnapshot = structuredClone(world.layout().ownership);

  const second = await reconcileDirectPermissions();
  assert.equal(second.ok, true);
  assert.equal(second.changed, 0, "no document is rewritten by a repeated setup");
  assert.equal(JSON.stringify(world.backup()), snapshot, "the backup is byte-for-byte unchanged");
  assert.deepEqual(world.containers.shared.ownership, sharedSnapshot);
  assert.deepEqual(world.layout().ownership, layoutSnapshot);
});

test("a partly failed setup grants no parent access and can be retried cleanly", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  const history = world.historyPage();
  history.ownership = { default: -1 };
  const originalUpdate = history.update.bind(history);
  history.update = async () => { throw new Error("simulated protection failure"); };

  const failed = await enableDirect(world);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "setupIncomplete");
  assertKeyAbsent(ownershipOf(world.containers.shared), world.alice.id,
    "the parent grant is not left behind");
  assert.ok(ownershipLevel(world.activity().ownership, world.alice.id) <= 0,
    "the hidden activity page is not exposed by a partial setup");
  assert.equal(directModeWritable(world.alice), false,
    "players cannot write a half-configured direct world");
  assert.equal(world.backup(), null, "the clean rollback consumes the setup backup");

  history.update = originalUpdate;
  const retried = await reconcileDirectPermissions();
  assert.equal(retried.ok, true);
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.alice.id), 3);
});

test("a corrupt persisted rollback backup fails closed for direct writes", async () => {
  const world = await makeWorld();
  await enableDirect(world);
  for (const corrupt of [
    { version: 999, status: "active" },
    { version: DIRECT_BACKUP_VERSION, status: "unknown" },
    "not-a-backup"
  ]) {
    await game.settings.set(MODULE_ID, DIRECT_BACKUP_SETTING, corrupt);
    assert.equal(directModeWritable(world.alice), false,
      "an unreadable backup cannot authorize shared direct writes");
  }
});

test("an interrupted rollback is persisted and completed on the next GM reconcile", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  await enableDirect(world);

  const layout = world.layout();
  const originalUpdate = layout.update.bind(layout);
  let interrupts = 1;
  layout.update = async (changes, options) => {
    if (interrupts > 0) {
      interrupts -= 1;
      throw new Error("simulated interruption");
    }
    return originalUpdate(changes, options);
  };

  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);
  const failed = await reconcileDirectPermissions();
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "restoreIncomplete");
  const kept = world.backup();
  assert.ok(kept, "the backup is kept after a failed restore");
  assert.equal(kept.status, "restore-incomplete");

  // The parent was restored, the layout was not. A player must not regain direct writes here.
  assertKeyAbsent(ownershipOf(world.containers.shared), world.alice.id);
  assert.equal(ownershipLevel(ownershipOf(world.layout()), world.alice.id), 3);
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  assert.equal(directModeWritable(world.alice), false,
    "direct writes are refused while a restore is incomplete");
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);

  const retried = await reconcileDirectPermissions();
  assert.equal(retried.ok, true);
  assert.equal(retried.restored, true);
  assert.equal(world.backup(), null);
  assertKeyAbsent(ownershipOf(world.layout()), world.alice.id);
  assert.equal(ownershipLevel(ownershipOf(world.layout()), world.alice.id), 0);
});

test("a mismatched document identity refuses the operation and keeps the backup", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  await enableDirect(world);

  const backup = structuredClone(world.backup());
  backup.identity.worldId = "a-different-world";
  await game.settings.set(MODULE_ID, DIRECT_BACKUP_SETTING, backup);

  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);
  const refused = await reconcileDirectPermissions();
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "identityMismatch");
  assert.ok(world.backup(), "the backup is retained for the real world");
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.alice.id), 3,
    "nothing is restored against mismatched documents");

  // Correcting the identity lets the same backup finish safely.
  backup.identity.worldId = game.world.id;
  await game.settings.set(MODULE_ID, DIRECT_BACKUP_SETTING, backup);
  const restored = await reconcileDirectPermissions();
  assert.equal(restored.ok, true);
  assert.equal(restored.restored, true);
  assert.equal(world.backup(), null);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.alice.id);
});

test("a note created during direct mode keeps its data, becomes readable and loses player writes", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  await enableDirect(world);

  const page = await JournalEntryPage.create({
    name: "created while direct",
    type: NOTE_TYPE,
    ownership: {
      default: -1,
      [world.alice.id]: 3,
      [world.bob.id]: 3,
      [world.gm.id]: 3
    },
    system: { body: "keep this text", revision: 2 }
  }, { parent: world.containers.shared });

  await returnToRelay(world);
  const rolledBack = world.containers.shared.pages.get(page.id);
  assert.ok(rolledBack, "the page is not deleted");
  assert.equal(rolledBack.system.body, "keep this text");
  assert.equal(rolledBack.system.revision, 2);
  assert.equal(rolledBack.ownership.default, 2, "new pages become readable");
  assertKeyAbsent(rolledBack.ownership, world.alice.id);
  assertKeyAbsent(rolledBack.ownership, world.bob.id);
  assert.equal(rolledBack.ownership[world.gm.id], 3, "GM access is preserved");
  assert.equal(ownershipLevel(rolledBack.ownership, world.alice.id), 2);
});

test("reconcile grants note pages in one embedded-document batch", async () => {
  const world = await makeWorld({ bobRole: 0 });
  const pages = [];
  for (let index = 0; index < 3; index += 1) {
    pages.push(await JournalEntryPage.create({
      name: `batch note ${index}`,
      type: NOTE_TYPE,
      ownership: { default: 0 },
      system: { body: `batch ${index}`, revision: 1 }
    }, { parent: world.containers.shared }));
  }
  await enableDirect(world);

  // Promoting Bob must add his grant to every recorded note page.
  world.bob.role = 1;
  const shared = world.containers.shared;
  const original = shared.updateEmbeddedDocuments;
  const batchSizes = [];
  shared.updateEmbeddedDocuments = async (...args) => {
    batchSizes.push(args[1]?.length ?? 0);
    return original.apply(shared, args);
  };
  let result;
  try {
    result = await reconcileDirectPermissions();
  } finally {
    shared.updateEmbeddedDocuments = original;
  }

  assert.equal(result.ok, true);
  assert.deepEqual(batchSizes, [3], "note pages were not updated in one batch");
  for (const page of pages) {
    assert.equal(world.containers.shared.pages.get(page.id).ownership[world.bob.id], 3);
  }
});

test("removing a player prunes explicit grants on notes created during direct mode", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  await enableDirect(world);

  // Shape written by direct note creation: explicit OWNER for both players and the GM.
  const page = await JournalEntryPage.create({
    name: "created during direct while Bob was a player",
    type: NOTE_TYPE,
    ownership: {
      default: -1,
      [world.alice.id]: 3,
      [world.bob.id]: 3,
      [world.gm.id]: 3
    },
    system: { body: "still readable", revision: 1 }
  }, { parent: world.containers.shared });

  // Bob is deleted from the world while direct mode stays active.
  world.setUsers([world.gm, world.alice]);
  const reconciled = await reconcileDirectPermissions();
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled.failures ?? reconciled));

  const live = world.containers.shared.pages.get(page.id);
  assert.equal(live.system.body, "still readable", "pruning ownership must not touch note data");
  assertKeyAbsent(live.ownership, world.bob.id);
  assert.equal(live.ownership[world.alice.id], 3, "the remaining player keeps shared write access");
  assert.equal(live.ownership[world.gm.id], 3, "GM access is preserved");
  assert.equal(live.ownership.default, -1, "the page keeps inheriting the parent default");

  // A demotion to role 0 is the same revocation for another page created during direct mode.
  world.bob.role = 0;
  world.setUsers([world.gm, world.alice, world.bob]);
  const afterDemotion = await JournalEntryPage.create({
    name: "another page created during direct mode",
    type: NOTE_TYPE,
    ownership: { default: -1, [world.bob.id]: 3 },
    system: { body: "demoted", revision: 1 }
  }, { parent: world.containers.shared });
  await reconcileDirectPermissions();
  assertKeyAbsent(world.containers.shared.pages.get(afterDemotion.id).ownership, world.bob.id);
});

test("a second GM tab or second reconcile cannot corrupt or consume the backup", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };

  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  const [first, second] = await Promise.all([
    reconcileDirectPermissions(),
    reconcileDirectPermissions()
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(world.backup().version, DIRECT_BACKUP_VERSION);
  assert.equal(world.backup().documents.shared.grants[world.alice.id].present, false);
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.alice.id), 3);

  const tabRead = structuredClone(world.backup());
  const third = await reconcileDirectPermissions();
  assert.equal(third.ok, true);
  assert.equal(third.changed, 0);
  assert.deepEqual(world.backup(), tabRead, "a second settings read must not consume the backup");
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.alice.id), 3);
});

test("backup v2 records identity, full prior maps and presence-aware grants", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0, [world.gm.id]: 3 };
  world.layout().ownership = { default: -1 };
  world.activity().ownership = { default: -1 };
  world.historyPage().ownership = { default: -1 };

  const captured = captureDirectBackup({
    shared: world.containers.shared,
    history: world.containers.history,
    ids: world.containers.ids,
    players: [world.alice.id, world.bob.id],
    gms: [world.gm.id]
  });
  assert.equal(captured.version, 2);
  assert.equal(captured.status, "active");
  assert.equal(captured.identity.worldId, game.world.id);
  assert.equal(captured.identity.sharedId, world.containers.ids.shared);
  assert.equal(captured.identity.layoutPageId, world.containers.ids.layoutPage);
  assert.equal(captured.identity.historyId, world.containers.ids.history);
  assert.equal(captured.identity.historyPageId, world.containers.ids.historyPage);
  assert.equal(captured.documents.layout.prior.default, -1);
  assert.ok(captured.documents.pages[world.activity().id], "activity page is captured");
  assert.ok(captured.documents.history, "history page is captured separately");
  assert.deepEqual(captured.documents.shared.grants, {});

  await enableDirect(world);
  const backup = world.backup();
  const sharedGrant = backup.documents.shared.grants[world.alice.id];
  assert.equal(sharedGrant.present, false);
  assert.equal(sharedGrant.applied, 3);
  assert.equal(backup.documents.layout.grants[world.alice.id].present, false);
  assert.deepEqual(backup.documents.pages[world.activity().id].grants.default, {
    present: true,
    value: -1,
    effective: -1,
    applied: 0,
    written: true
  });
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.alice.id), 3);
});

test("a v1 backup in settings can still be restored", async () => {
  const world = await makeWorld();
  const shared = world.containers.shared;
  const layout = world.layout();
  shared.ownership = { default: 0, [world.alice.id]: 3 };
  layout.ownership = { default: 0, [world.alice.id]: 3 };
  world.activity().ownership = { default: 0, [world.alice.id]: 0 };

  await game.settings.set(MODULE_ID, DIRECT_BACKUP_SETTING, {
    version: 1,
    at: 1,
    players: [world.alice.id],
    gms: [world.gm.id],
    shared: { default: 0 },
    history: { default: 0 },
    pages: {
      [layout.id]: { type: LAYOUT_TYPE, ownership: { default: 0 } },
      [world.activity().id]: { type: ACTIVITY_TYPE, ownership: { default: -1 } }
    }
  });

  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);
  const restored = await reconcileDirectPermissions();
  assert.equal(restored.ok, true);
  assert.equal(restored.restored, true);
  assertKeyAbsent(shared.ownership, world.alice.id);
  assertKeyAbsent(layout.ownership, world.alice.id);
  assert.equal(world.activity().ownership.default, -1);
  assertKeyAbsent(world.activity().ownership, world.alice.id);
  assert.equal(world.backup(), null);
});

test("a v1 backup upgraded after a later promotion deletes the old inferred OWNER grant", async () => {
  const world = await makeWorld(); // Bob is role 1 now; he was role 0 when v1 was written.
  const shared = world.containers.shared;
  const layout = world.layout();
  shared.ownership = { default: 0, [world.alice.id]: 3, [world.bob.id]: 3 };
  layout.ownership = { default: 0, [world.alice.id]: 3, [world.bob.id]: 3 };

  await game.settings.set(MODULE_ID, DIRECT_BACKUP_SETTING, {
    version: 1,
    at: 1,
    players: [world.alice.id], // v1 never saw promoted Bob
    gms: [world.gm.id],
    shared: { default: 0, [world.alice.id]: 2 },
    pages: {
      [layout.id]: {
        type: LAYOUT_TYPE,
        ownership: { default: 0, [world.alice.id]: 2 }
      }
    }
  });

  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);
  const restored = await reconcileDirectPermissions();
  assert.equal(restored.ok, true);
  assert.equal(restored.restored, true);
  assert.equal(shared.ownership[world.alice.id], 2,
    "a user in the v1 players list keeps the prior map's observer level");
  assertKeyAbsent(shared.ownership, world.bob.id,
    "Bob's current OWNER is recognized as the old setup's unrecorded grant and deleted");
  assert.equal(layout.ownership[world.alice.id], 2);
  assertKeyAbsent(layout.ownership, world.bob.id);
  assert.equal(world.backup(), null);
});

test("a v1 upgrade preserves a manual non-OWNER change instead of inferring a grant", async () => {
  const world = await makeWorld();
  const shared = world.containers.shared;
  const layout = world.layout();
  shared.ownership = { default: 0, [world.alice.id]: 3, [world.bob.id]: 2 };
  layout.ownership = { default: 0, [world.alice.id]: 3, [world.bob.id]: 2 };

  await game.settings.set(MODULE_ID, DIRECT_BACKUP_SETTING, {
    version: 1,
    at: 1,
    players: [world.alice.id],
    gms: [world.gm.id],
    shared: { default: 0, [world.alice.id]: 2 },
    pages: {
      [layout.id]: {
        type: LAYOUT_TYPE,
        ownership: { default: 0, [world.alice.id]: 2 }
      }
    }
  });

  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_RELAY);
  const restored = await reconcileDirectPermissions();
  assert.equal(restored.ok, true);
  assert.equal(shared.ownership[world.alice.id], 2);
  assert.equal(shared.ownership[world.bob.id], 2,
    "a manual observer level is not treated as the old OWNER grant");
  assert.equal(layout.ownership[world.bob.id], 2);
  assert.equal(world.backup(), null);
});

test("a human ownership change after setup is preserved by rollback", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  await enableDirect(world);
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.alice.id), 3);

  // The GM deliberately lowers Alice to observer while direct mode is active.
  await world.containers.shared.update({ ownership: { [world.alice.id]: 2 } });
  const reconciled = await reconcileDirectPermissions();
  assert.equal(reconciled.ok, true);
  assert.equal(world.containers.shared.ownership[world.alice.id], 2,
    "reconcile does not overwrite a later human change");

  await returnToRelay(world);
  assert.equal(world.containers.shared.ownership[world.alice.id], 2,
    "rollback preserves the human change instead of restoring the old level");
  assert.equal(world.backup(), null);
});

test("a deliberate GM downgrade to the recorded OBSERVER level survives every reconcile", async () => {
  // Exact reproduced defect: explicit OBSERVER -> direct grant OWNER -> GM restores OBSERVER.
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0, [world.alice.id]: 2 };
  world.layout().ownership = { default: 0, [world.alice.id]: 2 };

  await enableDirect(world);
  assert.equal(world.containers.shared.ownership[world.alice.id], 3);
  assert.deepEqual(world.backup().documents.shared.grants[world.alice.id], {
    present: true,
    value: 2,
    effective: 2,
    applied: 3,
    written: true
  }, "the first verified grant is durably marked");

  // The GM manually restores exactly the level Alice had before direct mode.
  await world.containers.shared.update({ ownership: { [world.alice.id]: 2 } });

  const updates = [];
  const shared = world.containers.shared;
  const originalUpdate = shared.update;
  shared.update = async (...args) => {
    updates.push(args);
    return originalUpdate.apply(shared, args);
  };
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const reconciled = await reconcileDirectPermissions();
      assert.equal(reconciled.ok, true);
      assert.equal(shared.ownership[world.alice.id], 2,
        "returning to the prior level after a verified write is a deliberate GM decision");
    }
  } finally {
    shared.update = originalUpdate;
  }
  assert.equal(updates.length, 0, "no document write is attempted against the GM's value");
  const kept = world.backup().documents.shared.grants[world.alice.id];
  assert.equal(kept.applied, 3, "the level we applied is still recorded");
  assert.equal(kept.written, true, "the completion marker remains durable");

  await returnToRelay(world);
  assert.equal(world.containers.shared.ownership[world.alice.id], 2,
    "rollback preserves the GM value because it no longer equals the applied level");
  assert.equal(world.backup(), null);
});

test("a deliberate GM change after a verified write is preserved on later reconciles", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  await enableDirect(world);

  // Explicit NONE is neither the prior state nor the level we applied.
  await world.containers.shared.update({ ownership: { [world.alice.id]: 0 } });
  const first = await reconcileDirectPermissions();
  assert.equal(first.ok, true);
  assert.equal(world.containers.shared.ownership[world.alice.id], 0);
  const second = await reconcileDirectPermissions();
  assert.equal(second.ok, true);
  assert.equal(world.containers.shared.ownership[world.alice.id], 0);
  assert.equal(world.backup().documents.shared.grants[world.alice.id].applied, 3);

  await returnToRelay(world);
  assert.equal(world.containers.shared.ownership[world.alice.id], 0,
    "rollback leaves the deliberate level in place");
  assert.equal(world.backup(), null);
});

test("a crash after the document write but before the marker adopts the applied grant", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };

  const writer = captureBackupWrites(world, { dropWritten: true });
  const first = await enableDirect(world);
  writer.restore();

  assert.equal(first.ok, true);
  assert.equal(world.containers.shared.ownership[world.alice.id], 3);
  assert.equal(world.backup().documents.shared.grants[world.alice.id].written, false,
    "the completion marker was never persisted");

  const marked = writer.snapshots.filter(snapshot => snapshot.written);
  assert.ok(marked.length >= 1, "a completion marker was attempted after the document write");
  assert.equal(marked[marked.length - 1].sharedOwnership[world.alice.id], 3,
    "the marker is only persisted after the document holds the applied level");
  const preWrite = writer.snapshots.find(snapshot => !snapshot.written);
  assert.ok(preWrite, "prior state was persisted before the first grant");
  assert.equal(Object.hasOwn(preWrite.sharedOwnership, world.alice.id), false);

  const shared = world.containers.shared;
  const originalUpdate = shared.update;
  let documentWrites = 0;
  shared.update = async (...args) => {
    documentWrites += 1;
    return originalUpdate.apply(shared, args);
  };
  let repaired;
  try {
    repaired = await reconcileDirectPermissions();
  } finally {
    shared.update = originalUpdate;
  }
  assert.equal(repaired.ok, true);
  assert.equal(documentWrites, 0, "the applied grant is adopted instead of being granted again");
  const grant = world.backup().documents.shared.grants[world.alice.id];
  assert.equal(grant.written, true);
  assert.equal(grant.applied, 3);

  await returnToRelay(world);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.alice.id);
});

test("a revocation whose marker was lost settles and regrants after promotion", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  await enableDirect(world);

  world.alice.role = 0;
  const writer = captureBackupWrites(world, { dropWritten: true });
  const demoted = await reconcileDirectPermissions();
  writer.restore();

  assert.equal(demoted.ok, true);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.alice.id);
  const crashed = world.backup().documents.shared.grants[world.alice.id];
  assert.equal(crashed.applied, 3, "the delete landed but its marker was lost");
  assert.equal(crashed.written, true, "the earlier verified grant marker still stands");

  // The next reconcile sees the absent key for an unmanaged user and settles the revocation.
  const settled = await reconcileDirectPermissions();
  assert.equal(settled.ok, true);
  assert.equal(world.backup().documents.shared.grants[world.alice.id].applied, null);
  assert.equal(world.backup().documents.shared.grants[world.alice.id].written, true);

  // Promotion reuses the same first-recorded prior state and grants again.
  world.alice.role = 1;
  await reconcileDirectPermissions();
  assert.equal(world.containers.shared.ownership[world.alice.id], 3);
  await returnToRelay(world);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.alice.id);
});

test("a real interrupted first write is retried and verified documents adopt their markers", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  const shared = world.containers.shared;
  const layout = world.layout();

  const originalSharedUpdate = shared.update;
  const originalLayoutUpdate = layout.update;
  let sharedUpdates = 0;
  let layoutUpdates = 0;
  shared.update = async () => {
    sharedUpdates += 1;
    throw new Error("simulated interrupted first write");
  };
  layout.update = async (changes, options) => {
    layoutUpdates += 1;
    return originalLayoutUpdate.call(layout, changes, options);
  };

  const writer = captureBackupWrites(world, { throwAfter: 1 });
  await assert.rejects(enableDirect(world), /simulated client death/);
  writer.restore();
  shared.update = async (...args) => {
    sharedUpdates += 1;
    return originalSharedUpdate.call(shared, ...args);
  };

  assert.equal(sharedUpdates, 1, "the first parent write was attempted once");
  assert.equal(layoutUpdates, 1, "the layout write verified before the interruption");
  assert.equal(Object.hasOwn(shared.ownership, world.alice.id), false,
    "the failed parent write left the prior state untouched");
  assert.equal(layout.ownership[world.alice.id], 3);
  assert.equal(writer.snapshots.some(snapshot => snapshot.written), false,
    "an interrupted setup never persisted a completion marker");
  assert.equal(world.backup().documents.shared.grants[world.alice.id].written, false);

  const retried = await reconcileDirectPermissions();
  assert.equal(retried.ok, true);
  assert.equal(shared.ownership[world.alice.id], 3, "the interrupted grant is retried");
  assert.equal(sharedUpdates, 2, "the retry writes the parent exactly once");
  assert.equal(layoutUpdates, 1, "the verified layout grant is adopted, not rewritten");
  const sharedGrant = world.backup().documents.shared.grants[world.alice.id];
  assert.equal(sharedGrant.applied, 3);
  assert.equal(sharedGrant.written, true);
  assert.equal(world.backup().documents.layout.grants[world.alice.id].written, true);
});

test("a failed document write is never marked written while verified ones are", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0 };
  world.layout().ownership = { default: 0 };
  const history = world.historyPage();
  history.ownership = { default: -1 };
  const originalUpdate = history.update.bind(history);
  history.update = async () => { throw new Error("simulated protection failure"); };

  const writer = captureBackupWrites(world);
  const failed = await enableDirect(world);
  writer.restore();
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "setupIncomplete");

  const marked = writer.snapshots.filter(snapshot => snapshot.written);
  assert.ok(marked.length >= 1, "verified documents persist their completion markers");
  const last = marked[marked.length - 1].backup;
  assert.equal(last.documents.shared.grants[world.alice.id].written, true,
    "the verified parent grant is marked");
  assert.equal(Object.values(last.documents.history.grants).some(grant => grant.written === true),
    false, "the failed history write is not marked");
  assert.equal(world.backup(), null, "the clean rollback consumes the setup backup");

  history.update = originalUpdate;
  const retried = await reconcileDirectPermissions();
  assert.equal(retried.ok, true);
  assert.equal(world.containers.shared.ownership[world.alice.id], 3);
});

test("a user removed from the world is not revived by rollback", async () => {
  const world = await makeWorld();
  world.containers.shared.ownership = { default: 0, [world.bob.id]: 2 };
  world.layout().ownership = { default: 0, [world.bob.id]: 2 };
  await enableDirect(world);
  assert.equal(ownershipLevel(ownershipOf(world.containers.shared), world.bob.id), 3);

  world.setUsers([world.gm, world.alice]);
  const reconciled = await reconcileDirectPermissions();
  assert.equal(reconciled.ok, true);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.bob.id,
    "a removed user loses the grant during reconcile");
  assertKeyAbsent(ownershipOf(world.layout()), world.bob.id);

  await returnToRelay(world);
  assertKeyAbsent(ownershipOf(world.containers.shared), world.bob.id,
    "rollback does not restore access for a removed user");
  assertKeyAbsent(ownershipOf(world.layout()), world.bob.id);
  assert.equal(world.backup(), null);
});

test("the setup status helper names the risk and excludes role 0", async () => {
  const gm = makeUser(testId("StatusGM"), { isGM: true, name: "GM" });
  const alice = makeUser(testId("StatusAlice"), { name: "Alice", role: 1 });
  const trusted = makeUser(testId("StatusTrusted"), { name: "Tia", role: 2 });
  const bob = makeUser(testId("StatusBob"), { name: "Bob", role: 0 });
  const status = directModeSetupStatus({ users: [gm, alice, trusted, bob] });

  assert.deepEqual(status.keys, {
    warning: "JN.Settings.WriteModeWarning",
    participants: "JN.Settings.WriteModeParticipants"
  });
  assert.deepEqual(status.playerIds, [alice.id, trusted.id]);
  assert.deepEqual(status.excludedUserIds, [bob.id]);
  assert.equal(status.playerCount, 2);
  assert.match(status.text.en.warning, /ENTIRE Main desk/);
  assert.match(status.text.en.participants, /role Player or higher/);
  assert.match(status.text.en.participants, /not included/);
  assert.match(status.text.ru.warning, /ВЕСЬ общий стол/);
  assert.match(status.text.ru.participants, /«Игрок»/);
  assert.match(status.text.ru.participants, /не включаются/);
});
