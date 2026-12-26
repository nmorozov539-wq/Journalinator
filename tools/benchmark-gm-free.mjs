#!/usr/bin/env node
/**
 * Repeatable offline benchmark: released GM relay (0.13.2) versus the feature's direct mode.
 *
 * Usage:
 *   node tools/benchmark-gm-free.mjs
 *   node tools/benchmark-gm-free.mjs --baseline=none --out=/tmp/opencode/perf-gm-free/run.json
 *   node tools/benchmark-gm-free.mjs --notes=50 --links=75 --previews=6 --latency-samples=6
 *
 * What this is:
 * - A Node/fake-Foundry instrumentation harness. It runs the real socket handlers and direct
 *   dispatcher against synthetic page/layout documents.
 * - It records GM-directed command counts, relayed message counts/bytes, document update counts
 *   and payload bytes, direct save latency with and without the deliberate 600 ms settle wait,
 *   saveClaims storage growth, and a synthetic GM work proxy.
 *
 * What this is not:
 * - A browser frame-rate, GPU, live-network or live-Foundry measurement. "GM journal open" is a
 *   modeled UI-work analogue: one coalesced board refresh per operation plus preview renders.
 * - It never starts Foundry, touches a world, stages git files or edits shipping code.
 *
 * Artifacts default to /tmp/opencode/perf-gm-free/. The JSON is the machine-readable record;
 * the table printed to stdout is the compact review view.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  aggregateOperations, createDriver, installRecorder, loadRoot, makeFixture,
  makeUsers, numberOption, parseArgs, readJson, rootVersion, round,
  runLatencyBenchmark, runOperationSuite, runStoredSizeBenchmark, userCollection
} from "./perf/gm-free-harness.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(HERE);
const BASELINE_COMMIT = "62d79a1";
const BASELINE_VERSION = "0.13.2";
const DEFAULT_OUT = "/tmp/opencode/perf-gm-free/results.json";
const SCHEMA_VERSION = 1;

function nowIso() {
  return new Date().toISOString();
}

/** Read-only snapshot of the measured tree, so an overnight shared worktree is attributable. */
function repoState() {
  const run = args => {
    const result = spawnSync("git", args, { cwd: REPO, encoding: "utf8" });
    return result.status === 0 ? (result.stdout ?? "").trim() : null;
  };
  const status = run(["status", "--porcelain"]) ?? "";
  return {
    head: run(["rev-parse", "HEAD"]),
    branch: run(["rev-parse", "--abbrev-ref", "HEAD"]),
    dirtyFiles: status ? status.split("\n").slice(0, 80) : [],
    dirtyFileCount: status ? status.split("\n").length : 0
  };
}

/** Create the isolated 0.13.2 checkout with `git archive`; never touches main or the worktree. */
function ensureBaseline(baselineOption) {
  if (baselineOption === "none" || baselineOption === false) {
    return { root: null, ok: false, blocker: "disabled with --baseline=none" };
  }
  const requested = typeof baselineOption === "string" && baselineOption !== "auto"
    ? baselineOption : "/tmp/opencode/perf-baseline";
  const root = requested;
  const marker = join(root, "scripts/socket.mjs");
  const version = existsSync(join(root, "package.json")) ? rootVersion(root) : null;
  if (existsSync(marker) && version?.package === BASELINE_VERSION) {
    return {
      root, ok: true, blocker: null, commit: BASELINE_COMMIT, version: version.package,
      source: "existing isolated checkout"
    };
  }
  if (existsSync(root) && readdirHasEntries(root)) {
    return {
      root, ok: false,
      blocker: `baseline path exists but is not a ${BASELINE_VERSION} checkout: ${root}`,
      commit: BASELINE_COMMIT, version: version?.package ?? null, source: "existing path"
    };
  }
  try {
    mkdirSync(root, { recursive: true });
    const tarPath = join("/tmp/opencode", `perf-baseline-${BASELINE_COMMIT}.tar`);
    const archive = spawnSync("git", ["archive", BASELINE_COMMIT], {
      cwd: REPO, maxBuffer: 256 * 1024 * 1024
    });
    if (archive.status !== 0) {
      return {
        root, ok: false, commit: BASELINE_COMMIT, version: null,
        blocker: `git archive ${BASELINE_COMMIT} failed: ${(archive.stderr ?? "").toString().trim()}`
      };
    }
    writeFileSync(tarPath, archive.stdout);
    const extract = spawnSync("tar", ["-xf", tarPath, "-C", root], { encoding: "utf8" });
    if (extract.status !== 0) {
      return {
        root, ok: false, commit: BASELINE_COMMIT, version: null,
        blocker: `tar extraction failed: ${(extract.stderr ?? "").trim()}`
      };
    }
    const extracted = rootVersion(root);
    if (extracted.package !== BASELINE_VERSION) {
      return {
        root, ok: false, commit: BASELINE_COMMIT, version: extracted.package,
        blocker: `extracted checkout is version ${extracted.package}, expected ${BASELINE_VERSION}`
      };
    }
    return {
      root, ok: true, blocker: null, commit: BASELINE_COMMIT,
      version: extracted.package, source: `git archive ${BASELINE_COMMIT}`
    };
  } catch (error) {
    return {
      root, ok: false, commit: BASELINE_COMMIT, version: null,
      blocker: `baseline preparation failed: ${error?.message ?? String(error)}`
    };
  }
}

