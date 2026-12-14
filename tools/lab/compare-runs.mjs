#!/usr/bin/env node
/*
 * Baseline comparison for live lab runs.
 *
 * Reads two `run.json` files produced by `tools/lab/run-gm-free.mjs` and prints a
 * machine-readable summary of regressions, fixes, new checks and blocked checks. Test tooling
 * only; never imported by the shipping module.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { writeJson } from "./support.mjs";

export function checkKey(check) {
  return `${check.group ?? "general"}::${check.name ?? "unnamed"}`;
}

function statusOf(check) {
  if (check?.blocked) return "blocked";
  return check?.ok === false ? "failed" : "passed";
}

function indexChecks(run) {
  const map = new Map();
  for (const check of Array.isArray(run?.checks) ? run.checks : []) {
    map.set(checkKey(check), check);
  }
  return map;
}

function requirementMap(run) {
  const map = new Map();
  for (const requirement of Array.isArray(run?.requirements) ? run.requirements : []) {
    map.set(requirement.id, requirement);
  }
  return map;
}

/** Compare two parsed run summaries without touching the filesystem. */
export function compareRuns(baseline, candidate) {
  const baseChecks = indexChecks(baseline);
  const candChecks = indexChecks(candidate);
  const regressions = [];
  const fixes = [];
  const stillFailing = [];
  const newChecks = [];
  const missingChecks = [];
  const blocked = [];
  const newlyBlocked = [];

  for (const [key, check] of candChecks) {
    const status = statusOf(check);
    if (status === "blocked") {
      blocked.push({ key, name: check.name, group: check.group,
        reason: check.blockedReason ?? null });
    }
    const before = baseChecks.get(key);
    if (!before) {
      newChecks.push({ key, status, name: check.name, group: check.group,
        requirement: check.requirement ?? null });
      if (status === "blocked") newlyBlocked.push(key);
      continue;
    }
    const beforeStatus = statusOf(before);
    if (beforeStatus === "passed" && status === "failed") {
      regressions.push({ key, name: check.name, group: check.group,
        error: check.error ?? null, requirement: check.requirement ?? null });
    } else if (beforeStatus === "failed" && status === "passed") {
      fixes.push({ key, name: check.name, group: check.group });
    } else if (beforeStatus === "failed" && status === "failed") {
      stillFailing.push({ key, name: check.name, group: check.group });
    }
    if (beforeStatus !== "blocked" && status === "blocked") newlyBlocked.push(key);
  }
  for (const [key, check] of baseChecks) {
    if (!candChecks.has(key)) {
      missingChecks.push({ key, name: check.name, group: check.group });
    }
  }

  const baseRequirements = requirementMap(baseline);
  const candRequirements = requirementMap(candidate);
  const requirements = [];
  for (const [id, requirement] of candRequirements) {
    const before = baseRequirements.get(id);
    requirements.push({
      id,
      title: requirement.title ?? id,
      baseline: before?.status ?? "absent",
      candidate: requirement.status ?? "unknown",
      changed: (before?.status ?? "absent") !== (requirement.status ?? "unknown")
    });
  }

  const counts = candidate?.checks?.length
    ? {
      total: candidate.checks.length,
      passed: candidate.checks.filter(check => statusOf(check) === "passed").length,
      failed: candidate.checks.filter(check => statusOf(check) === "failed").length,
      blocked: blocked.length
    }
    : { total: 0, passed: 0, failed: 0, blocked: 0 };

  return {
    baseline: {
      runId: baseline?.runId ?? null,
      status: baseline?.status ?? null,
      commit: baseline?.metadata?.checkoutGit?.commit ?? baseline?.commit ?? null,
      moduleRef: baseline?.metadata?.moduleRef ?? baseline?.moduleRef ?? null,
      moduleRefCommit: baseline?.metadata?.moduleRefCommit ?? baseline?.moduleRefCommit ?? null
    },
    candidate: {
      runId: candidate?.runId ?? null,
      status: candidate?.status ?? null,
      commit: candidate?.metadata?.checkoutGit?.commit ?? candidate?.commit ?? null,
      moduleRef: candidate?.metadata?.moduleRef ?? candidate?.moduleRef ?? null,
      moduleRefCommit: candidate?.metadata?.moduleRefCommit ?? candidate?.moduleRefCommit ?? null
    },
    counts,
    regressions,
    fixes,
    stillFailing,
    newChecks,
    missingChecks,
    blocked,
    newlyBlocked,
    requirements,
    verdict: regressions.length ? "regressed" : (blocked.length ? "with-blockers" : "clean")
  };
}

export function loadRun(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function parseArgs(argv) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const raw = token.slice(2);
    const split = raw.indexOf("=");
    const key = split >= 0 ? raw.slice(0, split) : raw;
    const value = split >= 0 ? raw.slice(split + 1) : true;
    args[key] = value;
  }
  return args;
}

export function formatSummary(summary) {
  const lines = [];
  lines.push(`baseline ${summary.baseline.runId ?? "?"} (${summary.baseline.commit ?? "?"})`);
  lines.push(`candidate ${summary.candidate.runId ?? "?"} (${summary.candidate.commit ?? "?"})`);
  lines.push(`checks ${summary.counts.passed} passed, ${summary.counts.failed} failed, ` +
    `${summary.counts.blocked} blocked of ${summary.counts.total}`);
  if (summary.regressions.length) {
    lines.push("regressions:");
    for (const entry of summary.regressions) lines.push(`  FAIL ${entry.key}: ${entry.error ?? ""}`);
  }
  if (summary.fixes.length) {
    lines.push(`fixes: ${summary.fixes.map(entry => entry.key).join(", ")}`);
  }
  if (summary.newChecks.length) {
    lines.push(`new checks: ${summary.newChecks.map(entry => `${entry.key}=${entry.status}`)
      .join(", ")}`);
  }
  if (summary.missingChecks.length) {
    lines.push(`missing checks: ${summary.missingChecks.map(entry => entry.key).join(", ")}`);
  }
  if (summary.blocked.length) {
    lines.push("blocked:");
    for (const entry of summary.blocked) lines.push(`  BLOCKED ${entry.key}: ${entry.reason ?? ""}`);
  }
  lines.push(`verdict: ${summary.verdict}`);
  return `${lines.join("\n")}\n`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`Usage: node tools/lab/compare-runs.mjs --baseline=PATH --candidate=PATH [--out=PATH]\n`);
    return 0;
  }
  if (!args.baseline || !args.candidate) {
    throw new Error("--baseline and --candidate are required");
  }
  const baseline = loadRun(path.resolve(String(args.baseline)));
  const candidate = loadRun(path.resolve(String(args.candidate)));
  const summary = compareRuns(baseline, candidate);
  if (args.out) writeJson(path.resolve(String(args.out)), summary);
  process.stdout.write(formatSummary(summary));
  return summary.regressions.length ? 1 : 0;
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
const self = fileURLToPath(import.meta.url);
if (invoked && path.resolve(self) === invoked) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
