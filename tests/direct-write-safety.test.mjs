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

test("broad commitSharedGraph rollback destroys a competing later card move", async () => {
  // Proof of the old behaviour this ticket removes. Kept as a regression witness: if someone
  // reintroduces snapshot rollback on the direct path this scenario becomes reachable again.
  const { shared, layout, note, other, alice } = await setup();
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
    assert.equal(applied.rolledBack, true, "the old rollback reported success");
    assert.equal(layout.system.cards[other.id].x, 2,
      "the snapshot rollback reverted another writer's later move");
    assert.equal(note.system.body, "base", "and our own body never landed");
  } finally {
    note.update = original;
  }
  assert.ok(shared);
  assert.ok(alice);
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
