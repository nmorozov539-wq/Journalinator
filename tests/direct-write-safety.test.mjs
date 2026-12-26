import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
/**
 * Direct-write safety regressions.
 *
 * A direct save used to reuse `commitSharedGraph`, whose failure path restores a snapshot of the
 * whole layout and every touched note. In a two-writer world that rollback silently undoes a
 * change another player made after the snapshot. These tests pin the narrow contract instead:
 *
 * - a failed page write never restores unrelated cards, notes or fields;
 * - a geometry failure after a durable body write is reported as a partial save and repaired
 *   with one narrow retry, never by rolling the body back;
 * - a routine successful save keeps one replaceable claim per session, while every stale attempt
 *   keeps a unique unresolved claim that a later save from the same tab cannot overwrite.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { commitSharedGraph } from "../scripts/socket/core.mjs";
import { commitDirectWrite } from "../scripts/socket/direct-persistence.mjs";
import { applyFoundryChanges, readLinks } from "../scripts/board/link-store.mjs";
import { planDeleteLink } from "../scripts/board/link-write.mjs";
import {
  handleDirectBegin, handleDirectEnd, handleDirectSave, handleDirectState, resetDirectEditorForTests,
  setDirectSaveSettleMsForTests
} from "../scripts/socket/direct-editor.mjs";
import { createV2NotePage } from "../scripts/socket/handlers/notes.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const ATTACHMENT = {
  mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
};
const CLAIM_KEY_RE = /^[A-Za-z0-9_-]{1,100}$/;

function noteFields(body = "base") {
  return {
    schemaVersion: 2,
    body,
    revision: 0,
    layout: "plain",
    skin: SKIN,
    attachment: ATTACHMENT,
    links: [],
    authorId: "",
    createdAt: 0,
    updatedAt: 0,
    deleted: null,
    lastSave: null,
    saveClaims: {}
  };
}

async function makeNote(shared, body = "base") {
  return JournalEntryPage.create({
    name: `safety-${body}`,
    type: `${MODULE_ID}.note`,
    system: noteFields(body)
  }, { parent: shared });
}

async function setup() {
  const gm = makeUser("SafetyGM0000001", { isGM: true, name: "GM" });
  const alice = makeUser("SafetyAlice001", { name: "Alice" });
  const bob = makeUser("SafetyBob00001", { name: "Bob" });
  const env = installFoundry({ user: alice, users: [gm, alice, bob] });
  const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
  const shared = containers.shared;
  const layout = shared.pages.get(containers.ids.layoutPage);
  const note = await makeNote(shared);
  const other = await makeNote(shared, "other");
  layout.system.cards[note.id] = { x: 5, y: 6, rotation: 0, ports: [] };
  layout.system.cards[other.id] = { x: 2, y: 2, rotation: 0, ports: [] };
  resetDirectEditorForTests();
  setDirectSaveSettleMsForTests(0);
  return { env, containers, shared, layout, note, other, alice, bob, gm };
}

function begin(shared, note, session, userId) {
  return handleDirectBegin(shared, { noteId: note.id, clientSessionId: session },
    `begin-${session}`, userId);
}

function save(shared, note, grant, userId, overrides = {}) {
  return handleDirectSave(shared, {
    noteId: note.id,
    lease: grant.lease,
    sequence: 1,
    baseRevision: note.system.revision,
    body: "writer A text",
    geometry: null,
    eventIds: [],
    ...overrides
  }, overrides.requestId ?? "save-safety", userId);
}

/** Simulates another player changing card B after our snapshot but before our write fails. */
function competingMove(layout, cardId, value = 99) {
  layout.system.cards[cardId].x = value;
}

function canonicalClaims(page) {
  return Object.entries(page.system.saveClaims ?? {})
    .filter(([key, value]) => value && typeof value === "object" && (value.id ?? key) === key);
}

