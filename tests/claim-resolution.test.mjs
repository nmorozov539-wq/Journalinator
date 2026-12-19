import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of ["document", "window", "Node", "HTMLElement", "Event"]) {
  globalThis[key] = dom.window[key];
}

const {
  ClaimResolutionStore, recoverSaveClaims, selectPendingClaims, normalizeClaimResolution,
  CLAIM_RESOLUTION_RETRY_MS, CLAIM_RESOLUTION_TTL_MS, isClaimResolved,
  saveClaimAsNewNote
} = await import("../scripts/app/editor/claim-recovery.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const {
  createSocketTransport, readClaimResolution
} = await import("../scripts/editor/socket-transport.mjs");

const NOTE_ID = "Note000000000001";
const NOW = 10_000_000;

test("claim Save as new note uses a valid board and sends exact text once", async () => {
  const original = notesStore.getLayout;
  const messages = [];
  notesStore.getLayout = () => ({
    subBoards: { home: { x: 5000, y: 6000, width: 1200, height: 900 } },
    cards: { [NOTE_ID]: { boardId: "home" } }
  });
  try {
    const body = "# Exact recovered text\\nSecond line";
    const send = async message => {
      messages.push(message);
      return { type: "noteCreated", noteId: "RecoveredNote001" };
    };
    const result = await saveClaimAsNewNote({ body, noteId: NOTE_ID, requestEditReply: send });
    assert.equal(result.ok, true);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].body, body);
    assert.equal(messages[0].boardId, "home");
    assert.ok(messages[0].x > 5000 && messages[0].y > 6000);
    notesStore.getLayout = () => ({ subBoards: {}, cards: {} });
    const unavailable = await saveClaimAsNewNote({ body, noteId: NOTE_ID, requestEditReply: send });
    assert.equal(unavailable.ok, false);
    assert.equal(messages.length, 1);
  } finally { notesStore.getLayout = original; }
});

