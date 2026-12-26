import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";
import {
  handleDirectBegin, handleDirectResolveClaim, handleDirectSave, handleDirectState,
  normalizedSaveClaims, resetDirectEditorForTests, saveClaimStatus,
  setDirectSaveClaimLimitsForTests, setDirectSaveSettleMsForTests
} from "../scripts/socket/direct-editor.mjs";
import {
  SAVE_CLAIM_BYTE_BUDGET, claimStoreByteSize, normalizeSaveClaims
} from "../scripts/editor/save-claims.mjs";

const gm = makeUser("ClaimsGM000000001", { isGM: true, name: "GM" });
const alice = makeUser("ClaimsAlice00001", { name: "Alice" });
const bob = makeUser("ClaimsBob0000001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
await reconcileDirectPermissions();
const shared = containers.shared;
const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

function freshEnvironment() {
  resetDirectEditorForTests();
  setDirectSaveSettleMsForTests(0);
}

async function makeNote(body = "base") {
  return JournalEntryPage.create({
    name: "claims-note",
    type: `${MODULE_ID}.note`,
    system: {
      schemaVersion: 2, body, revision: 0, layout: "plain", skin: SKIN,
      attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
      links: [], authorId: alice.id, createdAt: Date.now(), updatedAt: Date.now(), deleted: null
    }
  }, { parent: shared });
}

function begin(note, session, userId = alice.id) {
  return handleDirectBegin(shared, {
    noteId: note.id,
    clientSessionId: session
  }, `begin-${session}`, userId);
}

function save(note, grant, body, {
  sequence = 1, baseRevision = note.system.revision, userId = alice.id, requestId = "save-request"
} = {}) {
  return handleDirectSave(shared, {
    noteId: note.id,
    lease: grant.lease,
    sequence,
    baseRevision,
    body,
    geometry: null,
    eventIds: []
  }, requestId, userId);
}

function claimEntries(note) {
  return Object.entries(note.system.saveClaims ?? {})
    .map(([key, value]) => ({ key, ...value }));
}

function staleClaim({ key, body, at = Date.now(), overrides = {} }) {
  return {
    id: key,
    requestId: `request-${key}`,
    clientSessionId: `session-${key}`,
    sequence: 1,
    baseRevision: 0,
    revision: 1,
    bodyHash: "",
    body,
    authorId: alice.id,
    at,
    outcome: "stale",
    routine: false,
    unresolved: true,
    ...overrides
  };
}

test("32 routine saves of a 12 KB body keep one bounded claim for that session", async () => {
  freshEnvironment();
  const note = await makeNote();
  const grant = await begin(note, "routine-session");
  const longPrefix = "# Long note\n\n";
  let latest = "";
  for (let index = 1; index <= 32; index += 1) {
    latest = `${longPrefix}revision ${index}\n${"y".repeat(12000)}`;
    const reply = await save(note, grant, latest, {
      sequence: index,
      baseRevision: index - 1,
      requestId: `routine-${index}`
    });
    assert.equal(reply.type, "noteSaveAck");
  }

  assert.equal(note.system.body, latest);
  const routine = claimEntries(note).filter(claim => claim.routine === true);
  assert.equal(routine.length, 1, "one replaceable routine claim per session");
  assert.equal(routine[0].key, "routine-session");
  assert.equal(routine[0].body, latest);
  assert.equal(routine[0].outcome, "saved");
  assert.equal(routine[0].unresolved, false);
  assert.equal(claimEntries(note).length, 1, "no full-body copy per autosave");
  assert.ok(claimStoreByteSize(note.system.saveClaims) < 20000,
    "stored claim bytes stay close to one body, not 32 bodies");
  assert.ok(claimStoreByteSize(note.system.saveClaims) < SAVE_CLAIM_BYTE_BUDGET);

  const normalized = normalizedSaveClaims(note);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].body, latest);
  assert.equal(normalized[0].routine, true);
  assert.equal(normalized[0].author, alice.id);
  assert.equal(normalized[0].resolved, false);
});