test("broad commitSharedGraph rollback preserves a competing later card move", async () => {
  // A failed multi-write must compensate only its own layout path and never restore a whole
  // layout snapshot over another writer's later move.
  const { layout, note, other } = await setup();
  const original = note.update.bind(note);
  let firstWrite = true;
  note.update = async changes => {
    if (!firstWrite) return original(changes);
    firstWrite = false;
    competingMove(layout, other.id);
    throw new Error("not authorized to update this journal entry");
  };
  try {
    const applied = await commitSharedGraph({
      label: "test direct note body save",
      layout,
      layoutChanges: { [`system.cards.${note.id}.x`]: 30 },
      pageWrites: [[note, { "system.body": "writer A text" }]],
      pages: [note]
    });
    assert.equal(applied.ok, false);
    assert.equal(applied.rolledBack, true);
    assert.equal(layout.system.cards[other.id].x, 99,
      "the competing later move survives compensation");
    assert.equal(layout.system.cards[note.id].x, 5,
      "only this operation's applied layout path is restored");
    assert.equal(note.system.body, "base", "the failed page write never landed");
  } finally {
    note.update = original;
  }
});

test("a failed body write does not rewrite unrelated keyed link state", async () => {
  const { layout, note } = await setup();
  note.system.linkStorageVersion = 1;
  note.system.linkMap = { kept: { id: "kept", targetId: "T1" } };
  note.system.linkTombstones = { old: { at: 1, by: "", reason: "deleted" } };
  note.system.linkMigration = { version: 1, from: 0, at: 1, by: "", count: 1, ids: ["kept"] };
  const original = note.update.bind(note);
  let firstWrite = true;
  note.update = async changes => {
    if (!firstWrite) return original(changes);
    firstWrite = false;
    note.system.linkMap = { leaked: { id: "leaked", targetId: "T2" } };
    note.system.linkTombstones = { ...note.system.linkTombstones, leakedOld: { at: 2, by: "", reason: "deleted" } };
    throw new Error("page write rejected");
  };
  try {
    const applied = await commitSharedGraph({
      label: "keyed rollback test",
      layout,
      layoutChanges: { [`system.cards.${note.id}.x`]: 30 },
      pageWrites: [[note, { "system.body": "unused" }]],
      pages: [note]
    });
    assert.equal(applied.ok, false);
    assert.equal(applied.rolledBack, true);
    assert.deepEqual(Object.keys(note.system.linkMap), ["leaked"],
      "the failed page write's unrelated keyed state is not restored from a snapshot");
    assert.equal(note.system.linkTombstones.leakedOld?.reason, "deleted");
    assert.equal(note.system.linkTombstones.old?.at, 1);
    assert.equal(note.system.linkStorageVersion, 1);
    assert.equal(layout.system.cards[note.id].x, 5,
      "the successfully applied layout path is still compensated");
  } finally {
    note.update = original;
  }
});

test("a failed page write compensates only cut-shaped keyed link removals and tombstones", async () => {
  const { layout, note, other } = await setup();
  note.system.linkStorageVersion = 1;
  note.system.linkMap = {
    cutLink: { id: "cutLink", targetId: other.id, sourceAnchorId: "main", targetAnchorId: "main", routeAnchors: [] },
    keepLink: { id: "keepLink", targetId: other.id, sourceAnchorId: "main", targetAnchorId: "main", routeAnchors: [] }
  };
  note.system.linkTombstones = { oldTomb: { at: 1, by: "peer", reason: "deleted" } };
  note.system.linkMigration = {
    version: 1, from: 0, at: 1, by: "", count: 2, ids: ["cutLink", "keepLink"]
  };
  const cut = planDeleteLink(note, "cutLink",
    { at: 100, by: "alice", reason: "cut" }, { at: 100, by: "alice" });
  assert.equal(cut.ok, true);
  const originalOtherUpdate = other.update.bind(other);
  other.update = async () => {
    await layout.update({ [`system.cards.${other.id}.x`]: 77 });
    await note.update({
      "system.linkMap.competingLink": { id: "competingLink", targetId: other.id },
      "system.linkTombstones.competingTomb": { at: 200, by: "bob", reason: "cut" }
    });
    throw new Error("injected page failure");
  };
  try {
    const applied = await commitSharedGraph({
      label: "cut-shaped rollback",
      layout,
      layoutChanges: { [`system.cards.${note.id}.x`]: 30 },
      pageWrites: [[note, cut.changes], [other, { "system.body": "must not land" }]],
      pages: [note, other]
    });
    assert.equal(applied.ok, false);
    assert.equal(applied.rolledBack, true);
  } finally {
    other.update = originalOtherUpdate;
  }
  const links = readLinks(note);
  assert.ok(links.some(link => link.id === "cutLink"), "the cut link is restored");
  assert.ok(links.some(link => link.id === "keepLink"), "the untouched link survives");
  assert.ok(links.some(link => link.id === "competingLink"),
    "another writer's interleaved link survives");
  assert.equal(note.system.linkTombstones.cutLink, undefined,
    "the operation's cut tombstone is removed");
  assert.equal(note.system.linkTombstones.oldTomb?.at, 1);
  assert.equal(note.system.linkTombstones.competingTomb?.by, "bob",
    "another writer's interleaved tombstone survives");
  assert.equal(layout.system.cards[note.id].x, 5, "its own card path is restored");
  assert.equal(layout.system.cards[other.id].x, 77,
    "the interleaved card write survives");
  assert.equal(other.system.body, "other", "the failed page write never landed");
});

