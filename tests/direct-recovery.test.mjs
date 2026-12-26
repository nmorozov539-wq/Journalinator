import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "CompositionEvent", "Range", "NodeFilter"
]) {
  globalThis[key] = dom.window[key];
}

const {
  normalizeSaveClaims, selectRecoverableSaveClaims, SAVE_CLAIM_LIMIT, SAVE_CLAIM_TTL_MS
} = await import("../scripts/editor/save-claims.mjs");
const {
  buildClaimsRecoveryDialog, buildRecoveryDialog
} = await import("../scripts/editor/recovery.mjs");
const { DraftStore } = await import("../scripts/editor/drafts.mjs");
const { recoverDraft } = await import("../scripts/app/editor/draft-recovery.mjs");

const NOTE_ID = "Note000000000001";
const NOW = 10_000_000;

const STRINGS = {
  "JN.Recovery.Title": "Recover unsaved text?",
  "JN.Recovery.DraftFrom": "Draft from {time}",
  "JN.Recovery.CurrentSaved": "Current saved text",
  "JN.Recovery.YourDraft": "Your unsaved draft",
  "JN.Recovery.RecoverDraft": "Recover draft",
  "JN.Recovery.ReplaceWithDraft": "Replace with draft",
  "JN.Recovery.CopyText": "Copy text",
  "JN.Recovery.Discard": "Discard",
  "JN.Recovery.MissingNote": "This note no longer exists.",
  "JN.Recovery.LocalHistory": "Earlier local text",
  "JN.Recovery.LocalHistoryFrom": "Local copy from {time}",
  "JN.Recovery.RecoverHistory": "Recover this local version",
  "JN.Recovery.LocalRetention": "Local drafts stay on this device for {days} days. Shared recovery copies stay with the note for {sharedDays} days.",
  "JN.Recovery.ClaimsTitle": "Recover another saved version?",
  "JN.Recovery.ClaimsNotice": "The note keeps copies from saves that lost a race. Compare them with the saved text.",
  "JN.Recovery.ClaimsChanged": "The note changed again while you were reviewing. The newest saved text is shown below.",
  "JN.Recovery.ClaimFrom": "Saved by {author} · {time}",
  "JN.Recovery.ClaimStale": "overwritten by a newer save",
  "JN.Recovery.SaveAsNote": "Save as new note",
  "JN.Recovery.SavedAsNote": "Saved as a separate note.",
  "JN.Recovery.SaveAsNoteUnavailable": "Saving a separate note isn’t available here.",
  "JN.Recovery.RestoreClaim": "Restore this version",
  "JN.Recovery.RestoreUnavailable": "The current saved text cannot be verified right now.",
  "JN.Recovery.DiscardClaim": "Ignore this copy",
  "JN.Recovery.KeepCurrent": "Keep current text",
  "JN.Recovery.Retention": "Local drafts stay on this device for {days} days; shared recovery copies stay with the note for {sharedDays} days.",
  "JN.Recovery.UnknownAuthor": "Another author"
};

const t = (key, data) => {
  const value = STRINGS[key] ?? key;
  if (!data) return value;
  return value.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? ""));
};

function makeClock(start = NOW) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms = 0) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { id, at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const timer of timers.values()) {
          if (timer.at > target) continue;
          if (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) next = timer;
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = target;
    }
  };
}

class MemoryStorage {
  constructor() { this.map = new Map(); }
  get length() { return this.map.size; }
  key(index) { return [...this.map.keys()][index] ?? null; }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
}

function makeDrafts(clock, storage) {
  return new DraftStore({
    origin: "https://test.invalid",
    worldId: "world-1",
    userId: "user-1",
    canvasId: "shared",
    storage,
    now: clock.now,
    timers: clock
  });
}

function claim(id, body, at, overrides = {}) {
  return {
    id,
    requestId: `req-${id}`,
    clientSessionId: "session-a",
    sequence: 1,
    baseRevision: 2,
    revision: 3,
    bodyHash: `hash-${id}`,
    body,
    authorId: "alice",
    at,
    outcome: "stale",
    ...overrides
  };
}

async function settle(rounds = 40) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