test("stale conflicts stay unique and unresolved through later same-session saves", async () => {
  freshEnvironment();
  const note = await makeNote();
  const grant = await begin(note, "conflict-session");

  const first = await save(note, grant, "first losing body", {
    sequence: 1, baseRevision: 99, requestId: "stale-one"
  });
  const second = await save(note, grant, "second losing body", {
    sequence: 2, baseRevision: 99, requestId: "stale-two"
  });
  assert.equal(first.type, "noteSaveRejected");
  assert.equal(first.reason, "staleRevision");
  assert.equal(second.type, "noteSaveRejected");
  assert.deepEqual([first.claimSaved, second.claimSaved], [undefined, undefined]);

  const staleBefore = claimEntries(note).filter(claim => claim.outcome === "stale");
  assert.equal(staleBefore.length, 2);
  assert.equal(new Set(staleBefore.map(claim => claim.key)).size, 2);
  assert.deepEqual(staleBefore.map(claim => claim.body).sort(),
    ["first losing body", "second losing body"]);
  assert.ok(staleBefore.every(claim => claim.unresolved === true));
  assert.ok(staleBefore.every(claim => claim.revision === 0));

  const saved = await save(note, grant, "winner body", {
    sequence: 3, baseRevision: 0, requestId: "winner-one"
  });
  assert.equal(saved.type, "noteSaveAck");
  assert.equal(note.system.body, "winner body");

  // A later successful save replaces the routine claim only; both stale copies survive.
  const savedAgain = await save(note, grant, "winner body two", {
    sequence: 4, baseRevision: 1, requestId: "winner-two"
  });
  assert.equal(savedAgain.type, "noteSaveAck");

  const stored = claimEntries(note);
  const routine = stored.filter(claim => claim.routine === true);
  const stale = stored.filter(claim => claim.outcome === "stale");
  assert.equal(routine.length, 1);
  assert.equal(routine[0].body, "winner body two");
  assert.equal(stale.length, 2, "a later success never overwrites unresolved conflicts");
  assert.deepEqual(stale.map(claim => claim.body).sort(),
    ["first losing body", "second losing body"]);
  assert.ok(stale.every(claim => claim.unresolved === true));

  const normalized = normalizedSaveClaims(note);
  assert.equal(normalized.filter(claim => claim.unresolved).length, 2);
  assert.equal(normalized.filter(claim => claim.routine).length, 1);
});

test("byte budget prunes resolved, routine and old claims before unresolved copies", async () => {
  freshEnvironment();
  setDirectSaveClaimLimitsForTests({ byteBudget: 12000 });
  const note = await makeNote();
  const now = Date.now();
  const body = size => `${"z".repeat(size)}`;
  note.system.saveClaims = {
    unresolved: staleClaim({ key: "unresolved", body: body(8000), at: now }),
    "resolved-routine": {
      ...staleClaim({ key: "resolved-routine", body: body(8000), at: now - 10 }),
      outcome: "saved",
      routine: true,
      unresolved: false,
      resolvedAt: now - 5,
      resolvedBy: alice.id,
      resolution: "restored"
    },
    "old-routine": {
      ...staleClaim({ key: "old-routine", body: body(8000), at: now - 20 }),
      outcome: "saved",
      routine: true,
      unresolved: false
    },
    "old-legacy": {
      ...staleClaim({ key: "old-legacy", body: body(8000), at: now - 30 }),
      outcome: "saved",
      routine: false,
      unresolved: false
    }
  };

  const grant = await begin(note, "budget-writer");
  const reply = await save(note, grant, "small new body", {
    sequence: 1, baseRevision: 0, requestId: "budget-save"
  });
  assert.equal(reply.type, "noteSaveAck");
  assert.equal(reply.claimOverflow, undefined, "routine pruning brings the store under budget");

  const keys = new Set(Object.keys(note.system.saveClaims));
  assert.equal(keys.has("unresolved"), true, "unresolved copy is retained");
  assert.equal(keys.has("budget-writer"), true, "the new routine claim is retained");
  assert.equal(keys.has("resolved-routine"), false);
  assert.equal(keys.has("old-routine"), false);
  assert.equal(keys.has("old-legacy"), false);
  assert.ok(claimStoreByteSize(note.system.saveClaims) <= 12000);
  assert.equal(saveClaimStatus(note).overflow, false);
});

