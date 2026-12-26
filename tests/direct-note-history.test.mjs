import { test } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeUser } from "./fake-foundry.mjs";

installFoundry({ user: makeUser("HistoryTestAlice01"), users: [makeUser("HistoryTestAlice01")] });
const { planDirectHistory, listDirectHistoryPage } = await import("../scripts/direct-note-history.mjs");

test("direct history uses keyed snapshots and retains the prior body with attribution", () => {
  const page = { system: { directHistory: {} } };
  const first = planDirectHistory(page, { body: "# First", revision: 0, authorId: "Alice", at: 1 });
  const [path, snapshot] = Object.entries(first)[0];
  assert.match(path, /^system\.directHistory\.[A-Za-z0-9_-]+$/);
  assert.equal(snapshot.authorId, "Alice");
  page.system.directHistory[snapshot.id] = snapshot;
  assert.equal(listDirectHistoryPage(page)[0].body, "# First");
  assert.equal(planDirectHistory(page, { body: "# First", revision: 0, authorId: "Alice" }), null);
});

test("direct history prunes by count and byte budget", () => {
  const records = {};
  for (let i = 0; i < 21; i++) records[`old${i}`] = {
    id: `old${i}`, body: `version ${i}`, revision: i, authorId: "Alice", at: i
  };
  const page = { system: { directHistory: records } };
  const plan = planDirectHistory(page, { body: "new", revision: 22, authorId: "Bob", at: 22 });
  assert.ok(Object.keys(plan).filter(key => key.includes(".-=")).length >= 2);
  assert.equal(planDirectHistory(page, {
    body: "x".repeat(256_001), revision: 22, authorId: "Bob", at: 22
  }), null);
});