class ClaimsTransport {
  constructor(clock, states) {
    this.clock = clock;
    this.states = states;
    this.index = 0;
    this.calls = 0;
  }
  state({ noteId } = {}) {
    this.calls += 1;
    const state = this.states[Math.min(this.index, this.states.length - 1)];
    this.index += 1;
    return Promise.resolve({
      type: "noteEditState",
      notes: [{
        noteId: noteId ?? NOTE_ID,
        revision: state.revision ?? 0,
        body: state.body ?? "",
        deleted: state.deleted === true,
        saveClaims: state.claims
      }]
    });
  }
  now() { return this.clock.now(); }
  setTimeout(fn, ms) { return this.clock.setTimeout(fn, ms); }
  clearTimeout(id) { this.clock.clearTimeout(id); }
}

function clearBody() {
  document.body.replaceChildren();
}

test("save claims are deduplicated, newest-first, stable and bounded", () => {
  const raw = [
    claim("a", "Alice text", NOW - 500),
    claim("a", "Alice text newer", NOW - 100),
    claim("b", "Alice text newer", NOW - 300),
    claim("c", "Bob text", NOW - 50, { authorId: "bob", outcome: "saved" }),
    claim("recovered", "Already restored", NOW - 40, { recoveredAt: NOW - 30 }),
    claim("expired", "Very old", NOW - SAVE_CLAIM_TTL_MS - 1),
    claim("current", "Current saved", NOW - 10),
    null,
    "not a claim",
    { id: "no-body", at: NOW },
    { id: "bad-at", body: "Bad time", at: Number.NaN },
    { id: "empty", body: "", at: NOW }
  ];

  const claims = normalizeSaveClaims(raw, {
    currentBody: "Current saved",
    now: NOW,
    ttlMs: 14 * 24 * 3600 * 1000
  });
  assert.deepEqual(claims.map(entry => entry.body), ["Bob text", "Alice text newer"]);
  assert.deepEqual(claims.map(entry => entry.id), ["c", "a"]);
  assert.equal(claims[1].outcome, "stale");
  assert.equal(claims[0].outcome, "saved");

  // A stable id is derived for an older transport shape and repeats deterministically.
  const first = normalizeSaveClaims([{ body: "Legacy claim", at: NOW - 1 }], { now: NOW });
  const second = normalizeSaveClaims([{ body: "Legacy claim", at: NOW - 1 }], { now: NOW });
  assert.equal(first.length, 1);
  assert.equal(first[0].id, second[0].id);
  assert.match(first[0].id, /^claim-[0-9a-f]{8}$/);
});

test("an id-keyed page object is read and malformed arrays are inert", () => {
  const claims = normalizeSaveClaims({
    "safe-id": claim("ignored", "Object keyed text", NOW - 10)
  }, { now: NOW });
  assert.equal(claims.length, 1);
  assert.equal(claims[0].body, "Object keyed text");
  assert.equal(claims[0].id, "ignored");

  for (const value of [null, undefined, "nope", 42, {}, [], [null, {}, [], "x"]]) {
    assert.deepEqual(normalizeSaveClaims(value, { now: NOW }), []);
  }
  assert.deepEqual(selectRecoverableSaveClaims([], { now: NOW }), []);
});

test("claim selection is capped and a stale saved reply after a newer save stays recoverable", () => {
  const raw = [];
  for (let index = 0; index < SAVE_CLAIM_LIMIT + 8; index += 1) {
    raw.push(claim(`claim-${index}`, `Text ${index}`, NOW - index));
  }
  const claims = normalizeSaveClaims(raw, { now: NOW, limit: SAVE_CLAIM_LIMIT });
  assert.equal(claims.length, SAVE_CLAIM_LIMIT);
  assert.equal(claims[0].body, "Text 0");

  // Outcome=saved from a reply that arrived after another author advanced the note.
  const late = normalizeSaveClaims([
    claim("late", "Late saved text", NOW - 5, { revision: 4, outcome: "saved" }),
    claim("newer", "Newer saved text", NOW - 4, { revision: 6, outcome: "saved" })
  ], { currentBody: "Newer saved text", now: NOW });
  assert.deepEqual(late.map(entry => entry.body), ["Late saved text"]);
});

