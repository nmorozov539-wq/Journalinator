/*
 * Non-shipping checks for the live-lab tooling in tools/lab/support.mjs.
 * These are not part of `npm test` (which only loads tests/*.test.mjs).
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  canonicalJson, diffTrees, hashTree, syncModuleEntries
} from "../../tools/lab/support.mjs";

function fixture(root) {
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(root, "lang"), { recursive: true });
  fs.mkdirSync(path.join(root, "styles"), { recursive: true });
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(path.join(root, "module.json"), '{"id":"fvtt-journalinator"}\n');
  fs.writeFileSync(path.join(root, "scripts", "direct.mjs"), "export const version = 1;\n");
  fs.writeFileSync(path.join(root, "lang", "en.json"), '{"key":"value"}\n');
}

test("hashTree ignores non-shipping files and detects missing/changed entries", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jn-lab-hash-"));
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  fixture(source);
  fixture(target);
  fs.writeFileSync(path.join(source, "README.md"), "not part of the shipping hash\n");
  fs.writeFileSync(path.join(target, "module.json"), '{"id":"stale"}\n');
  fs.rmSync(path.join(target, "scripts", "direct.mjs"));

  const left = hashTree(source);
  const right = hashTree(target);
  const diff = diffTrees(left, right);
  assert.equal(diff.equal, false);
  assert.deepEqual(diff.missing, ["scripts/direct.mjs"]);
  assert.deepEqual(diff.changed, ["module.json"]);
  assert.deepEqual(diff.extra, []);
  assert.ok(left.perFile["module.json"]);
  assert.equal(left.perFile["README.md"], undefined);
});

test("syncModuleEntries makes the served copy match the checkout exactly", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jn-lab-sync-"));
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  fixture(source);
  fixture(target);
  fs.rmSync(path.join(target, "scripts", "direct.mjs"));
  fs.writeFileSync(path.join(target, "module.json"), '{"id":"stale"}\n');
  fs.writeFileSync(path.join(target, "scripts", "old.mjs"), "stale\n");

  syncModuleEntries(source, target);
  const diff = diffTrees(hashTree(source), hashTree(target));
  assert.equal(diff.equal, true, JSON.stringify(diff));
  assert.equal(fs.existsSync(path.join(target, "scripts", "old.mjs")), false);
});

test("canonicalJson sorts ownership maps without changing values", () => {
  const left = { B: 3, A: -1, default: 2 };
  const right = { default: 2, A: -1, B: 3 };
  assert.equal(canonicalJson(left), canonicalJson(right));
  assert.notEqual(canonicalJson(left), canonicalJson({ ...right, B: 2 }));
});