test("unresolved overflow is retained and reported instead of deleting the only copy", async () => {
  freshEnvironment();
  setDirectSaveClaimLimitsForTests({ byteBudget: 6000 });
  const note = await makeNote();
  const now = Date.now();
  const firstBody = `first unresolved ${"u".repeat(5000)}`;
  const secondBody = `second unresolved ${"v".repeat(5000)}`;
  note.system.saveClaims = {
    "unresolved-one": staleClaim({ key: "unresolved-one", body: firstBody, at: now }),
    "unresolved-two": staleClaim({ key: "unresolved-two", body: secondBody, at: now - 1 })
  };

  const grant = await begin(note, "overflow-writer");
  const reply = await save(note, grant, "tiny routine body", {
    sequence: 1, baseRevision: 0, requestId: "overflow-save"
  });
  assert.equal(reply.type, "noteSaveAck");
  assert.equal(reply.claimOverflow, true);
  assert.equal(reply.claimBudget.overflow, true);
  assert.equal(reply.claimBudget.unresolvedOverflow, true);

  const keys = Object.keys(note.system.saveClaims);
  assert.ok(keys.includes("unresolved-one"));
  assert.ok(keys.includes("unresolved-two"));
  assert.equal(note.system.saveClaims["unresolved-one"].body, firstBody);
  assert.equal(note.system.saveClaims["unresolved-two"].body, secondBody);
  assert.ok(claimStoreByteSize(note.system.saveClaims) > 6000);

  const status = saveClaimStatus(note);
  assert.equal(status.overflow, true);
  assert.equal(status.unresolvedOverflow, true);
  assert.equal(status.unresolvedCount, 2);
  assert.equal(status.reason, "bytes");

  const state = handleDirectState(shared, { noteId: note.id }, "overflow-state", alice.id);
  assert.equal(state.notes[0].claimBudget.overflow, true);
  assert.equal(state.notes[0].saveClaims.length, 3, "all unresolved copies remain visible");
});

test("resolving a claim is durable and removes it from default recovery after reload", async () => {
  freshEnvironment();
  const note = await makeNote();
  const grant = await begin(note, "resolve-session");
  const rejected = await save(note, grant, "keep this exact body", {
    sequence: 1, baseRevision: 99, requestId: "resolve-claim"
  });
  assert.equal(rejected.type, "noteSaveRejected");
  const stale = claimEntries(note).find(claim => claim.outcome === "stale");
  assert.ok(stale);

  // A different non-GM player may not dispose of the author's recovery copy.
  const forbidden = await handleDirectResolveClaim(shared, {
    noteId: note.id,
    claimId: stale.id,
    resolution: "dismissed"
  }, "resolve-forbidden", bob.id);
  assert.equal(forbidden.type, "noteSaveClaimResolved");
  assert.equal(forbidden.resolved, false);
  assert.equal(forbidden.reason, "notOwner");
  assert.equal(note.system.saveClaims[stale.key].resolvedAt, undefined,
    "a rejected resolution does not update the page");
  assert.equal(note.system.saveClaims[stale.key].unresolved, true);

  const reply = await handleDirectResolveClaim(shared, {
    noteId: note.id,
    claimId: stale.id,
    resolution: "dismissed"
  }, "resolve-request", alice.id);
  assert.equal(reply.type, "noteSaveClaimResolved");
  assert.equal(reply.resolved, true);
  assert.equal(reply.resolution, "dismissed");
  assert.equal(reply.resolvedBy, alice.id);

  const stored = note.system.saveClaims[stale.key];
  assert.equal(stored.body, "keep this exact body", "resolution never edits Markdown");
  assert.equal(stored.unresolved, false);
  assert.equal(stored.resolution, "dismissed");
  assert.equal(stored.resolvedBy, alice.id);
  assert.equal(typeof stored.resolvedAt, "number");

  // A fresh state reply is the reload path: the claim is exposed as resolved, not unresolved.
  const state = handleDirectState(shared, { noteId: note.id }, "resolve-state", alice.id);
  const reloaded = state.notes[0].saveClaims.find(claim => claim.id === stale.id);
  assert.ok(reloaded);
  assert.equal(reloaded.resolved, true);
  assert.equal(reloaded.unresolved, false);
  assert.equal(reloaded.resolution, "dismissed");
  assert.equal(reloaded.resolvedBy, alice.id);

  const offered = normalizeSaveClaims(note.system.saveClaims, { now: Date.now() });
  assert.equal(offered.some(claim => claim.id === stale.id), false);
  const withResolved = normalizeSaveClaims(note.system.saveClaims, {
    now: Date.now(), includeResolved: true
  });
  assert.equal(withResolved.some(claim => claim.id === stale.id && claim.resolved), true);

  // A GM may resolve another author's claim.
  await save(note, grant, "gm resolvable body", {
    sequence: 3, baseRevision: 99, requestId: "resolve-by-gm"
  });
  const gmClaim = claimEntries(note).find(claim => claim.requestId === "resolve-by-gm");
  assert.ok(gmClaim);
  const gmReply = await handleDirectResolveClaim(shared, {
    noteId: note.id,
    claimId: gmClaim.id,
    resolution: "restored"
  }, "resolve-gm-request", gm.id);
  assert.equal(gmReply.type, "noteSaveClaimResolved");
  assert.equal(gmReply.resolved, true);
  assert.equal(gmReply.resolution, "restored");
  assert.equal(gmReply.resolvedBy, gm.id);
  assert.equal(note.system.saveClaims[gmClaim.key].resolvedBy, gm.id);
  assert.equal(note.system.saveClaims[gmClaim.key].body, "gm resolvable body");
});