test("the claim dialog shows current text, author and time, and offers safe actions", async () => {
  clearBody();
  let copied = null;
  let savedAsNote = null;
  const claims = [
    claim("a", "Alice Markdown\n- [link](x)", NOW - 100),
    claim("b", "Bob **text**", NOW - 200, { authorId: "bob" })
  ];
  const dialog = buildClaimsRecoveryDialog({
    state: { currentBody: "Current saved", claims, exists: true, canRestore: true },
    t,
    copy: async text => { copied = text; },
    formatTime: () => "12:00",
    resolveAuthor: id => (id === "alice" ? "Alice" : id === "bob" ? "Bob" : null),
    saveAsNote: async ({ body }) => {
      savedAsNote = body;
      return { ok: true };
    }
  });
  document.body.append(dialog.element);

  assert.equal(dialog.element.querySelector(".jn-recovery-title").textContent,
    "Recover another saved version?");
  assert.equal(
    dialog.element.querySelector(".jn-recovery-pane-label").textContent,
    "Current saved text"
  );
  const nodes = [...dialog.element.querySelectorAll(".jn-recovery-claim")];
  assert.equal(nodes.length, 2);
  assert.match(nodes[0].querySelector(".jn-recovery-pane-label").textContent, /Alice/);
  assert.match(nodes[0].querySelector(".jn-recovery-pane-label").textContent, /12:00/);
  assert.equal(nodes[0].querySelector(".jn-recovery-preview").textContent,
    "Alice Markdown\n- [link](x)");

  nodes[0].querySelector('[data-action="copy"]').click();
  await settle();
  assert.equal(copied, "Alice Markdown\n- [link](x)");

  nodes[1].querySelector('[data-action="save-note"]').click();
  await settle();
  assert.equal(savedAsNote, "Bob **text**");
  assert.equal(nodes[1].dataset.saved, "true");

  nodes[0].querySelector('[data-action="restore"]').click();
  const outcome = await dialog.promise;
  assert.equal(outcome.action, "restore");
  assert.equal(outcome.claimId, "a");
  assert.equal(outcome.body, "Alice Markdown\n- [link](x)");
});

test("a verified claim restore returns both texts through the recovery flow", async () => {
  clearBody();
  const clock = makeClock();
  const storage = new MemoryStorage();
  const drafts = makeDrafts(clock, storage);
  let separateNote = null;
  const transport = new ClaimsTransport(clock, [{
    body: "Current saved",
    revision: 7,
    claims: [
      claim("a", "Alice Markdown\nline 2", NOW - 100),
      claim("b", "Боб текст", NOW - 200, { authorId: "bob" })
    ]
  }]);

  const pending = recoverDraft({
    draft: null,
    note: { body: "Current saved", revision: 7, layout: "plain" },
    exists: true,
    drafts,
    sessionId: "sess-a",
    noteId: NOTE_ID,
    transport,
    t,
    now: clock.now,
    host: document.body,
    resolveAuthor: id => (id === "alice" ? "Alice" : "Bob"),
    createNote: async ({ body }) => {
      separateNote = body;
      return { ok: true };
    }
  });
  await settle();

  let dialog = document.body.querySelector(".jn-recovery-claims");
  assert.ok(dialog);
  const claims = [...dialog.querySelectorAll(".jn-recovery-claim")];
  assert.equal(claims.length, 2);
  assert.equal(claims[0].querySelector(".jn-recovery-preview").textContent,
    "Alice Markdown\nline 2");
  assert.equal(claims[1].querySelector(".jn-recovery-preview").textContent, "Боб текст");

  claims[1].querySelector('[data-action="save-note"]').click();
  await settle();
  assert.equal(separateNote, "Боб текст");

  claims[0].querySelector('[data-action="restore"]').click();
  const result = await pending;
  assert.equal(result.proceed, true);
  assert.equal(result.body, "Alice Markdown\nline 2");
  assert.equal(result.note.revision, 7);
  assert.equal(document.body.querySelector(".jn-recovery-claims"), null);
});