test("a refused first layout write performs no rollback write", async () => {
  for (const refusal of [null, false]) {
    const { layout, note, other } = await setup();
    const original = layout.update.bind(layout);
    let calls = 0;
    layout.update = async () => {
      calls += 1;
      competingMove(layout, other.id);
      return refusal;
    };
    try {
      const applied = await commitSharedGraph({
        label: "rejected layout test",
        layout,
        layoutChanges: { [`system.cards.${note.id}.x`]: 30 },
        pageWrites: [[note, { "system.body": "writer A text" }]],
        pages: [note]
      });
      assert.equal(applied.ok, false);
      assert.equal(applied.rolledBack, true, "nothing applied needs no compensation");
    } finally {
      layout.update = original;
    }
    assert.equal(calls, 1, `a ${refusal} layout refusal must not trigger a rollback write`);
    assert.equal(note.system.body, "base");
    assert.equal(layout.system.cards[note.id].x, 5);
    assert.equal(layout.system.cards[other.id].x, 99, "competing change survives refusal");
  }
});

test("a rollback conflict is reported honestly instead of overwriting competition", async () => {
  const { layout, note, other } = await setup();
  const original = note.update.bind(note);
  note.update = async () => {
    layout.system.cards[note.id].x = 99;
    await layout.update({ [`system.cards.${other.id}.x`]: 77 });
    throw new Error("injected page failure");
  };
  try {
    const applied = await commitSharedGraph({
      label: "conflicting rollback test",
      layout,
      layoutChanges: { [`system.cards.${note.id}.x`]: 30 },
      pageWrites: [[note, { "system.body": "writer A text" }]],
      pages: [note]
    });
    assert.equal(applied.ok, false);
    assert.equal(applied.rolledBack, false, "the conflicting path makes rollback incomplete");
  } finally {
    note.update = original;
  }
  assert.equal(layout.system.cards[note.id].x, 99,
    "a competing change on the applied path is never overwritten");
  assert.equal(layout.system.cards[other.id].x, 77);
  assert.equal(note.system.body, "base");
});