const STRINGS = {
  "JN.Recovery.ClaimsTitle": "Recover another saved version?",
  "JN.Recovery.ClaimsNotice": "The note keeps copies from saves that lost a race.",
  "JN.Recovery.ClaimsChanged": "The note changed again while you were reviewing.",
  "JN.Recovery.CurrentSaved": "Current saved text",
  "JN.Recovery.ClaimFrom": "Saved by {author} · {time}",
  "JN.Recovery.ClaimStale": "overwritten by a newer save",
  "JN.Recovery.CopyText": "Copy text",
  "JN.Recovery.SaveAsNote": "Save as new note",
  "JN.Recovery.SavedAsNote": "Saved as a separate note.",
  "JN.Recovery.SaveAsNoteUnavailable": "Saving a separate note isn’t available here.",
  "JN.Recovery.RestoreClaim": "Restore this version",
  "JN.Recovery.RestoreUnavailable": "The current saved text cannot be verified right now.",
  "JN.Recovery.DiscardClaim": "Ignore this copy",
  "JN.Recovery.KeepCurrent": "Keep current text",
  "JN.Recovery.Retention": "Local drafts stay for {days} days; shared copies for {sharedDays}.",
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

function makeResolutions(clock, storage, overrides = {}) {
  return new ClaimResolutionStore({
    origin: "https://test.invalid",
    worldId: "world-1",
    userId: "user-1",
    canvasId: "shared",
    storage,
    now: clock.now,
    timers: clock,
    ...overrides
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

function clearBody() {
  document.body.replaceChildren();
}

class ClaimsTransport {
  constructor(clock, states, resolveReply = null) {
    this.clock = clock;
    this.states = states;
    this.index = 0;
    this.resolveCalls = [];
    this.resolveReply = resolveReply;
  }
  state({ noteId } = {}) {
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
  resolveClaim(args) {
    this.resolveCalls.push(args);
    if (typeof this.resolveReply === "function") return Promise.resolve(this.resolveReply(args));
    return Promise.resolve({
      type: "noteSaveClaimResolved",
      claimId: args.claimId,
      resolution: args.resolution,
      resolvedAt: this.clock.now()
    });
  }
  now() { return this.clock.now(); }
  setTimeout(fn, ms) { return this.clock.setTimeout(fn, ms); }
  clearTimeout(id) { this.clock.clearTimeout(id); }
}

function runRecovery({ clock, transport, resolutions, claims, extra = {} } = {}) {
  return recoverSaveClaims({
    noteId: NOTE_ID,
    note: { body: "Current saved", revision: 7 },
    exists: true,
    transport,
    claims,
    t,
    now: clock.now,
    host: document.body,
    resolutions,
    resolveAuthor: id => (id === "alice" ? "Alice" : "Bob"),
    ...extra
  });
}

test("canonical resolution values and aliases match the page schema", () => {
  for (const value of ["restored", "restore"]) {
    assert.equal(normalizeClaimResolution(value), "restored");
  }
  for (const value of ["dismissed", "discard"]) {
    assert.equal(normalizeClaimResolution(value), "dismissed");
  }
  for (const value of ["savedAsNote", "saveAsNote"]) {
    assert.equal(normalizeClaimResolution(value), "savedAsNote");
  }
  assert.equal(normalizeClaimResolution("nonsense"), "dismissed");
  assert.equal(normalizeClaimResolution(undefined), "dismissed");
});

test("the transport sends resolveSaveClaim and treats a missing handler as a soft failure", async () => {
  const sent = [];
  const transport = createSocketTransport({
    notesStore: { getNote: () => null },
    clientSessionId: "tab-a",
    requestWrite: () => {},
    requestEditReply: message => {
      sent.push(message);
      if (sent.length === 1) {
        return Promise.resolve({
          type: "noteSaveClaimResolved", claimId: message.claimId,
          resolution: message.resolution, resolvedAt: NOW
        });
      }
      if (sent.length === 2) return Promise.resolve({ type: "writeRejected", reason: "unsupportedDirect" });
      return Promise.reject(new Error("socket down"));
    }
  });
  const ok = await transport.resolveClaim({ noteId: NOTE_ID, claimId: "claim-a", resolution: "restore" });
  assert.equal(ok.ok, true);
  assert.equal(ok.type, "noteSaveClaimResolved");
  assert.deepEqual(sent[0], {
    type: "resolveSaveClaim", noteId: NOTE_ID, claimId: "claim-a", resolution: "restored"
  });

  const soft = await transport.resolveClaim({ noteId: NOTE_ID, claimId: "claim-a", resolution: "discard" });
  assert.equal(soft.ok, false);
  assert.equal(soft.soft, true);
  assert.equal(sent[1].resolution, "dismissed");

  const thrown = await transport.resolveClaim({ noteId: NOTE_ID, claimId: "claim-a", resolution: "saveAsNote" });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.soft, true);
  assert.equal(sent[2].resolution, "savedAsNote");

  const invalid = await transport.resolveClaim({ noteId: NOTE_ID, claimId: "", resolution: "restored" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.soft, true);

  assert.equal(readClaimResolution({ type: "noteSaveClaimResolved", claimId: "x" }, "x").ok, true);
  assert.equal(readClaimResolution({ type: "noteSaveClaimResolved", claimId: "y" }, "x").ok, false);
  assert.equal(readClaimResolution({ type: "timeout" }, "x").soft, true);
});

test("a durable resolution survives reload; a failed one expires after the retry window", () => {
  const clock = makeClock();
  const storage = new MemoryStorage();
  const first = makeResolutions(clock, storage);
  assert.equal(first.isSuppressed(NOTE_ID, "claim-a"), false);

  first.record(NOTE_ID, "claim-a", { resolution: "restored", durable: true });
  const reloaded = makeResolutions(clock, storage);
  assert.equal(reloaded.isSuppressed(NOTE_ID, "claim-a"), true);
  assert.equal(reloaded.isSuppressed(NOTE_ID, "claim-b"), false, "per-claim isolation");
  assert.equal(reloaded.isSuppressed("Note000000000002", "claim-a"), false, "per-note isolation");

  clock.advance(CLAIM_RESOLUTION_TTL_MS + 1);
  assert.equal(reloaded.isSuppressed(NOTE_ID, "claim-a"), false, "durable memory is still bounded");

  clock.advance(1);
  first.record(NOTE_ID, "claim-c", { resolution: "dismissed", durable: false });
  const failed = makeResolutions(clock, storage);
  assert.equal(failed.isSuppressed(NOTE_ID, "claim-c"), true);
  clock.advance(CLAIM_RESOLUTION_RETRY_MS + 1);
  assert.equal(failed.isSuppressed(NOTE_ID, "claim-c"), false,
    "a failed resolution must not hide the claim forever");
  assert.deepEqual(failed.pending(NOTE_ID).map(entry => entry.claimId), ["claim-c"]);

  const otherWorld = makeResolutions(clock, storage, { worldId: "world-2" });
  assert.equal(otherWorld.isSuppressed(NOTE_ID, "claim-c"), false);
});

test("page-resolved, dismissed and current-body claims are not offered", () => {
  const clock = makeClock();
  const storage = new MemoryStorage();
  const resolutions = makeResolutions(clock, storage);
  resolutions.record(NOTE_ID, "locally-dismissed", { resolution: "dismissed", durable: true });

  const claims = [
    claim("resolved", "Resolved text", NOW - 10, { resolvedAt: NOW - 5, resolution: "restored" }),
    claim("locally-dismissed", "Ignored text", NOW - 20),
    claim("current", "Current saved", NOW - 30),
    claim("open", "Still open", NOW - 40)
  ];
  assert.equal(isClaimResolved(claims[0]), true);
  assert.equal(isClaimResolved(claims[3]), false);

  const pending = selectPendingClaims({
    noteId: NOTE_ID,
    claims,
    currentBody: "Current saved",
    now: clock.now(),
    dismissed: new Set(["ignored-in-run"]),
    resolutions
  });
  assert.deepEqual(pending.map(entry => entry.body), ["Still open"]);
});

test("Ignore marks the claim dismissed and a reload does not prompt again", async () => {
  clearBody();
  const clock = makeClock();
  const storage = new MemoryStorage();
  const claims = [claim("a", "Alice claim", NOW - 100)];
  const transport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 7, claims }
  ]);
  const resolutions = makeResolutions(clock, storage);

  const pending = runRecovery({ clock, transport, resolutions, claims });
  await settle();
  const dialog = document.body.querySelector(".jn-recovery-claims");
  assert.ok(dialog);
  dialog.querySelector('[data-action="discard"]').click();
  const result = await pending;

  assert.equal(result.proceed, true);
  assert.deepEqual(result.claims, []);
  assert.deepEqual(transport.resolveCalls, [{
    noteId: NOTE_ID, claimId: "a", resolution: "dismissed"
  }]);
  assert.equal(makeResolutions(clock, storage).isSuppressed(NOTE_ID, "a"), true);

  // Reload: the same page claims and a fresh store must not prompt for the resolved claim.
  const reloadedTransport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 7, claims }
  ]);
  const second = await runRecovery({
    clock, transport: reloadedTransport, resolutions: makeResolutions(clock, storage), claims
  });
  assert.equal(second.proceed, true);
  assert.equal(document.body.querySelector(".jn-recovery-claims"), null);
  assert.equal(reloadedTransport.resolveCalls.length, 0);
});

