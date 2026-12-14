/*
 * Non-shipping checks for the Round 2 live matrix helpers.
 * Run with: node --test tests/live/round2-matrix.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";

import { ROUND2_REQUIREMENTS, ROUND2_SCENARIOS } from "../../tools/lab/round2.mjs";
import { compareRuns, formatSummary } from "../../tools/lab/compare-runs.mjs";

function run(checks, extra = {}) {
  return {
    runId: extra.runId ?? "run",
    status: extra.status ?? "passed",
    metadata: { checkoutGit: { commit: extra.commit ?? "candidate" } },
    checks,
    requirements: extra.requirements ?? [],
    ...extra
  };
}

function check(group, name, { ok = true, blocked = false, error = null, requirement = null } = {}) {
  return { group, name, ok, blocked, error, requirement };
}

test("Round 2 metadata covers every ticket scenario", () => {
  assert.deepEqual([...ROUND2_SCENARIOS].sort(), [
    "boardui", "gmflap", "graphui", "multitab", "perf", "private", "recovery",
    "setupfailure", "undos", "users"
  ]);
  assert.ok(Object.keys(ROUND2_REQUIREMENTS).length >= 11);
  for (const key of ["L1-private", "L1-users", "L1-multitab", "L1-recovery",
    "L1-boardui", "L1-gmflap", "L1-setupfailure", "L1-graph", "L1-undo", "L1-perf",
    "L1-summary"]) {
    assert.ok(ROUND2_REQUIREMENTS[key], `missing requirement ${key}`);
  }
});

test("compareRuns identifies regressions, fixes and new checks", () => {
  const baseline = run([
    check("core", "stable"),
    check("core", "regressed"),
    check("core", "fixed", { ok: false, error: "old" }),
    check("core", "old-only")
  ], { runId: "base", commit: "abc" });
  const candidate = run([
    check("core", "stable"),
    check("core", "regressed", { ok: false, error: "new" }),
    check("core", "fixed"),
    check("recovery", "new-check")
  ], { runId: "cand", commit: "def" });

  const summary = compareRuns(baseline, candidate);
  assert.equal(summary.verdict, "regressed");
  assert.deepEqual(summary.regressions.map(entry => entry.key), ["core::regressed"]);
  assert.deepEqual(summary.fixes.map(entry => entry.key), ["core::fixed"]);
  assert.deepEqual(summary.newChecks.map(entry => entry.key), ["recovery::new-check"]);
  assert.deepEqual(summary.missingChecks.map(entry => entry.key), ["core::old-only"]);
  assert.equal(summary.counts.total, 4);
  assert.equal(summary.counts.failed, 1);
});

test("blocked checks are reported separately from failures", () => {
  const baseline = run([check("recovery", "resolution")], { status: "passed" });
  const candidate = run([
    check("recovery", "resolution", { blocked: true, requirement: "L1-recovery" })
  ], {
    status: "passed-with-blockers",
    requirements: [{
      id: "L1-recovery", title: "Recovery", status: "blocked", passed: 0, failed: 0, blocked: 1
    }]
  });
  const summary = compareRuns(baseline, candidate);
  assert.equal(summary.verdict, "with-blockers");
  assert.equal(summary.regressions.length, 0);
  assert.equal(summary.blocked.length, 1);
  assert.deepEqual(summary.newlyBlocked, ["recovery::resolution"]);
  assert.equal(summary.requirements[0].baseline, "absent");
  assert.equal(summary.requirements[0].candidate, "blocked");
});

test("formatSummary is stable and mentions blockers", () => {
  const summary = compareRuns(
    run([check("a", "b")], { runId: "base", commit: "1" }),
    run([check("a", "b", { blocked: true })], { runId: "cand", commit: "2" })
  );
  const text = formatSummary(summary);
  assert.match(text, /baseline base \(1\)/);
  assert.match(text, /candidate cand \(2\)/);
  assert.match(text, /1 blocked of 1/);
  assert.match(text, /BLOCKED a::b/);
  assert.match(text, /verdict: with-blockers/);
});