test("a delayed claim beyond the old 600 ms settle refreshes both sides before restoring", async () => {
  clearBody();
  const clock = makeClock();
  const drafts = makeDrafts(clock, new MemoryStorage());
  const transport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 3, claims: [claim("a", "Alice late winner", NOW - 100)] },
    {
      body: "Current saved",
      revision: 3,
      claims: [
        claim("a", "Alice late winner", NOW - 100),
        claim("b", "Bob delayed loser", NOW - 50, { authorId: "bob" })
      ]
    }
  ]);

  const pending = recoverDraft({
    draft: null,
    note: { body: "Current saved", revision: 3 },
    exists: true,
    drafts,
    sessionId: "sess-a",
    noteId: NOTE_ID,
    transport,
    t,
    now: clock.now,
    host: document.body
  });
  await settle();
  assert.equal(document.body.querySelectorAll(".jn-recovery-claim").length, 1);

  // The peer's save reaches replication after the dialog was drawn, beyond 600 ms.
  clock.advance(701);
  document.body.querySelector(".jn-recovery-claim [data-action='restore']").click();
  await settle();

  const refreshed = document.body.querySelector(".jn-recovery-claims");
  assert.ok(refreshed, "the comparison refreshed instead of overwriting unseen text");
  assert.equal(refreshed.querySelectorAll(".jn-recovery-claim").length, 2);
  assert.match(refreshed.querySelector(".jn-recovery-notice").textContent, /changed again/);
  const bodies = [...refreshed.querySelectorAll(".jn-recovery-preview")].map(node => node.textContent);
  assert.ok(bodies.includes("Alice late winner"));
  assert.ok(bodies.includes("Bob delayed loser"));

  const restoreAlice = [...refreshed.querySelectorAll(".jn-recovery-claim")]
    .find(node => node.textContent.includes("Alice late winner"))
    .querySelector('[data-action="restore"]');
  restoreAlice.click();
  const result = await pending;
  assert.equal(result.body, "Alice late winner");
});

test("an edit arriving during recovery preserves both sides and requires a second confirmation", async () => {
  clearBody();
  const clock = makeClock();
  const drafts = makeDrafts(clock, new MemoryStorage());
  const transport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 3, claims: [claim("a", "Alice text", NOW - 100)] },
    { body: "Peer edit arrived", revision: 4, claims: [claim("a", "Alice text", NOW - 100)] }
  ]);

  const pending = recoverDraft({
    draft: null,
    note: { body: "Current saved", revision: 3 },
    exists: true,
    drafts,
    sessionId: "sess-a",
    noteId: NOTE_ID,
    transport,
    t,
    now: clock.now,
    host: document.body
  });
  await settle();
  document.body.querySelector(".jn-recovery-claim [data-action='restore']").click();
  await settle();

  const refreshed = document.body.querySelector(".jn-recovery-claims");
  assert.ok(refreshed);
  assert.equal(
    refreshed.querySelector(".jn-recovery-claim").querySelector(".jn-recovery-preview").textContent,
    "Alice text"
  );
  const currentPane = refreshed.querySelector(".jn-recovery-body > .jn-recovery-pane");
  assert.equal(currentPane.querySelector(".jn-recovery-preview").textContent, "Peer edit arrived");

  refreshed.querySelector(".jn-recovery-claim [data-action='restore']").click();
  const result = await pending;
  assert.equal(result.body, "Alice text");
  assert.equal(result.note.revision, 4);
});

test("an unverifiable claim view disables overwrite and keeps copy available", async () => {
  clearBody();
  const dialog = buildClaimsRecoveryDialog({
    state: {
      currentBody: "Known local copy",
      claims: [claim("a", "Claim text", NOW - 100)],
      exists: true,
      canRestore: false
    },
    t,
    copy: async () => true,
    formatTime: () => "12:00"
  });
  document.body.append(dialog.element);
  const restore = dialog.element.querySelector('[data-action="restore"]');
  assert.equal(restore.disabled, true);
  assert.equal(dialog.element.querySelector('[data-action="copy"]').disabled, false);
  dialog.element.querySelector('[data-action="defer"]').click();
  assert.equal((await dialog.promise).action, "defer");
});