function readdirHasEntries(path) {
  try {
    return readdirSync(path).length > 0;
  } catch {
    return false;
  }
}

/** Worker-side: one isolated condition in its own process. */
async function runWorker(options) {
  const root = options.root;
  const condition = {
    id: options.condition,
    impl: options.impl ?? "feature",
    mode: options.mode,
    gmPresent: options.gm !== "absent",
    gmJournal: options.journal === "open" ? "open" : "closed"
  };
  const notes = numberOption(options.notes, 50, { min: 1, max: 500 });
  const links = numberOption(options.links, 75, { min: 0, max: 5000 });
  const previews = numberOption(options.previews, 6, { min: 0, max: 100 });
  const loaded = await loadRoot(root);
  const { fake, socket, writeMode, permissions, directEditor, direct } = loaded;
  if (!fake?.installFoundry) throw new Error(`missing fake Foundry in ${root}`);
  if (!socket?.registerSocket) throw new Error(`missing socket façade in ${root}`);

  const users = makeUsers(fake);
  const env = fake.installFoundry({
    user: users.gm, users: [users.gm, users.alice, users.bob]
  });
  const containers = await fake.makeContainers(env);
  const fixture = await makeFixture({ fake, containers, noteCount: notes, linkCount: links });
  const { shared, layout } = fixture;

  if (condition.mode === "direct") {
    // Independent editing is the only shared-writing model: no write-mode setting exists.
    if (!writeMode || !permissions?.reconcileDirectPermissions) {
      throw new Error(`independent editing is not present in ${root}`);
    }
    globalThis.game.user = users.gm;
    const setup = await permissions.reconcileDirectPermissions();
    if (!setup.ok) throw new Error(`direct permission setup failed: ${setup.reason ?? "unknown"}`);
    // Keep the same documents; only the active-user set is reduced for the no-GM condition.
    globalThis.game.users = condition.gmPresent
      ? userCollection([users.gm, users.alice, users.bob])
      : userCollection([users.alice, users.bob]);
    globalThis.game.user = users.alice;
  } else {
    globalThis.game.user = users.alice;
  }

  socket.registerSocket();
  const recorder = installRecorder({ fake, Hooks: fake.Hooks });
  const driver = createDriver({
    mode: condition.mode,
    socket,
    env,
    fake,
    layout,
    gm: users.gm,
    player: users.alice,
    recorder
  });

  const operations = await runOperationSuite({
    driver, recorder, layout, notes: fixture.notes, condition, previewCount: previews
  });
  const aggregate = aggregateOperations(operations);

  let latency = null;
  let storedSize = null;
  const extras = options.extra === "1" || options.extra === true;
  if (extras && condition.mode === "direct") {
    if (!directEditor?.setDirectSaveSettleMsForTests) {
      latency = { error: "direct editor test hook unavailable in this checkout" };
    } else {
      directEditor.resetDirectEditorForTests?.();
      directEditor.setDirectSaveSettleMsForTests(600);
      const settled = await runLatencyBenchmark({
        dispatchDirect: direct.dispatchDirect,
        fake,
        shared,
        player: users.alice,
        recorder,
        samples: numberOption(options["latency-samples"], 6, { min: 1, max: 100 }),
        settleMs: 600,
        conditionId: condition.id
      });
      directEditor.resetDirectEditorForTests?.();
      directEditor.setDirectSaveSettleMsForTests(0);
      const immediate = await runLatencyBenchmark({
        dispatchDirect: direct.dispatchDirect,
        fake,
        shared,
        player: users.alice,
        recorder,
        samples: numberOption(options["latency-samples"], 6, { min: 1, max: 100 }),
        settleMs: 0,
        conditionId: condition.id
      });
      latency = { configuredSettleMs: 600, withSettle: settled, withoutSettle: immediate };
    }
    directEditor?.setDirectSaveSettleMsForTests?.(0);
    if (direct?.dispatchDirect) {
      storedSize = await runStoredSizeBenchmark({
        dispatchDirect: direct.dispatchDirect,
        fake,
        shared,
        player: users.alice,
        settleMs: 0,
        longBodyChars: numberOption(options["long-body-chars"], 12000, { min: 100, max: 200000 }),
        repeatedSaves: numberOption(options["stored-saves"], 24, { min: 1, max: 64 }),
        staleClaims: numberOption(options["stale-claims"], 48, { min: 1, max: 128 })
      });
    }
  }

  const version = rootVersion(root);
  return {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    generatedAt: nowIso(),
    synthetic: true,
    node: process.version,
    platform: process.platform,
    root,
    version,
    condition,
    runtime: {
      activeGM: globalThis.game.users?.activeGM?.id ?? null,
      activeUser: globalThis.game.user?.id ?? null,
      userCount: [...(globalThis.game.users ?? [])].length,
      independentEditing: condition.mode === "direct",
      directWriteMode: condition.mode === "direct"
    },
    fixture: {
      notes: notes,
      links: links,
      layouts: 1,
      previewsPerTypingOp: previews
    },
    operations,
    aggregate,
    latency,
    storedSize,
    claimContract: detectClaimContract(storedSize)
  };
}

