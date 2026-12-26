import { test } from "node:test";
import assert from "node:assert/strict";
import { Hooks, installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import {
  activityFor, recordActivityEvent, mergeCounters, todayUTC,
  registerActivityHooks, BOARD_NOTE_ID
} from "../scripts/activity.mjs";

const MODULE_ID = "fvtt-journalinator";
const gm = makeUser("GMuser0000000001", { isGM: true, name: "GM" });
const player = makeUser("Player0000000001", { name: "Player" });
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
registerActivityHooks();

function activityPage() {
  return containers.shared.pages.get(containers.ids.activityPage);
}

function storedActivity() {
  return activityPage()?.system?.activity ?? {};
}

let seq = 0;
function ids(label) {
  seq += 1;
  return {
    noteId: `${label}Note${String(seq).padStart(8, "0")}`,
    userId: `${label}User${String(seq).padStart(8, "0")}`
  };
}

function record(event) {
  return recordActivityEvent(event);
}

test("independent editing keeps the hidden activity page unwritten when shared hooks fire", async () => {
  const before = JSON.stringify(storedActivity());
  const { noteId, userId } = ids("Direct");
  const at = Date.UTC(2026, 0, 2, 23, 30);
  Hooks.callAll("journalinatorNoteCreated", {
    noteId, authorId: userId, body: "# Independent\n\nBody", revision: 0,
    source: "create", createdAt: at
  });
  Hooks.callAll("journalinatorNoteSaved", {
    noteId, authorId: userId, previousBody: "before", body: "after",
    previousRevision: 1, revision: 2,
    saveIdentity: { requestId: "direct-save-1", eventIds: [], at }
  });
  Hooks.callAll("journalinatorThreadCreated", {
    noteId, linkId: "link-1", targetId: "target-1", authorId: userId,
    kind: "note-link", board: false
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(JSON.stringify(storedActivity()), before,
    "no GM-relayed activity writer exists in independent editing");
  assert.equal(activityFor("2026-01-02", userId, noteId).notesCreated, 0);
});

test("a template creation counts creation, characters and one template insert", () => {
  const { noteId, userId } = ids("Create");
  const body = "# Template\n\nSome body text";
  const recordValue = record({
    type: "noteCreated", noteId, authorId: userId, body,
    revision: 0, source: "create", at: Date.UTC(2026, 0, 2, 23, 30)
  });
  assert.equal(recordValue.date, "2026-01-02");
  assert.equal(recordValue.noteId, noteId);
  assert.equal(recordValue.counters.notesCreated, 1);
  assert.equal(recordValue.counters.charsAdded, Array.from(body).length);
  assert.equal(recordValue.counters.templateInsertCount, 1);
  assert.equal(recordValue.counters.imagesAdded, 0);
  assert.equal(recordValue.counters.titlesSet, 0);
  assert.equal(recordValue.counters.saveCount, 0);
});

test("a pasted note counts images and a title, but not a template insert", () => {
  const { noteId, userId } = ids("Paste");
  const body = "# Pasted title\n\n![alt](https://example.test/pic.png)";
  const recordValue = record({
    type: "noteCreated", noteId, authorId: userId, body,
    revision: 0, source: "paste", at: Date.UTC(2026, 1, 3, 12)
  });
  assert.equal(recordValue.counters.notesCreated, 1);
  assert.equal(recordValue.counters.charsAdded, Array.from(body).length);
  assert.equal(recordValue.counters.templateInsertCount, 0);
  assert.equal(recordValue.counters.imagesAdded, 1);
  assert.equal(recordValue.counters.titlesSet, 1);
});

test("a durable save records a real diff and deduplicated event counters", () => {
  const { noteId, userId } = ids("Save");
  const recordValue = record({
    type: "noteSaved", noteId, authorId: userId,
    previousBody: "hello", body: "hello world",
    previousRevision: 1, revision: 2,
    saveIdentity: {
      requestId: "request-save-1",
      eventIds: ["template:t1", "paste-large:p1", "paste-large:p2", "paste-large:p1"],
      at: Date.UTC(2026, 2, 4, 8)
    }
  });
  assert.equal(recordValue.counters.charsAdded, 6);
  assert.equal(recordValue.counters.charsRemoved, 0);
  assert.equal(recordValue.counters.saveCount, 1);
  assert.equal(recordValue.counters.largePasteCount, 2, "distinct paste-large ids only");
  assert.equal(recordValue.counters.templateInsertCount, 1, "distinct template ids only");
  assert.equal(recordValue.counters.notesCreated, 0);
  assert.equal(recordValue.dedupeKey, `${noteId}|request-save-1`);
});

test("a save counts title changes and positive image multiset differences", () => {
  const { noteId, userId } = ids("SaveMeta");
  const recordValue = record({
    type: "noteSaved", noteId, authorId: userId,
    previousBody: "# Old\n\n![](https://a.test/a.png)\nbody",
    body: "# New\n\n![](https://a.test/a.png)\n![](https://b.test/b.png)\nbody",
    previousRevision: 2, revision: 3,
    saveIdentity: { requestId: "request-save-meta", eventIds: [], at: Date.UTC(2026, 3, 5, 9) }
  });
  assert.equal(recordValue.counters.titlesSet, 1);
  assert.equal(recordValue.counters.imagesAdded, 1);
  assert.equal(recordValue.counters.saveCount, 1);
  assert.ok(recordValue.counters.charsAdded > 0);
  assert.ok(recordValue.counters.charsRemoved > 0);
});

test("removing a title does not count as setting one", () => {
  const { noteId, userId } = ids("TitleRemove");
  const recordValue = record({
    type: "noteSaved", noteId, authorId: userId,
    previousBody: "# Title\nbody", body: "body",
    previousRevision: 1, revision: 2,
    saveIdentity: { requestId: "request-title-remove", eventIds: [], at: Date.UTC(2026, 3, 6, 9) }
  });
  assert.equal(recordValue.counters.titlesSet, 0);
});

test("a no-op save produces no counters even with event ids", () => {
  const { noteId, userId } = ids("Noop");
  const recordValue = record({
    type: "noteSaved", noteId, authorId: userId, previousBody: "same", body: "same",
    previousRevision: 1, revision: 1,
    saveIdentity: { requestId: "request-noop", eventIds: ["paste-large:p1"], at: 1 }
  });
  assert.equal(recordValue, null);
});

test("thread events attribute note relationships and use the board sentinel", () => {
  const { noteId, userId } = ids("Thread");
  const noteThread = record({
    type: "threadCreated", noteId, authorId: userId,
    kind: "note-link", board: false, at: Date.UTC(2026, 4, 1)
  });
  assert.equal(noteThread.noteId, noteId);
  assert.equal(noteThread.counters.threadsCreated, 1);
  const boardThread = record({
    type: "threadCreated", noteId: "", authorId: userId,
    kind: "pin-link", board: true, at: Date.UTC(2026, 4, 1)
  });
  assert.equal(boardThread.noteId, BOARD_NOTE_ID);
  assert.equal(boardThread.counters.threadsCreated, 1);
  const replacement = record({
    type: "threadCreated", noteId, authorId: userId, targetId: "target-1",
    kind: "pin-link", board: false, replacesLinkId: "link-1", at: Date.UTC(2026, 4, 1)
  });
  assert.equal(replacement.counters.threadsCreated, 1);
});

test("UTC day buckets do not follow local midnight", () => {
  const late = Date.UTC(2026, 4, 6, 23, 59);
  assert.equal(todayUTC(late), "2026-05-06");
  const early = Date.UTC(2026, 4, 7, 0, 1);
  assert.equal(todayUTC(early), "2026-05-07");
});

test("activity counters never carry text, titles or URLs", () => {
  const { noteId, userId } = ids("Privacy");
  const body = "# Secret Title\n\nprivate body words ![x](https://secret.test/image.png)";
  const recordValue = record({
    type: "noteCreated", noteId, authorId: userId, body,
    revision: 0, source: "paste", at: Date.UTC(2026, 5, 8, 11)
  });
  const serialized = JSON.stringify(recordValue);
  assert.equal(serialized.includes("Secret Title"), false);
  assert.equal(serialized.includes("private body words"), false);
  assert.equal(serialized.includes("secret.test"), false);
  assert.equal(recordValue.counters.notesCreated, 1);
});

test("private-named hooks never create shared activity", async () => {
  const before = JSON.stringify(storedActivity());
  Hooks.callAll("journalinatorPrivateNoteCreated", {
    noteId: "PrivateNote0001", authorId: player.id, body: "private", source: "create"
  });
  Hooks.callAll("journalinatorPrivateNoteSaved", {
    noteId: "PrivateNote0001", authorId: player.id, previousBody: "", body: "private"
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(JSON.stringify(storedActivity()), before);
});

test("recordActivityEvent is a pure calculation and mergeCounters clamps additions", async () => {
  const { noteId, userId } = ids("Pure");
  const recordValue = recordActivityEvent({
    type: "noteSaved", noteId, authorId: userId,
    previousBody: "abc", body: "abXc", at: Date.UTC(2026, 7, 10), saveIdentity: {}
  });
  assert.equal(recordValue.date, "2026-08-10");
  assert.equal(recordValue.counters.charsAdded, 1);
  assert.equal(recordValue.counters.saveCount, 1);
  assert.equal(storedActivity()["2026-08-10"], undefined, "the pure calculation does not write");

  const merged = await mergeCounters("2026-08-10", userId, noteId, {
    charsAdded: 2, saveCount: -5, bogus: 100
  });
  assert.equal(merged.charsAdded, 2);
  assert.equal(merged.saveCount, 0);
  assert.equal("bogus" in merged, false);
});