test("a bounded local draft history is selectable in the recovery dialog", async () => {
  clearBody();
  const dialog = buildRecoveryDialog({
    state: {
      kind: "different",
      draft: {
        body: "current local draft",
        baseRevision: 1,
        at: NOW - 100,
        history: [
          { body: "earlier local draft", baseRevision: 1, at: NOW - 900 },
          { body: "oldest local draft", baseRevision: 1, at: NOW - 1800 }
        ]
      },
      note: { body: "server text", revision: 2 }
    },
    t,
    formatTime: () => "12:00"
  });
  document.body.append(dialog.element);

  const historyButtons = [...dialog.element.querySelectorAll(".jn-recovery-history-action")];
  assert.equal(historyButtons.length, 2);
  historyButtons[1].click();
  const outcome = await dialog.promise;
  assert.equal(outcome.action, "recover");
  assert.equal(outcome.body, "oldest local draft");
});

test("recovery after reload keeps a local losing body and a shared claim", async () => {
  clearBody();
  const clock = makeClock();
  const storage = new MemoryStorage();
  const first = makeDrafts(clock, storage);
  first.save(NOTE_ID, "sess-a", {
    body: "Local first draft",
    baseRevision: 2,
    acknowledgedBody: "server",
    acknowledgedRevision: 2,
    at: NOW - 1200,
    unresolved: true
  });

  const reloaded = makeDrafts(clock, storage);
  assert.equal(reloaded.load(NOTE_ID, "sess-a").body, "Local first draft");
  const transport = new ClaimsTransport(clock, [{
    body: "server",
    revision: 3,
    claims: [claim("a", "Shared claim text", NOW - 100)]
  }]);

  const pending = recoverDraft({
    draft: reloaded.load(NOTE_ID, "sess-a"),
    note: { body: "server", revision: 3 },
    exists: true,
    drafts: reloaded,
    sessionId: "sess-a",
    noteId: NOTE_ID,
    transport,
    t,
    now: clock.now,
    host: document.body
  });
  await settle();
  assert.ok(document.body.querySelector(".jn-recovery"), "local draft comparison shown");
  document.body.querySelector('[data-action="recover"]').click();
  await settle();

  const claimsDialog = document.body.querySelector(".jn-recovery-claims");
  assert.ok(claimsDialog, "shared claim follows the local draft comparison");
  const claimPane = claimsDialog.querySelector(".jn-recovery-claim .jn-recovery-preview");
  assert.equal(claimPane.textContent, "Shared claim text");
  claimsDialog.querySelector('[data-action="defer"]').click();
  const result = await pending;
  assert.equal(result.proceed, true);
  assert.equal(result.body, "Local first draft");
});

test("choosing a shared claim after a local draft keeps the local body recoverable", async () => {
  clearBody();
  const clock = makeClock();
  const storage = new MemoryStorage();
  const drafts = makeDrafts(clock, storage);
  drafts.save(NOTE_ID, "sess-b", {
    body: "Local body to keep",
    baseRevision: 2,
    acknowledgedBody: "server",
    acknowledgedRevision: 2,
    at: NOW - 1200,
    unresolved: true
  });
  const transport = new ClaimsTransport(clock, [{
    body: "server",
    revision: 3,
    claims: [claim("claim-keep-local", "Shared claim chosen", NOW - 100)]
  }]);
  const pending = recoverDraft({
    draft: drafts.load(NOTE_ID, "sess-b"),
    note: { body: "server", revision: 3 },
    exists: true,
    drafts,
    sessionId: "sess-b",
    noteId: NOTE_ID,
    transport,
    t,
    now: clock.now,
    host: document.body
  });
  await settle();
  document.body.querySelector('[data-action="recover"]').click();
  await settle();
  const claimsDialog = document.body.querySelector(".jn-recovery-claims");
  assert.ok(claimsDialog);
  claimsDialog.querySelector('.jn-recovery-claim [data-action="restore"]').click();
  await settle();
  const result = await pending;
  assert.equal(result.proceed, true);
  assert.equal(result.body, "Shared claim chosen");
  const retained = drafts.load(NOTE_ID, "sess-b");
  assert.ok(retained, "the local body is not silently deleted");
  assert.equal(retained.body, "Local body to keep");
  assert.equal(retained.retired, true);
  assert.equal(retained.unresolved, true);
});