function detectClaimContract(storedSize) {
  if (!storedSize) return null;
  const format = storedSize.repeatedSessions?.final?.format ?? null;
  const hasIds = (storedSize.repeatedSessions?.final?.canonicalWithId ?? 0) > 0;
  const cap = storedSize.manySessions?.observedClaimCap ?? null;
  const ttlBand = storedSize.ttl?.inferredTtlBand ?? null;
  return {
    format,
    claimRecordsHaveId: hasIds,
    observedClaimCap: cap,
    observedTtlBand: ttlBand,
    label: hasIds || format === "array"
      ? "post-change claim contract (id-keyed, 32/14d expected)"
      : "pre-change claim contract (session-keyed, 20/7d expected)",
    expected: "Worker A contract: 32 claims per page, 14-day TTL, unresolved claims protected"
  };
}

function runWorkerProcess({ script, args, outPath }) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 180000
  });
  const file = readJson(outPath);
  return {
    status: result.status,
    signal: result.signal,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
    data: file
  };
}

function conditionArgs(condition, outPath, options) {
  return [
    scriptPath(), "--worker",
    `--root=${condition.root ?? REPO}`,
    `--condition=${condition.id}`,
    `--impl=${condition.impl}`,
    `--mode=${condition.mode}`,
    `--gm=${condition.gmPresent ? "present" : "absent"}`,
    `--journal=${condition.gmJournal}`,
    `--notes=${options.notes}`,
    `--links=${options.links}`,
    `--previews=${options.previews}`,
    `--latency-samples=${options.latencySamples}`,
    `--stored-saves=${options.storedSaves}`,
    `--stale-claims=${options.staleClaims}`,
    `--long-body-chars=${options.longBodyChars}`,
    `--extra=${condition.extra ? "1" : "0"}`,
    `--out=${outPath}`
  ];
}