test("old claim records without new fields remain readable and normalize safely", async () => {
  freshEnvironment();
  const note = await makeNote();
  const now = Date.now();
  note.system.saveClaims = {
    // Pre-contract shape: no id, routine, byte or resolution fields.
    "legacy-session": {
      requestId: "legacy-request",
      clientSessionId: "legacy-session",
      sequence: 0,
      baseRevision: 0,
      revision: 1,
      bodyHash: "00000000",
      body: "Legacy exact body",
      authorId: alice.id,
      at: now,
      outcome: "saved"
    },
    // Old duplicated session pointer: canonical entry is authoritative.
    "session-pointer": {
      id: "canonical-claim",
      requestId: "canonical-request",
      clientSessionId: "session-pointer",
      sequence: 1,
      baseRevision: 0,
      revision: 1,
      bodyHash: "",
      body: "Canonical body",
      authorId: alice.id,
      at: now,
      outcome: "stale"
    },
    "canonical-claim": {
      id: "canonical-claim",
      requestId: "canonical-request",
      clientSessionId: "session-pointer",
      sequence: 1,
      baseRevision: 0,
      revision: 1,
      bodyHash: "",
      body: "Canonical body",
      authorId: alice.id,
      at: now,
      outcome: "stale"
    },
    // Pre-contract resolved marker.
    "old-recovered": {
      requestId: "old-recovered",
      clientSessionId: "old-recovered",
      baseRevision: 0,
      revision: 1,
      body: "Already recovered body",
      authorId: bob.id,
      at: now,
      outcome: "saved",
      recoveredAt: now - 1
    }
  };

  const normalized = normalizedSaveClaims(note);
  const legacy = normalized.find(claim => claim.id === "legacy-session");
  assert.ok(legacy);
  assert.equal(legacy.body, "Legacy exact body");
  assert.equal(legacy.routine, false);
  assert.equal(legacy.unresolved, false);
  assert.equal(legacy.resolved, false);
  assert.equal(legacy.resolution, "");
  assert.equal(normalized.filter(claim => claim.id === "canonical-claim").length, 1);
  assert.equal(normalized.some(claim => claim.id === "session-pointer"), false,
    "duplicated legacy pointer is dropped because its canonical twin exists");
  const recovered = normalized.find(claim => claim.id === "old-recovered");
  assert.equal(recovered.resolved, true);
  assert.equal(recovered.resolution, "restored");
  assert.equal(recovered.unresolved, false);

  const offered = normalizeSaveClaims(note.system.saveClaims, { now });
  assert.equal(offered.some(claim => claim.id === "old-recovered"), false);
  assert.equal(offered.some(claim => claim.id === "legacy-session"), true);
  assert.equal(offered.find(claim => claim.id === "legacy-session").body, "Legacy exact body");

  // The old record can still be resolved through the narrow handler.
  const reply = await handleDirectResolveClaim(shared, {
    noteId: note.id,
    claimId: "legacy-session",
    resolution: "savedAsNote"
  }, "legacy-resolve", alice.id);
  assert.equal(reply.type, "noteSaveClaimResolved");
  assert.equal(reply.resolved, true);
  assert.equal(note.system.saveClaims["legacy-session"].resolution, "savedAsNote");
  assert.equal(note.system.saveClaims["legacy-session"].body, "Legacy exact body");
});