test("restoring a claim marks it restored after the verified comparison", async () => {
  clearBody();
  const clock = makeClock();
  const storage = new MemoryStorage();
  const claims = [claim("a", "Alice Markdown\nБоб", NOW - 100)];
  const transport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 7, claims }
  ]);
  const resolutions = makeResolutions(clock, storage);

  const pending = runRecovery({ clock, transport, resolutions, claims });
  await settle();
  document.body.querySelector('.jn-recovery-claim [data-action="restore"]').click();
  const result = await pending;

  assert.equal(result.proceed, true);
  assert.equal(result.body, "Alice Markdown\nБоб");
  assert.deepEqual(transport.resolveCalls, [{
    noteId: NOTE_ID, claimId: "a", resolution: "restored"
  }]);
  assert.equal(makeResolutions(clock, storage).isSuppressed(NOTE_ID, "a"), true);
});

test("copying a claim is non-destructive and does not resolve it", async () => {
  clearBody();
  const clock = makeClock();
  const storage = new MemoryStorage();
  const claims = [claim("a", "Copy only", NOW - 100)];
  const transport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 7, claims }
  ]);
  const resolutions = makeResolutions(clock, storage);

  const pending = runRecovery({ clock, transport, resolutions, claims });
  await settle();
  const dialog = document.body.querySelector(".jn-recovery-claims");
  dialog.querySelector('[data-action="copy"]').click();
  await settle();
  dialog.querySelector('[data-action="defer"]').click();
  const result = await pending;

  assert.equal(result.proceed, true);
  assert.equal(result.deferred, true);
  assert.equal(transport.resolveCalls.length, 0);
  assert.equal(resolutions.get(NOTE_ID, "a"), null);
});