function scriptPath() {
  return fileURLToPath(import.meta.url);
}

function tableText(report) {
  const lines = [];
  const { conditions } = report;
  lines.push("Synthetic GM-relay vs direct benchmark (fake Foundry documents; not a browser measurement)");
  lines.push(`Node ${report.node}; fixture ${report.fixture.notes} notes / ${report.fixture.links} links; generated ${report.generatedAt}`);
  lines.push("");
  lines.push("Network and document counts by operation");
  lines.push("condition | operation | logical | relayCmd | relayMsg | relayB | peerMsg | peerB | docUpd | docCreate | docB | narrow | wholeArr");
  lines.push("--- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const condition of conditions) {
    if (!condition.ok || !condition.aggregate) continue;
    for (const row of condition.operations ?? []) {
      lines.push([
        condition.condition.id,
        row.name,
        row.logicalCommands,
        row.relayCommands,
        row.gmMessages,
        row.bytes.relayCommands + row.bytes.gmMessages,
        row.peerMessages,
        row.bytes.peerMessages,
        row.documents.updates,
        row.documents.creates,
        row.documents.payloadBytes,
        row.documents.narrowWrites,
        row.documents.wholeCollectionWrites
      ].join(" | "));
    }
  }
  lines.push("");
  lines.push("Aggregate per condition");
  lines.push("condition | logical | relayCmd | relayB | peerMsg | peerB | docUpd | docCreate | docB | narrow | wholeArr | gmWorkUnits");
  lines.push("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const condition of conditions) {
    if (!condition.ok || !condition.aggregate) continue;
    const a = condition.aggregate;
    lines.push([
      condition.condition.id,
      a.logicalCommands,
      a.relayCommands,
      a.relayCommandBytes + a.gmMessageBytes,
      a.peerMessages,
      a.peerMessageBytes,
      a.documentUpdates,
      a.documentCreates,
      a.documentPayloadBytes,
      a.narrowWrites,
      a.wholeCollectionWrites,
      a.gmWorkUnits
    ].join(" | "));
  }
  lines.push("");
  lines.push("GM work proxy (synthetic command handling, not frame rate)");
  lines.push("condition | gm | journal | inbound | outbound | docWrites | uiNotices | previewRenders | boardRefreshes | totalUnits");
  lines.push("--- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const condition of conditions) {
    if (!condition.ok || !condition.aggregate) continue;
    const a = condition.aggregate;
    lines.push([
      condition.condition.id,
      condition.condition.gmPresent ? "present" : "absent",
      condition.condition.gmJournal,
      a.gmInbound,
      a.gmOutbound,
      a.gmDocumentWrites,
      a.gmUiNotifications,
      a.gmPreviewRenders,
      a.gmBoardRefreshes,
      a.gmWorkUnits
    ].join(" | "));
  }
  const latency = conditions.find(condition => condition.latency?.withSettle);
  if (latency) {
    lines.push("");
    lines.push("Direct save latency (fake transport; synthetic, not live network)");
    lines.push("case | samples | min ms | median ms | p95 ms | max ms | write median ms | module-side median ms");
    lines.push("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
    for (const [name, row] of [
      ["settle 0 ms", latency.latency.withoutSettle],
      ["settle 600 ms", latency.latency.withSettle]
    ]) {
      lines.push([
        name,
        row.stats.total.count,
        row.stats.total.min,
        row.stats.total.median,
        row.stats.total.p95,
        row.stats.total.max,
        row.stats.write.median,
        row.stats.moduleSide.median
      ].join(" | "));
    }
  }
  const stored = conditions.find(condition => condition.storedSize);
  if (stored) {
    const s = stored.storedSize;
    lines.push("");
    lines.push("Stored size / saveClaims growth");
    lines.push(`long body: ${s.longBodyBytes} bytes; repeated saves: ${s.repeatedSessions.saves}; stale-session attempts: ${s.manySessions.staleAttempts}`);
    lines.push("case | final body B | final claims B | raw entries | unique claims | format | cap observed | TTL band");
    lines.push("--- | ---: | ---: | ---: | ---: | --- | ---: | ---");
    for (const [name, value] of [
      ["repeated same session", s.repeatedSessions.final],
      ["many stale sessions", s.manySessions.final]
    ]) {
      lines.push([
        name,
        value.bodyBytes,
        value.bytes,
        value.count,
        value.uniqueIdCount,
        value.format,
        name === "many stale sessions" ? s.manySessions.observedClaimCap : "-",
        name === "many stale sessions" ? s.ttl.inferredTtlBand : "-"
      ].join(" | "));
    }
    lines.push(`repeated-save growth: ${s.repeatedSessions.growthBytes} bytes; TTL probe kept 8d=${s.ttl.old8DaysRetained}, 15d=${s.ttl.old15DaysRetained}, unresolved20d=${s.ttl.unresolved20DaysRetained}`);
  }
  lines.push("");
  lines.push("Caveats");
  for (const caveat of report.caveats) lines.push(`- ${caveat}`);
  return `${lines.join("\n")}\n`;
}

async function main() {
  const options = parseArgs();
  if (options.worker) return runWorkerAsFile(options);
  if (options.help) {
    process.stdout.write(readFileSync(fileURLToPath(import.meta.url), "utf8")
      .split("\n").slice(0, 24).join("\n") + "\n");
    return;
  }

  const outPath = typeof options.out === "string" ? options.out : DEFAULT_OUT;
  const outDir = dirname(outPath);
  mkdirSync(outDir, { recursive: true });
  const workerDir = join(outDir, "workers");
  mkdirSync(workerDir, { recursive: true });

  const params = {
    notes: numberOption(options.notes, 50, { min: 1, max: 500 }),
    links: numberOption(options.links, 75, { min: 0, max: 5000 }),
    previews: numberOption(options.previews, 6, { min: 0, max: 100 }),
    latencySamples: numberOption(options["latency-samples"], 6, { min: 1, max: 100 }),
    storedSaves: numberOption(options["stored-saves"], 24, { min: 1, max: 64 }),
    staleClaims: numberOption(options["stale-claims"], 48, { min: 1, max: 128 }),
    longBodyChars: numberOption(options["long-body-chars"], 12000, { min: 100, max: 200000 })
  };

  const baseline = ensureBaseline(options.baseline ?? "auto");
  const conditions = [];
  if (baseline.ok) {
    conditions.push(
      {
        id: "baseline-relay-gm-closed", impl: "baseline", root: baseline.root,
        mode: "relay", gmPresent: true, gmJournal: "closed", extra: false
      },
      {
        id: "baseline-relay-gm-open", impl: "baseline", root: baseline.root,
        mode: "relay", gmPresent: true, gmJournal: "open", extra: false
      }
    );
  }
  conditions.push(
    {
      id: "feature-relay-gm-closed", impl: "feature", root: REPO,
      mode: "relay", gmPresent: true, gmJournal: "closed", extra: false
    },
    {
      id: "feature-relay-gm-open", impl: "feature", root: REPO,
      mode: "relay", gmPresent: true, gmJournal: "open", extra: false
    },
    {
      id: "feature-direct-no-gm", impl: "feature", root: REPO,
      mode: "direct", gmPresent: false, gmJournal: "closed", extra: true
    },
    {
      id: "feature-direct-gm-present-open", impl: "feature", root: REPO,
      mode: "direct", gmPresent: true, gmJournal: "open", extra: false
    }
  );

  const runs = [];
  for (const condition of conditions) {
    const workerOut = join(workerDir, `${condition.id}.json`);
    const outcome = runWorkerProcess({
      script: scriptPath(),
      args: conditionArgs(condition, workerOut, params),
      outPath: workerOut
    });
    if (outcome.data?.ok) {
      runs.push(outcome.data);
    } else {
      runs.push({
        ok: false,
        condition: {
          id: condition.id, impl: condition.impl, mode: condition.mode,
          gmPresent: condition.gmPresent, gmJournal: condition.gmJournal
        },
        error: outcome.data?.error ?? `worker exited ${outcome.status}${outcome.signal ? ` (${outcome.signal})` : ""}`,
        stderr: outcome.stderr.split("\n").slice(0, 20),
        stdout: outcome.stdout.split("\n").slice(-10),
        root: condition.root
      });
    }
  }

  const caveats = [
    "All numbers are synthetic Node/fake-Foundry counts. No Foundry instance, browser, GPU, live world or real network was used.",
    "GM journal open is modeled, not rendered: one coalesced board-refresh job per operation with document writes, plus one preview render per relayed preview. It is not a frame-rate measurement.",
    "Relay workers deliver client messages to the GM and GM replies back in one Node process. Real socket/network latency, serializer cost and replication delay are not included.",
    "The 0.13.2 baseline has no direct mode, so baseline rows are relay-only. Direct is compared with the feature relay rows.",
    "The direct save latency uses the module's test hook to set the settle window to 0 and 600 ms. Module-side latency is total minus the configured settle wait, not a profiler trace.",
    "Document update payload bytes are JSON byte lengths of the fake update patch. They are not Foundry database or network payload sizes.",
    "Direct mode with no GM still emits ephemeral preview messages to other players. Preview counts are per emitted message, not per recipient socket.",
    "Relay counts include the GM's canvas-history writeApplied traffic. Direct writes do not use that relay acknowledgement path; the difference is behavior, not a counting artifact.",
    "The benchmark detects the saveClaims shape it finds at runtime. This run's label is in claimContract; a later Worker A/C change can alter it.",
    "Whole-array writes are counted when an update patch names a whole collection field (cards/links/pins/labels/pinLinks/saveClaims). Targeted object writes such as one card key are counted as narrow."
  ];
  if (!baseline.ok) caveats.push(`Baseline unavailable: ${baseline.blocker}`);

  const report = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: nowIso(),
    synthetic: true,
    node: process.version,
    platform: process.platform,
    repo: REPO,
    repoState: repoState(),
    parameters: params,
    baseline: {
      attempted: options.baseline !== "none",
      ok: baseline.ok,
      root: baseline.root,
      commit: BASELINE_COMMIT,
      version: baseline.version ?? null,
      source: baseline.source ?? null,
      blocker: baseline.blocker ?? null
    },
    fixture: {
      notes: params.notes,
      links: params.links,
      previewsPerTypingOp: params.previews
    },
    conditions: runs,
    caveats
  };

  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  const table = tableText(report);
  writeFileSync(join(outDir, "table.txt"), table);
  process.stdout.write(table);
  process.stdout.write(`\nJSON: ${outPath}\nTable: ${join(outDir, "table.txt")}\n`);
}

async function runWorkerAsFile(options) {
  const outPath = typeof options.out === "string"
    ? options.out : join("/tmp/opencode/perf-gm-free", "worker.json");
  mkdirSync(dirname(outPath), { recursive: true });
  // Runtime settle timers are deliberately unref'd in shipping code. Keep this diagnostic
  // process alive while it awaits them, then clear the ref'd handle before exiting.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const data = await runWorker(options);
    writeFileSync(outPath, `${JSON.stringify(data, null, 2)}\n`);
    process.stdout.write(`worker ${options.condition}: ok\n`);
  } catch (error) {
    const data = {
      ok: false,
      condition: {
        id: options.condition, impl: options.impl, mode: options.mode,
        gmPresent: options.gm !== "absent", gmJournal: options.journal === "open" ? "open" : "closed"
      },
      root: options.root,
      error: error?.message ?? String(error),
      stack: String(error?.stack ?? "").split("\n").slice(0, 12)
    };
    writeFileSync(outPath, `${JSON.stringify(data, null, 2)}\n`);
    process.stderr.write(`${data.error}\n`);
    process.exitCode = 1;
  } finally {
    clearInterval(keepAlive);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