test("exact non-Latin Markdown survives routine, stale and resolved claims", async () => {
  freshEnvironment();
  const note = await makeNote();
  const grant = await begin(note, "unicode-session");
  const savedBody = [
    "# Заголовок",
    "",
    "- [ссылка](https://example.test/ü)",
    "- **中文** 🧵",
    "",
    "```",
    "строка с пробелами  \tи табуляцией",
    "```"
  ].join("\n");
  const staleBody = [
    "## 失われた本文",
    "",
    "> Ελληνικά — العربية — עברית",
    "",
    "| a | b |",
    "| --- | --- |",
    "| 値 | 值 |"
  ].join("\n");

  const saved = await save(note, grant, savedBody, {
    sequence: 1, baseRevision: 0, requestId: "unicode-save"
  });
  assert.equal(saved.type, "noteSaveAck");
  const stale = await save(note, grant, staleBody, {
    sequence: 2, baseRevision: 99, requestId: "unicode-stale"
  });
  assert.equal(stale.type, "noteSaveRejected");

  assert.equal(note.system.saveClaims["unicode-session"].body, savedBody);
  const staleClaim = claimEntries(note).find(claim => claim.outcome === "stale");
  assert.equal(staleClaim.body, staleBody);

  const resolved = await handleDirectResolveClaim(shared, {
    noteId: note.id,
    claimId: staleClaim.id,
    resolution: "restored"
  }, "unicode-resolve", alice.id);
  assert.equal(resolved.type, "noteSaveClaimResolved");
  assert.equal(resolved.resolved, true);
  assert.equal(note.system.saveClaims[staleClaim.key].body, staleBody);

  const normalized = normalizedSaveClaims(note);
  assert.equal(normalized.find(claim => claim.id === "unicode-session").body, savedBody);
  const resolvedClaim = normalized.find(claim => claim.id === staleClaim.id);
  assert.equal(resolvedClaim.body, staleBody);
  assert.equal(resolvedClaim.resolution, "restored");
});

test("age and count budgets prune routine claims but keep old unresolved conflicts", async () => {
  freshEnvironment();
  setDirectSaveClaimLimitsForTests({ maxClaims: 3, ttlMs: 1000 });
  const note = await makeNote();
  const now = Date.now();
  note.system.saveClaims = {
    "expired-routine": {
      ...staleClaim({ key: "expired-routine", body: "expired routine", at: now - 5000 }),
      outcome: "saved", routine: true, unresolved: false
    },
    "expired-unresolved": staleClaim({
      key: "expired-unresolved", body: "old but unresolved", at: now - 5000
    }),
    "routine-a": {
      ...staleClaim({ key: "routine-a", body: "routine a", at: now - 10 }),
      outcome: "saved", routine: true, unresolved: false
    },
    "routine-b": {
      ...staleClaim({ key: "routine-b", body: "routine b", at: now - 20 }),
      outcome: "saved", routine: true, unresolved: false
    },
    "routine-c": {
      ...staleClaim({ key: "routine-c", body: "routine c", at: now - 30 }),
      outcome: "saved", routine: true, unresolved: false
    }
  };

  const grant = await begin(note, "count-writer");
  const reply = await save(note, grant, "fresh counted body", {
    sequence: 1, baseRevision: 0, requestId: "count-save"
  });
  assert.equal(reply.type, "noteSaveAck");
  assert.equal(reply.claimOverflow, undefined);

  const keys = Object.keys(note.system.saveClaims);
  assert.ok(keys.length <= 3, `count budget respected, got ${keys.length}`);
  assert.ok(keys.includes("expired-unresolved"),
    "an unresolved claim is not removed by the age budget");
  assert.ok(keys.includes("count-writer"));
  assert.equal(keys.includes("expired-routine"), false);
  assert.ok(keys.includes("routine-a"), "newest routine claim is retained first");
  assert.equal(keys.includes("routine-c"), false);
  assert.equal(saveClaimStatus(note).countOverflow, false);
});

test("invalid resolutions and missing claims are rejected without touching stored text", async () => {
  freshEnvironment();
  const note = await makeNote();
  const grant = await begin(note, "invalid-session");
  await save(note, grant, "conflict body", {
    sequence: 1, baseRevision: 99, requestId: "invalid-stale"
  });
  const stale = claimEntries(note).find(claim => claim.outcome === "stale");

  const unknown = await handleDirectResolveClaim(shared, {
    noteId: note.id, claimId: stale.id, resolution: "deleted"
  }, "invalid-resolution", alice.id);
  assert.equal(unknown.type, "noteSaveClaimResolved");
  assert.equal(unknown.resolved, false);
  assert.equal(unknown.reason, "invalidResolution");
  assert.equal(note.system.saveClaims[stale.key].body, "conflict body");
  assert.equal(note.system.saveClaims[stale.key].resolvedAt, undefined);

  const missing = await handleDirectResolveClaim(shared, {
    noteId: note.id, claimId: "does-not-exist", resolution: "dismissed"
  }, "missing-claim", alice.id);
  assert.equal(missing.type, "noteSaveClaimResolved");
  assert.equal(missing.resolved, false);
  assert.equal(missing.reason, "missingClaim");
});