test("a class TypeDataModel layout system compensates through detached plain snapshots", async () => {
  const { layout, note, other } = await setup();
  const originalDeepClone = foundry.utils.deepClone;
  const isPlain = value => {
    if (!value || typeof value !== "object") return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  };
  foundry.utils.deepClone = value => isPlain(value) || Array.isArray(value)
    ? structuredClone(value) : value;
  class SyntheticTypeDataModel {
    constructor(data) { Object.assign(this, data); }
    toObject() { return structuredClone({ ...this }); }
  }
  layout.system = new SyntheticTypeDataModel(layout.system);
  layout.system.cards[note.id].x = 1;
  layout.system.cards[other.id].y = 2;
  const originalLayoutUpdate = layout.update.bind(layout);
  layout.update = async changes => {
    // Model Foundry's in-place model update: cloneValue leaves the class instance aliased.
    applyFoundryChanges(layout.system, changes);
    return layout;
  };
  const originalNoteUpdate = note.update.bind(note);
  note.update = async () => {
    layout.system.cards[other.id].y = 21;
    throw new Error("injected page refusal");
  };
  try {
    const applied = await commitSharedGraph({
      label: "class model rollback",
      layout,
      layoutChanges: { [`system.cards.${note.id}.x`]: 7 },
      pageWrites: [[note, { "system.body": "never lands" }]],
      pages: [note]
    });
    assert.equal(applied.ok, false);
    assert.equal(applied.rolledBack, true);
  } finally {
    layout.update = originalLayoutUpdate;
    note.update = originalNoteUpdate;
    foundry.utils.deepClone = originalDeepClone;
  }
  assert.equal(layout.system.cards[note.id].x, 1,
    "the applied class-model path is restored from plain snapshots");
  assert.equal(layout.system.cards[other.id].y, 21,
    "the competing class-model write survives");
  assert.equal(note.system.body, "base");
});

test("rollback does not recreate a card-map ancestor removed by a competing write", async () => {
  const { layout, note } = await setup();
  const original = note.update.bind(note);
  note.update = async () => {
    delete layout.system.cards;
    throw new Error("injected page refusal");
  };
  try {
    const applied = await commitSharedGraph({
      label: "missing ancestor rollback",
      layout,
      layoutChanges: { [`system.cards.-=${note.id}`]: null },
      pageWrites: [[note, { "system.body": "never lands" }]],
      pages: [note]
    });
    assert.equal(applied.ok, false);
    assert.equal(applied.rolledBack, false, "the vanished ancestor is a rollback conflict");
  } finally {
    note.update = original;
  }
  assert.equal(Object.hasOwn(layout.system, "cards"), false,
    "compensation never recreates a partial card map after its ancestor vanished");
  assert.equal(note.system.body, "base");
});

test("a failed direct note write leaves a competing card move and reports a rejection", async () => {
  const { shared, layout, note, other, alice } = await setup();
  const grant = await begin(shared, note, "safety-writer-a", alice.id);
  const original = note.update.bind(note);
  let layoutWrites = 0;
  const originalLayoutUpdate = layout.update.bind(layout);
  layout.update = async changes => {
    layoutWrites += 1;
    return originalLayoutUpdate(changes);
  };
  note.update = async () => {
    competingMove(layout, other.id);
    throw new Error("not authorized to update this journal entry");
  };
  try {
    const reply = await save(shared, note, grant, alice.id, {
      geometry: { x: 30, y: 40 }
    });
    assert.equal(reply.type, "noteSaveRejected");
    assert.equal(layout.system.cards[other.id].x, 99,
      "another writer's later move must survive a failed save");
    assert.equal(note.system.body, "base", "the rejected body never landed");
    assert.equal(note.system.revision, 0);
    assert.equal(layout.system.cards[note.id].x, 5, "no geometry after a failed body write");
    assert.equal(layoutWrites, 0, "the direct path must not touch geometry before the body");
  } finally {
    note.update = original;
    layout.update = originalLayoutUpdate;
  }
});