test("a successful Save as new note resolves the claim; a failure does not", async () => {
  clearBody();
  const clock = makeClock();
  const storage = new MemoryStorage();
  const claims = [claim("a", "Claim to copy out", NOW - 100)];
  const transport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 7, claims }
  ]);
  const resolutions = makeResolutions(clock, storage);

  const pending = runRecovery({
    clock, transport, resolutions, claims,
    extra: { createNote: async () => ({ ok: true, noteId: "note-new" }) }
  });
  await settle();
  const dialog = document.body.querySelector(".jn-recovery-claims");
  dialog.querySelector('[data-action="save-note"]').click();
  await settle();
  assert.equal(resolutions.get(NOTE_ID, "a").durable, true);
  assert.deepEqual(transport.resolveCalls, [{
    noteId: NOTE_ID, claimId: "a", resolution: "savedAsNote"
  }]);

  dialog.querySelector('[data-action="defer"]').click();
  await pending;

  // A create failure leaves the claim recoverable.
  clearBody();
  const failingTransport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 7, claims }
  ]);
  const failingStore = makeResolutions(clock, new MemoryStorage());
  const second = runRecovery({
    clock, transport: failingTransport, resolutions: failingStore, claims,
    extra: { createNote: async () => ({ ok: false, reason: "rejected" }) }
  });
  await settle();
  const secondDialog = document.body.querySelector(".jn-recovery-claims");
  secondDialog.querySelector('[data-action="save-note"]').click();
  await settle();
  assert.equal(failingTransport.resolveCalls.length, 0);
  secondDialog.querySelector('[data-action="defer"]').click();
  await second;
});

test("a failed resolution suppresses briefly, is retried, and then surfaces again", async () => {
  clearBody();
  const clock = makeClock();
  const storage = new MemoryStorage();
  const claims = [claim("a", "Never hidden forever", NOW - 100)];
  const failing = () => ({ type: "writeRejected", reason: "unsupportedDirect" });
  const transport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 7, claims }
  ], failing);
  const resolutions = makeResolutions(clock, storage);

  const pending = runRecovery({ clock, transport, resolutions, claims });
  await settle();
  document.body.querySelector('.jn-recovery-claim [data-action="discard"]').click();
  await pending;

  assert.equal(transport.resolveCalls.length, 1);
  assert.equal(transport.resolveCalls[0].resolution, "dismissed");
  const recorded = makeResolutions(clock, storage).get(NOTE_ID, "a");
  assert.equal(recorded.durable, false, "a soft failure is not durable");

  // Immediately after, the claim stays hidden for this author.
  const hiddenTransport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 7, claims }
  ], failing);
  const hidden = await runRecovery({
    clock, transport: hiddenTransport, resolutions: makeResolutions(clock, storage), claims
  });
  assert.equal(hidden.proceed, true);
  assert.equal(document.body.querySelector(".jn-recovery-claims"), null);
  assert.equal(hiddenTransport.resolveCalls.length, 1, "the failed resolution is retried");

  // After the retry window the unresolved conflict is surfaced again.
  clock.advance(CLAIM_RESOLUTION_RETRY_MS + 1);
  const visibleTransport = new ClaimsTransport(clock, [
    { body: "Current saved", revision: 7, claims }
  ], failing);
  const visible = runRecovery({
    clock, transport: visibleTransport, resolutions: makeResolutions(clock, storage), claims
  });
  await settle();
  const dialog = document.body.querySelector(".jn-recovery-claims");
  assert.ok(dialog, "the claim reappears instead of being hidden forever");
  dialog.querySelector('[data-action="defer"]').click();
  const result = await visible;
  assert.equal(result.proceed, true);
  assert.equal(result.deferred, true);
});