test("commitDirectWrite applies the page first and never restores a snapshot", async () => {
  const { layout, note, other } = await setup();
  const original = note.update.bind(note);
  note.update = async () => {
    competingMove(layout, other.id);
    throw new Error("permission denied");
  };
  try {
    const outcome = await commitDirectWrite({
      pages: [[note, { "system.body": "writer A text" }]],
      layout,
      layoutChanges: { [`system.cards.${note.id}.x`]: 30 }
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.partial, false);
    assert.deepEqual(outcome.applied, { pages: [], layout: false });
    assert.equal(outcome.failed.target, "page");
    assert.equal(outcome.failed.reason, "forbidden");
    assert.equal(layout.system.cards[other.id].x, 99);
    assert.equal(layout.system.cards[note.id].x, 5);
  } finally {
    note.update = original;
  }
});

test("a geometry failure after a durable body is a partial save, retried once", async () => {
  const { shared, layout, note, other, alice } = await setup();
  const grant = await begin(shared, note, "safety-geometry-fail", alice.id);
  const originalLayoutUpdate = layout.update.bind(layout);
  let attempts = 0;
  layout.update = async () => {
    attempts += 1;
    competingMove(layout, other.id);
    throw new Error("permission denied");
  };
  try {
    const reply = await save(shared, note, grant, alice.id, {
      geometry: { x: 30, y: 40 }
    });
    assert.equal(reply.type, "noteSaveAck");
    assert.equal(reply.partial, true);
    assert.equal(reply.geometryPending, true);
    assert.equal(reply.failed?.target, "layout");
    assert.equal(attempts, 2, "the narrow geometry write is retried exactly once");
    assert.equal(note.system.body, "writer A text", "the body is durable");
    assert.equal(note.system.revision, 1);
    assert.equal(layout.system.cards[other.id].x, 99,
      "a failed geometry repair must not revert another writer's move");
    assert.equal(layout.system.cards[note.id].x, 5, "geometry is still pending");
  } finally {
    layout.update = originalLayoutUpdate;
  }
});

test("a geometry retry that succeeds reports a normal acknowledgement", async () => {
  const { shared, layout, note, other, alice } = await setup();
  const grant = await begin(shared, note, "safety-geometry-retry", alice.id);
  const originalLayoutUpdate = layout.update.bind(layout);
  let attempts = 0;
  layout.update = async changes => {
    attempts += 1;
    if (attempts === 1) {
      competingMove(layout, other.id);
      throw new Error("temporary layout failure");
    }
    return originalLayoutUpdate(changes);
  };
  try {
    const reply = await save(shared, note, grant, alice.id, {
      geometry: { x: 30, y: 40 }
    });
    assert.equal(reply.type, "noteSaveAck");
    assert.equal(reply.partial, undefined);
    assert.equal(reply.geometryPending, undefined);
    assert.equal(attempts, 2);
    assert.equal(note.system.body, "writer A text");
    assert.equal(layout.system.cards[note.id].x, 30);
    assert.equal(layout.system.cards[note.id].y, 40);
    assert.equal(layout.system.cards[other.id].x, 99, "the competing move survives");
  } finally {
    layout.update = originalLayoutUpdate;
  }
});

test("a body-only save never touches the layout", async () => {
  const { shared, layout, note, alice } = await setup();
  const grant = await begin(shared, note, "safety-no-geometry", alice.id);
  const originalLayoutUpdate = layout.update.bind(layout);
  let writes = 0;
  layout.update = async () => {
    writes += 1;
    throw new Error("layout must not be written");
  };
  try {
    const reply = await save(shared, note, grant, alice.id);
    assert.equal(reply.type, "noteSaveAck");
    assert.equal(reply.revision, 1);
    assert.equal(note.system.body, "writer A text");
    assert.equal(writes, 0);
  } finally {
    layout.update = originalLayoutUpdate;
  }
});

test("one routine claim per session while stale attempts stay unique", async () => {
  const { shared, note, alice } = await setup();
  const grant = await begin(shared, note, "safety-same-session", alice.id);
  const first = await save(shared, note, grant, alice.id, {
    requestId: "attempt-one",
    sequence: 1,
    baseRevision: 0,
    body: "first body"
  });
  assert.equal(first.type, "noteSaveAck");
  const second = await save(shared, note, grant, alice.id, {
    requestId: "attempt-two",
    sequence: 2,
    baseRevision: 1,
    body: "second body"
  });
  assert.equal(second.type, "noteSaveAck");

  let claims = canonicalClaims(note);
  assert.equal(claims.length, 1, "the latest successful save replaces this session's claim");
  const [routineKey, routineClaim] = claims[0];
  assert.equal(routineKey, "safety-same-session");
  assert.match(routineKey, CLAIM_KEY_RE);
  assert.equal(routineClaim.id, routineKey);
  assert.equal(routineClaim.body, "second body");
  assert.equal(routineClaim.element, undefined);
  assert.equal(routineClaim.clientSessionId, "safety-same-session");
  assert.equal(routineClaim.sequence, 2);
  assert.equal(routineClaim.baseRevision, 1);
  assert.equal(routineClaim.revision, 2);
  assert.equal(routineClaim.authorId, alice.id);
  assert.equal(routineClaim.outcome, "saved");
  assert.equal(routineClaim.routine, true);
  assert.equal(routineClaim.unresolved, false);
  assert.equal(typeof routineClaim.bodyHash, "string");
  assert.equal(typeof routineClaim.at, "number");

  // A losing attempt from the same session gets its own unresolved copy.
  const stale = await save(shared, note, grant, alice.id, {
    requestId: "attempt-three",
    sequence: 3,
    baseRevision: 0,
    body: "losing body"
  });
  assert.equal(stale.type, "noteSaveRejected");
  claims = canonicalClaims(note);
  assert.equal(claims.length, 2, "the routine claim and the unique stale claim both remain");
  const [staleKey, staleClaim] = claims.find(([, claim]) => claim.requestId === "attempt-three");
  assert.notEqual(staleKey, routineKey);
  assert.match(staleKey, CLAIM_KEY_RE);
  assert.equal(staleClaim.body, "losing body");
  assert.equal(staleClaim.outcome, "stale");
  assert.equal(staleClaim.unresolved, true);

  const grantAgain = await begin(shared, note, "safety-same-session", alice.id);
  assert.equal(grantAgain.saveClaims.length, 2, "begin exposes the normalized claim array");
});

test("claim keys stay path-safe for unusual session and request ids", async () => {
  const { shared, note, alice } = await setup();
  const session = "session.with dots/and spaces";
  const grant = await begin(shared, note, session, alice.id);
  const reply = await save(shared, note, grant, alice.id, {
    requestId: "request.with dots/and spaces",
    sequence: 1,
    baseRevision: 0,
    body: "odd ids"
  });
  assert.equal(reply.type, "noteSaveAck");
  const claims = canonicalClaims(note);
  assert.equal(claims.length, 1);
  const [key, claim] = claims[0];
  assert.match(key, CLAIM_KEY_RE);
  assert.equal(claim.id, key);
  assert.equal(claim.body, "odd ids");
});

test("begin and state replies expose caller-safe claim clones", async () => {
  const { shared, note, alice } = await setup();
  const grant = await begin(shared, note, "safety-clone", alice.id);
  await save(shared, note, grant, alice.id, {
    requestId: "clone-request",
    sequence: 1,
    baseRevision: 0,
    body: "clone me"
  });
  const granted = await begin(shared, note, "safety-clone", alice.id);
  assert.equal(Array.isArray(granted.saveClaims), true);
  assert.equal(granted.saveClaims.length, 1);
  assert.equal(granted.saveClaims[0].body, "clone me");
  granted.saveClaims[0].body = "mutated";
  assert.equal(note.system.saveClaims[granted.saveClaims[0].id].body, "clone me");

  const state = handleDirectState(shared, { noteId: note.id }, "state-clone", alice.id);
  assert.equal(Array.isArray(state.notes[0].saveClaims), true);
  assert.equal(state.notes[0].saveClaims.length, 1);
  state.notes[0].saveClaims[0].body = "mutated again";
  assert.equal(note.system.saveClaims[granted.saveClaims[0].id].body, "clone me");

  // Existing reply fields are unchanged by the added claim array.
  assert.equal(state.notes[0].noteId, note.id);
  assert.equal(state.notes[0].revision, 1);
  assert.equal(state.notes[0].body, "clone me");
});

test("claim retention keeps 32 newest claims, drops expired ones and protects unresolved", async () => {
  const { shared, note, alice } = await setup();
  const now = Date.now();
  const expired = now - 20 * 24 * 60 * 60 * 1000;
  const claims = {};
  for (let index = 0; index < 40; index++) {
    const key = `old${index}`;
    claims[key] = {
      id: key, requestId: `old-${index}`, clientSessionId: "old-session", sequence: index,
      baseRevision: 0, revision: 1, bodyHash: "00000000", body: `old body ${index}`,
      authorId: alice.id, at: now - index * 1000, outcome: "saved"
    };
  }
  // One old, unresolved recovery copy must survive both the cap and the TTL.
  claims.unresolved = {
    ...claims.old0, id: "unresolved", requestId: "unresolved-request", at: expired,
    body: "unresolved body", unresolved: true
  };
  note.system.saveClaims = claims;

  const grant = await begin(shared, note, "safety-retention", alice.id);
  const reply = await save(shared, note, grant, alice.id, {
    requestId: "retention-request",
    sequence: 1,
    baseRevision: 0,
    body: "fresh body"
  });
  assert.equal(reply.type, "noteSaveAck");
  const kept = canonicalClaims(note);
  assert.equal(kept.some(([key]) => key === "unresolved"), true,
    "an unresolved claim is never pruned");
  assert.equal(kept.some(([key]) => key === "old39"), false, "expired claims are dropped");
  assert.ok(kept.length <= 33, `bounded claim count, got ${kept.length}`);
  assert.equal(kept.some(([, claim]) => claim.body === "fresh body"), true);
});

test("a stale save preserves the losing body with an explicit stale outcome", async () => {
  const { shared, note, other, alice, bob } = await setup();
  const firstGrant = await begin(shared, note, "safety-newer", alice.id);
  const newer = await save(shared, note, firstGrant, alice.id, {
    requestId: "newer", sequence: 1, baseRevision: 0, body: "newer body"
  });
  assert.equal(newer.type, "noteSaveAck");
  await handleDirectEnd(shared, { noteId: note.id, lease: firstGrant.lease }, "end-newer", alice.id);
  const stale = await save(shared, note, await begin(shared, note, "safety-stale", bob.id), bob.id, {
    requestId: "stale", sequence: 1, baseRevision: 0, body: "stale body"
  });
  assert.equal(stale.type, "noteSaveRejected");
  assert.equal(stale.reason, "staleRevision");
  assert.equal(note.system.body, "newer body");
  const claim = Object.values(note.system.saveClaims)
    .find(entry => entry?.requestId === "stale");
  assert.ok(claim, "the losing text is stored as a claim");
  assert.equal(claim.body, "stale body");
  assert.equal(claim.outcome, "stale");
  assert.equal(claim.revision, 1);
  assert.ok(other);
});

test("creation retry reuses the page and never resets a newer card position", async () => {
  const { shared, layout, alice } = await setup();
  const fields = { body: "created", layout: "plain", skin: SKIN, x: 10, y: 10 };
  const created = await createV2NotePage(shared, fields, alice.id, {
    requestId: "CreationRetry0001", source: "create"
  });
  assert.ok(created.page);
  layout.system.cards[created.page.id].x = 500;
  layout.system.cards[created.page.id].y = 600;

  const replayed = await createV2NotePage(shared, fields, alice.id, {
    requestId: "CreationRetry0001", source: "create"
  });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.page.id, created.page.id, "no second page is allocated");
  assert.equal(layout.system.cards[created.page.id].x, 500,
    "a retry must not revert a newer position");
  assert.equal(layout.system.cards[created.page.id].y, 600);

  // Only a truly missing card is rebuilt, and it is not a rollback of a newer position.
  delete layout.system.cards[created.page.id];
  const repaired = await createV2NotePage(shared, fields, alice.id, {
    requestId: "CreationRetry0001", source: "create"
  });
  assert.equal(repaired.replayed, true);
  assert.equal(repaired.page.id, created.page.id);
  assert.ok(layout.system.cards[created.page.id], "the missing card is rebuilt");
  const notePages = [...shared.pages.values()]
    .filter(page => page.type === `${MODULE_ID}.note`);
  assert.equal(notePages.length, 3, "two setup notes plus exactly one created note");
});
