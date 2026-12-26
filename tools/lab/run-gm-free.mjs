#!/usr/bin/env node
/*
 * Repeatable real-Foundry verification for the two-player / no-GM journal flow.
 *
 * Test tooling only: this file is not shipped and never runs during normal module use.
 *
 * It is deliberately explicit about its blast radius:
 *   - one Foundry instance against the disposable lab data path;
 *   - the server is started/stopped by this process only when --start-server is used;
 *   - module files are compared with the checkout before any world mutation;
 *   - every run uses a new random run id, request id and client session id;
 *   - all waits are bounded and every failed check gets a screenshot plus console log.
 */

import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

import {
  MODULE_TREE_ENTRIES, canonicalJson, diffTrees, fileSha256, gitInfo, gitResolve, hashTree, nowIso,
  randomId, sanitizeName, sleep, snapshotGitRef, syncModuleEntries, tail, writeJson
} from "./support.mjs";
import {
  ROUND2_REQUIREMENTS, ROUND2_SCENARIOS, runRound2Scenario
} from "./round2.mjs";
import { runRound3Scenario } from "./round3.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const DEFAULT_PLAYWRIGHT = "/home/Riv/Projects/pt-harness/node_modules/playwright";
const DEFAULT_FOUNDRY_MAIN = "/home/Riv/foundry-v14/resources/app/main.mjs";
const DEFAULT_DATA_PATH = "/home/Riv/Projects/journalinator-gm-free-lab/data";
const DEFAULT_OUT_ROOT = "/tmp/opencode/gm-offline-run2";
const MODULE_ID = "fvtt-journalinator";
const ENTRY_URL = "/modules/fvtt-journalinator/scripts/init.mjs";
const SCENARIOS = new Set([
  "ui", "core", "links", "defects", "rollback", "reload", "restart",
  ...ROUND2_SCENARIOS, "round3", "round3pins"
]);
const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

function usage() {
  return `Usage: node tools/lab/run-gm-free.mjs [options]

Options:
  --data-path=PATH       Disposable Foundry user-data directory (default: ${DEFAULT_DATA_PATH})
  --port=N               Foundry port (default: 30019)
  --base-url=URL         Existing local server URL (default: http://127.0.0.1:<port>)
  --world=ID             Expected world id (default: jn-lab)
  --module-source=PATH   Checkout/worktree whose shipping files must be served
                         (default: ${REPO_ROOT})
  --module-ref=REF       Snapshot a clean git ref (e.g. HEAD or a commit) as the module source
                         instead of using the working tree. This is the reproducible mode.
  --module-dir=PATH      Served module copy (default: <data-path>/Data/modules/fvtt-journalinator)
  --sync-module          Copy module-source shipping entries into module-dir before running
  --start-server         Spawn Foundry if the port is not already open
  --restart-server       Restart Foundry for the reload/restart scenario (runner-owned only)
  --foundry-main=PATH    Foundry main.mjs (default: ${DEFAULT_FOUNDRY_MAIN})
  --out=PATH             Evidence directory (default: ${DEFAULT_OUT_ROOT}/run-<runId>)
  --scenario=LIST        Comma-separated: ui|core|links|defects|rollback|reload|restart|
                         private|users|multitab|recovery|boardui|gmflap|setupfailure|round3|round3pins|all
                         (default: all)
  --headful              Show the browser
  --skip-mode-restore    Perf-only lab run; restore the fixed world snapshot after shutdown
  --help                 Show this text

Exit codes: 0 all selected checks passed; 1 at least one check failed (a reproduced defect is a
failure until fixed); 2 preflight/blocker prevented a run.
`;
}

function parseArgs(argv) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const raw = token.slice(2);
    const split = raw.indexOf("=");
    const key = split >= 0 ? raw.slice(0, split) : raw;
    const value = split >= 0 ? raw.slice(split + 1) : true;
    args[key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
  }
  return args;
}

function parseScenarios(raw) {
  if (!raw || raw === "all") return [...SCENARIOS].filter(name => name !== "round3pins");
  const selected = String(raw).split(",").map(value => value.trim()).filter(Boolean);
  for (const scenario of selected) {
    if (!SCENARIOS.has(scenario)) throw new Error(`Unknown scenario: ${scenario}`);
  }
  return selected;
}

function normalizePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${value}`);
  return port;
}

function buildConfig(args) {
  const port = normalizePort(args.port ?? 30019);
  const dataPath = path.resolve(args.dataPath ?? DEFAULT_DATA_PATH);
  const moduleDir = path.resolve(args.moduleDir
    ?? path.join(dataPath, "Data", "modules", MODULE_ID));
  const moduleSource = path.resolve(args.moduleSource ?? REPO_ROOT);
  const runId = randomId(10);
  const outDir = path.resolve(args.out ?? path.join(DEFAULT_OUT_ROOT, `run-${runId}`));
  const scenarios = parseScenarios(args.scenario);
  if (args.skipModeRestore === true && (scenarios.length !== 1 || scenarios[0] !== "perf")) {
    throw new Error("--skip-mode-restore is only available for the disposable perf scenario");
  }
  return {
    runId,
    port,
    dataPath,
    moduleDir,
    moduleSource,
    moduleRef: args.moduleRef == null ? null : String(args.moduleRef),
    moduleSourceRoot: moduleSource,
    baseUrl: String(args.baseUrl ?? `http://127.0.0.1:${port}`).replace(/\/+$/, ""),
    world: String(args.world ?? "jn-lab"),
    foundryMain: path.resolve(args.foundryMain ?? DEFAULT_FOUNDRY_MAIN),
    outDir,
    startServer: args.startServer === true,
    restartServer: args.restartServer === true,
    syncModule: args.syncModule === true,
    headful: args.headful === true,
    skipModeRestore: args.skipModeRestore === true,
    scenarios,
    playwright: args.playwright ? path.resolve(args.playwright) : DEFAULT_PLAYWRIGHT
  };
}

/* ------------------------------------------------------------------------------------------------
 * Evidence
 * ---------------------------------------------------------------------------------------------- */

class Artifacts {
  constructor(config) {
    this.config = config;
    this.dir = config.outDir;
    this.checks = [];
    this.startedAt = nowIso();
    this.finishedAt = null;
    this.status = "running";
    this.defects = {};
    this.skipped = [];
    this.blockedChecks = [];
    this.requirementTitles = { ...ROUND2_REQUIREMENTS };
    this.clientLogs = new Map();
    this.sequence = 0;
    for (const sub of ["screenshots", "state", "console"]) {
      fs.mkdirSync(path.join(this.dir, sub), { recursive: true });
    }
  }

  meta(value) {
    this.metadata = value;
    writeJson(path.join(this.dir, "metadata.json"), value);
  }

  summary(extra = {}) {
    return {
      runId: this.config.runId,
      status: this.status,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      config: this.config,
      metadata: this.metadata ?? null,
      preflight: this.preflight ?? null,
      defects: this.defects,
      blocker: this.blocker ?? null,
      serverStop: this.serverStop ?? null,
      skipped: this.skipped,
      blocked: this.blockedChecks,
      checkCount: this.checks.length,
      passed: this.checks.filter(check => check.ok && !check.blocked).length,
      failed: this.checks.filter(check => !check.ok).length,
      blockedCount: this.blockedChecks.length,
      requirements: this.requirementSummary(),
      checks: this.checks,
      ...extra
    };
  }

  /** Group checks by Round 2 requirement so the controller can read one machine summary. */
  requirementSummary() {
    const groups = new Map();
    for (const entry of this.checks) {
      const id = entry.requirement ?? "general";
      if (!groups.has(id)) {
        groups.set(id, {
          id,
          title: this.requirementTitles[id] ?? id,
          passed: 0,
          failed: 0,
          blocked: 0,
          checks: []
        });
      }
      const group = groups.get(id);
      const status = entry.blocked ? "blocked" : (entry.ok ? "passed" : "failed");
      group[status] += 1;
      group.checks.push({
        group: entry.group,
        name: entry.name,
        status,
        ms: entry.ms ?? null,
        error: entry.error ?? null,
        artifacts: entry.artifacts ?? null
      });
    }
    return [...groups.values()].map(group => ({
      ...group,
      status: group.failed ? "failed" : (group.blocked ? "blocked" : "passed")
    }));
  }

  matrix(extra = {}) {
    const checks = this.checks.map(entry => ({
      group: entry.group,
      name: entry.name,
      requirement: entry.requirement ?? "general",
      kind: entry.kind ?? null,
      status: entry.blocked ? "blocked" : (entry.ok ? "passed" : "failed"),
      ms: entry.ms ?? null,
      error: entry.error ?? null,
      blockedReason: entry.blockedReason ?? null,
      details: entry.details ?? null,
      artifacts: entry.artifacts ?? null
    }));
    return {
      runId: this.config.runId,
      status: this.status,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      commit: this.metadata?.checkoutGit?.commit ?? null,
      branch: this.metadata?.checkoutGit?.branch ?? null,
      moduleRef: this.metadata?.moduleRef ?? null,
      moduleRefCommit: this.metadata?.moduleRefCommit ?? null,
      moduleHash: this.module?.source?.hash ?? null,
      world: this.config.world,
      foundry: this.preflight?.initialState?.foundry ?? null,
      requirements: this.requirementSummary(),
      checks,
      blocked: this.blockedChecks,
      defects: this.defects,
      ...extra
    };
  }

  write(extra = {}) {
    writeJson(path.join(this.dir, "run.json"), this.summary(extra));
    writeJson(path.join(this.dir, "matrix.json"), this.matrix(extra));
  }

  append(client, line) {
    const file = path.join(this.dir, "console", `${sanitizeName(client)}.log`);
    fs.appendFileSync(file, `${line}\n`);
  }

  addCheck(check) {
    this.checks.push(check);
    this.write();
  }

  /**
   * A blocked check is neither a pass nor a product failure. It records that the repeatable
   * scenario ran but the integrated build does not yet expose the command it needs.
   */
  addBlocked(check) {
    const entry = {
      group: check.group,
      name: check.name,
      ok: true,
      blocked: true,
      blockedReason: check.reason ?? "blocked",
      details: check.details ?? null,
      requirement: check.requirement ?? null,
      kind: check.kind ?? "blocked",
      ms: check.ms ?? 0,
      artifacts: check.artifacts ?? null
    };
    this.checks.push(entry);
    this.blockedChecks.push(entry);
    this.write();
  }

  async screenshot(page, label) {
    const file = path.join(this.dir, "screenshots",
      `${String(++this.sequence).padStart(2, "0")}-${sanitizeName(label)}.png`);
    try {
      await page.screenshot({ path: file, fullPage: false, timeout: 5000 });
      return file;
    } catch {
      return null;
    }
  }

  async captureFailure(checkName, error, clients) {
    const artifacts = [];
    for (const client of clients) {
      const page = client?.page;
      if (!page || page.isClosed()) continue;
      const screenshot = await this.screenshot(page, `FAIL-${checkName}-${client.name}`);
      if (screenshot) artifacts.push(screenshot);
      const stateFile = path.join(this.dir, "state",
        `${String(++this.sequence).padStart(2, "0")}-FAIL-${sanitizeName(checkName)}-${sanitizeName(client.name)}.json`);
      try {
        const state = await page.evaluate(() => {
          const ids = globalThis.game?.settings?.get?.("fvtt-journalinator", "containerIds") ?? null;
          const shared = ids ? globalThis.game?.journal?.get?.(ids.shared) : null;
          return {
            url: location.href,
            ready: !!globalThis.game?.ready,
            world: globalThis.game?.world?.id ?? null,
            user: globalThis.game?.user?.name ?? null,
            activeGM: globalThis.game?.users?.activeGM?.id ?? null,
            bodyText: (document.body?.innerText ?? "").slice(0, 4000),
            cards: [...document.querySelectorAll(".jn-card")].slice(0, 40).map(card => ({
              id: card.dataset.id ?? null,
              text: (card.innerText ?? card.textContent ?? "").slice(0, 120),
              left: card.style.left || null,
              top: card.style.top || null
            })),
            pageCount: shared?.pages?.size ?? null
          };
        });
        writeJson(stateFile, state);
        artifacts.push(stateFile);
      } catch {
        // The page may be navigating/reloading. The screenshot and console log still exist.
      }
    }
    if (artifacts.length) {
      const errorDir = path.join(this.dir, "state",
        `${String(++this.sequence).padStart(2, "0")}-FAIL-${sanitizeName(checkName)}-error.json`);
      writeJson(errorDir, {
        name: error?.name ?? "Error",
        message: error?.message ?? String(error),
        stack: error?.stack ?? null,
        details: error?.details ?? null
      });
      artifacts.push(errorDir);
    }
    return artifacts;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Foundry process + module preflight
 * ---------------------------------------------------------------------------------------------- */

function portOpen(port, host = "127.0.0.1", timeout = 500) {
  return new Promise(resolve => {
    const socket = net.connect({ port, host });
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeout);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

class FoundryServer {
  constructor(config, artifacts) {
    this.config = config;
    this.artifacts = artifacts;
    this.logPath = path.join(artifacts.dir, "server.log");
    this.child = null;
    this.owned = false;
    this.existedBefore = false;
  }

  async ensure() {
    this.existedBefore = await portOpen(this.config.port);
    if (this.existedBefore) {
      this.owned = false;
      return { started: false, existing: true, port: this.config.port };
    }
    if (!this.config.startServer) {
      throw new Error(
        `Foundry is not listening on port ${this.config.port}. Start it separately or pass --start-server.`);
    }
    await this.start();
    return { started: true, existing: false, port: this.config.port };
  }

  async start() {
    if (!fs.existsSync(this.config.foundryMain)) {
      throw new Error(`Foundry main.mjs not found: ${this.config.foundryMain}`);
    }
    if (this.child && this.child.exitCode === null) return;
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    this.artifacts.append("server", `${nowIso()} starting ${this.config.foundryMain}`);
    const logFd = fs.openSync(this.logPath, "a");
    const args = [
      this.config.foundryMain,
      `--dataPath=${this.config.dataPath}`,
      `--port=${this.config.port}`,
      `--world=${this.config.world}`,
      "--noupnp",
      "--noupdate"
    ];
    this.child = spawn(process.execPath, args, {
      cwd: path.dirname(this.config.foundryMain),
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env }
    });
    fs.closeSync(logFd);
    this.owned = true;
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      if (this.child.exitCode !== null) {
        throw new Error(
          `Foundry exited with code ${this.child.exitCode}. Server log tail:\n${tail(this.logPath)}`);
      }
      if (await portOpen(this.config.port)) {
        // Foundry's invitation/address discovery finishes just after the socket starts listening.
        // Joining in that tiny window can serve a /join page whose ReleaseData is still incomplete.
        await sleep(3000);
        this.artifacts.append("server", `${nowIso()} listening on ${this.config.port}`);
        return;
      }
      await sleep(250);
    }
    throw new Error(`Foundry did not listen on port ${this.config.port} within 90s. ` +
      `Server log tail:\n${tail(this.logPath)}`);
  }

  async stop() {
    if (!this.owned || !this.child || this.child.exitCode !== null) {
      return { stopped: false, owned: this.owned };
    }
    const child = this.child;
    this.artifacts.append("server", `${nowIso()} stopping pid ${child.pid}`);
    child.kill("SIGTERM");
    const exited = await Promise.race([
      once(child, "exit").then(() => true),
      sleep(15000).then(() => false)
    ]);
    if (!exited) {
      this.artifacts.append("server", `${nowIso()} SIGTERM timed out; sending SIGKILL`);
      child.kill("SIGKILL");
      await Promise.race([once(child, "exit"), sleep(5000)]);
    }
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && await portOpen(this.config.port)) await sleep(200);
    const closed = !(await portOpen(this.config.port));
    this.artifacts.append("server", `${nowIso()} stopped; portClosed=${closed}`);
    this.child = null;
    this.owned = false;
    return { stopped: true, portClosed: closed };
  }

  async restart() {
    if (!this.owned) {
      throw new Error("Refusing to restart a Foundry instance this runner did not start.");
    }
    await this.stop();
    await this.start();
    return { restarted: true, port: this.config.port };
  }
}

function verifyModuleCopy(config, artifacts) {
  const source = hashTree(config.moduleSource, MODULE_TREE_ENTRIES);
  let target = hashTree(config.moduleDir, MODULE_TREE_ENTRIES);
  let diff = diffTrees(source, target);
  const result = {
    entries: MODULE_TREE_ENTRIES,
    source: { ...source, perFile: undefined },
    target: { ...target, perFile: undefined },
    diff,
    synced: false,
    backup: null
  };

  if (!diff.equal && config.syncModule) {
    const backup = path.join(artifacts.dir, "module-backup");
    if (fs.existsSync(config.moduleDir)) {
      fs.rmSync(backup, { recursive: true, force: true });
      fs.cpSync(config.moduleDir, backup, { recursive: true, force: true, dereference: false });
      result.backup = backup;
    }
    syncModuleEntries(config.moduleSource, config.moduleDir, MODULE_TREE_ENTRIES);
    target = hashTree(config.moduleDir, MODULE_TREE_ENTRIES);
    diff = diffTrees(source, target);
    result.synced = true;
    result.target = { ...target, perFile: undefined };
    result.diff = diff;
  }

  artifacts.module = result;
  writeJson(path.join(artifacts.dir, "module-verification.json"), result);
  return result;
}

async function fetchHash(url) {
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  return {
    url,
    status: response.status,
    bytes: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex")
  };
}

async function verifyServedModule(config, artifacts) {
  const files = [
    "module.json",
    "scripts/init.mjs",
    "scripts/socket/direct.mjs",
    "scripts/socket/direct-editor.mjs",
    "scripts/store/direct-permissions.mjs"
  ];
  const served = [];
  for (const file of files) {
    const fetched = await fetchHash(`${config.baseUrl}/modules/${MODULE_ID}/${file}`);
    const disk = path.join(config.moduleDir, file);
    served.push({
      ...fetched,
      diskSha256: fs.existsSync(disk) ? fileSha256(disk) : null,
      matchesDisk: fs.existsSync(disk) && fileSha256(disk) === fetched.sha256
    });
  }
  artifacts.servedModule = served;
  writeJson(path.join(artifacts.dir, "served-module.json"), served);
  return served;
}

/* ------------------------------------------------------------------------------------------------
 * Browser clients
 * ---------------------------------------------------------------------------------------------- */

function loadPlaywright(config) {
  const require = createRequire(import.meta.url);
  try {
    return require(config.playwright);
  } catch (error) {
    throw new Error(`Cannot load Playwright from ${config.playwright}: ${error.message}`);
  }
}

class Lab {
  constructor(config, artifacts, browser) {
    this.config = config;
    this.artifacts = artifacts;
    this.browser = browser;
    this.clients = new Map();
    this.fixtures = {};
    this.permissionBaseline = null;
    this.initialMode = null;
    this.markers = new Map();
  }

  marker(label) {
    const value = `JN-LAB-${this.config.runId}-${String(label).replace(/[^a-zA-Z0-9]+/g, "-")}`;
    this.markers.set(label, value);
    return value;
  }

  #watch(client, page) {
    client.page = page;
    page.setDefaultTimeout(15000);
    page.on("console", message => {
      const line = `${nowIso()} [${message.type()}] ${message.text()}`;
      this.artifacts.append(client.name, line);
      if (message.type() === "error") client.consoleErrors.push(message.text());
    });
    page.on("pageerror", error => {
      client.pageErrors.push(error.message);
      this.artifacts.append(client.name, `${nowIso()} [pageerror] ${error.message}`);
    });
    page.on("requestfailed", request => {
      const failure = request.failure()?.errorText ?? "unknown";
      if (!/net::ERR_ABORTED/.test(failure)) {
        this.artifacts.append(client.name, `${nowIso()} [requestfailed] ${request.url()} ${failure}`);
      }
    });
    return client;
  }

  #client(name, context, page) {
    return this.#watch({
      name,
      context,
      page,
      appOpen: false,
      consoleErrors: [],
      pageErrors: []
    }, page);
  }

  async #newContext() {
    const context = await this.browser.newContext({
      viewport: { width: 1440, height: 1000 },
      acceptDownloads: false
    });
    await context.addInitScript(() => localStorage.setItem("core.noCanvas", "true"));
    return context;
  }

  /**
   * Boot one page either through the join form (fresh session) or the game URL (the browser
   * context already holds a session, used by same-profile tabs and reloads).
   */
  async #boot(client, { username = null } = {}) {
    const page = client.page;
    if (username) {
      await page.goto(`${this.config.baseUrl}/join`, {
        waitUntil: "domcontentloaded",
        timeout: 45000
      });
      const input = page.locator("[name=username]").first();
      // The join form is rendered after the client and localization files load; the original
      // locator.fill() call auto-waited, so do an explicit bounded wait before deciding the
      // context was already signed in.
      await page.waitForSelector("[name=username]", { timeout: 45000 });
      await input.fill(username);
      await page.locator("button[name=join]").first().click();
    } else {
      await page.goto(this.config.baseUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
    }
    await page.waitForFunction(() => globalThis.game?.ready === true, null, { timeout: 90000 });
    await page.evaluate(async () => {
      globalThis.jn = await import("/modules/fvtt-journalinator/scripts/socket.mjs");
      globalThis.labIds = game.settings.get("fvtt-journalinator", "containerIds");
      globalThis.labShared = game.journal.get(labIds.shared);
      globalThis.labEmits = [];
      const emit = game.socket.emit.bind(game.socket);
      game.socket.emit = (event, message, options) => {
        if (event === "module.fvtt-journalinator") {
          globalThis.labEmits.push({ type: message?.type ?? null, at: Date.now() });
        }
        return emit(event, message, options);
      };
    });
    client.appOpen = false;
    return client;
  }

  async join(name, { app = false, username = name } = {}) {
    const existing = this.clients.get(name);
    if (existing && !existing.page.isClosed()) {
      if (app && !existing.appOpen) await this.openApp(existing);
      return existing;
    }
    const context = await this.#newContext();
    const page = await context.newPage();
    const client = this.#client(name, context, page);
    client.username = username;
    await this.#boot(client, { username });
    this.clients.set(name, client);
    if (app) await this.openApp(client);
    return client;
  }

  /** Log in a second, separate break-out context as an already-registered account name. */
  async joinAs(name, username, { app = false } = {}) {
    return this.join(name, { app, username });
  }

  /**
   * Open a second tab in the same browser profile as an existing client. Both tabs share
   * cookies and localStorage but have their own JS context and sessionStorage tab id.
   */
  async joinTab(name, { tabName = `${name} (tab)`, app = false } = {}) {
    const base = this.clients.get(name);
    if (!base) throw new Error(`No existing client ${name} for a same-profile tab`);
    const context = base.context;
    const page = await context.newPage();
    const client = this.#client(tabName, context, page);
    client.username = base.username ?? name;
    await this.#boot(client, { username: client.username });
    this.clients.set(tabName, client);
    if (app) await this.openApp(client);
    return client;
  }

  /** Reload one client page while preserving its browser context (cookies, localStorage). */
  async reload(name, { app = false } = {}) {
    const client = this.clients.get(name);
    if (!client) throw new Error(`No client ${name} to reload`);
    const context = client.context;
    if (!client.page.isClosed()) await client.page.close().catch(() => {});
    const page = await context.newPage();
    this.#watch(client, page);
    await this.#boot(client, { username: client.username ?? null });
    if (app) await this.openApp(client);
    return client;
  }

  async openApp(client) {
    if (client.appOpen && !client.page.isClosed()) {
      const alive = await client.page.evaluate(() => !!globalThis.labApp?.rendered).catch(() => false);
      if (alive) return;
    }
    await client.page.evaluate(async () => {
      const { default: JournalApp } = await import(
        "/modules/fvtt-journalinator/scripts/app/journal-app.mjs");
      try {
        await globalThis.labApp?.close?.({ reason: "lab-runner-reopen" });
      } catch {
        // A previous instance may already be closed.
      }
      globalThis.labApp = new JournalApp();
      await globalThis.labApp.render({ force: true });
      await new Promise(resolve => setTimeout(resolve, 500));
    });
    await client.page.waitForFunction(
      () => !!globalThis.labApp?.rendered && !!document.querySelector(".journalinator-body"),
      null,
      { timeout: 20000 }
    );
    client.appOpen = true;
  }

  async close(name) {
    const client = this.clients.get(name);
    if (!client) return;
    this.clients.delete(name);
    try {
      if (!client.page.isClosed()) {
        // Let Foundry observe the socket transport closing. Calling game.socket.disconnect()
        // first can skip the server's user deactivation broadcast and leave users.activeGM
        // pointing at the closed client indefinitely.
        await client.page.close({ runBeforeUnload: true });
      }
    } catch {
      // A crashed/navigating page may already be gone.
    }
    try {
      await client.context.close();
    } catch {
      // Closing a crashed context is still successful cleanup.
    }
    await sleep(250);
  }

  async closeAll() {
    for (const name of [...this.clients.keys()]) await this.close(name);
  }

  /** Bounded GM-free wait. Returns false instead of aborting the whole matrix on a stale GM. */
  async waitNoGM(client, timeout = 30000) {
    try {
      await client.page.waitForFunction(() => !game.users.activeGM, null, { timeout });
      return true;
    } catch {
      // Foundry can publish the final user-presence event just after the first deadline.
      // Retry the same live assertion briefly before marking this lab check blocked.
      try {
        await client.page.waitForFunction(() => !game.users.activeGM, null, { timeout: 5000 });
        return true;
      } catch {
        return client.page.evaluate(() => !game.users.activeGM).catch(() => false);
      }
    }
  }

  async state(client) {
    return client.page.evaluate(() => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const layout = shared?.pages?.get(ids.layoutPage);
      return {
        world: game.world?.id ?? null,
        foundry: game.version,
        moduleVersion: game.modules.get("fvtt-journalinator")?.version ?? null,
        system: game.system?.id ?? null,
        user: game.user?.name ?? null,
        isGM: !!game.user?.isGM,
        activeGM: game.users?.activeGM?.id ?? null,
        mode: game.settings.get("fvtt-journalinator", "sharedWriteMode"),
        ids,
        userIds: Object.fromEntries([...game.users].map(user => [user.name, user.id])),
        noteCount: shared?.pages?.size ?? null,
        cardCount: Object.keys(layout?.system?.cards ?? {}).length
      };
    });
  }

  async setMode(client, mode) {
    return client.page.evaluate(async targetMode => {
      await game.settings.set("fvtt-journalinator", "sharedWriteMode", targetMode);
      // The setting's onChange hook starts an asynchronous reconcile. Give it a moment, then
      // call the idempotent seam explicitly so the returned data is deterministic.
      await new Promise(resolve => setTimeout(resolve, 700));
      const { reconcileDirectPermissions } = await import(
        "/modules/fvtt-journalinator/scripts/store/direct-permissions.mjs");
      const result = await reconcileDirectPermissions();
      return {
        mode: game.settings.get("fvtt-journalinator", "sharedWriteMode"),
        result,
        backup: game.settings.get("fvtt-journalinator", "directModeOwnershipBackup")
      };
    }, mode);
  }

  async permissionSnapshot(client) {
    return client.page.evaluate(() => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const history = game.journal.get(ids.history);
      const normalize = map => Object.fromEntries(
        Object.entries(map ?? {}).sort(([left], [right]) => left.localeCompare(right)));
      const docs = {};
      const collect = (journal, prefix) => {
        if (!journal) return;
        docs[prefix] = normalize(journal.ownership);
        for (const page of journal.pages ?? []) {
          docs[`${prefix}.${page.id}`] = {
            type: page.type,
            ownership: normalize(page.ownership)
          };
        }
      };
      collect(shared, "shared");
      collect(history, "history");
      return {
        mode: game.settings.get("fvtt-journalinator", "sharedWriteMode"),
        ids,
        backup: game.settings.get("fvtt-journalinator", "directModeOwnershipBackup"),
        docs
      };
    });
  }

  async createNote(client, label, options = {}) {
    const marker = this.marker(label);
    const x = options.x ?? 120 + Math.floor(Math.random() * 320);
    const y = options.y ?? 120 + Math.floor(Math.random() * 320);
    const body = options.body ?? `# ${marker}\n\nDirect note from ${client.name}.\n\n**Markdown** survives.`;
    const requestId = `create-${this.config.runId}-${label}-${randomId(4)}`;
    const reply = await client.page.evaluate(async ({ body, x, y, requestId, skin }) => {
      const before = globalThis.labEmits.length;
      const result = await globalThis.jn.requestEditReply({
        type: "createNote",
        body,
        layout: "plain",
        skin,
        x,
        y,
        requestId
      }, { timeoutMs: 20000 });
      return { result, emits: globalThis.labEmits.slice(before) };
    }, { body, x, y, requestId, skin: SKIN });
    return {
      noteId: reply.result?.noteId ?? null,
      marker,
      body,
      x,
      y,
      requestId,
      reply: reply.result,
      emits: reply.emits
    };
  }

  async moveCard(client, noteId, x, y) {
    return client.page.evaluate(async ({ noteId, x, y }) => {
      const before = globalThis.labEmits.length;
      const reply = await globalThis.jn.requestWrite({ type: "moveCard", noteId, x, y });
      return { reply, emits: globalThis.labEmits.slice(before) };
    }, { noteId, x, y });
  }

  async noteState(client, noteId) {
    return client.page.evaluate(id => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const layout = shared?.pages?.get(ids.layoutPage);
      const note = shared?.pages?.get(id) ?? null;
      const card = layout?.system?.cards?.[id] ?? null;
      return {
        notePresent: !!note,
        body: note?.system?.body ?? null,
        revision: note?.system?.revision ?? null,
        deleted: note?.system?.deleted ?? null,
        card: card ? {
          x: card.x,
          y: card.y,
          layer: card.layer,
          sizing: card.sizing,
          rotation: card.rotation
        } : null,
        ownership: note?.ownership ?? null,
        playerLevel: note
          ? (note.ownership?.[game.user.id] ?? note.ownership?.default ?? 0) : null
      };
    }, noteId);
  }

  async domCard(client, noteId) {
    return client.page.evaluate(id => {
      const card = document.querySelector(`.jn-card[data-id="${CSS.escape(id)}"]`);
      if (!card) {
        const first = document.querySelector(".jn-card");
        return {
          present: false,
          firstCardId: first?.dataset.id ?? null,
          firstCardText: (first?.innerText ?? first?.textContent ?? "").slice(0, 160)
        };
      }
      const style = getComputedStyle(card);
      const body = card.querySelector(".jn-note-body");
      return {
        present: true,
        id: card.dataset.id,
        text: (body?.innerText ?? body?.textContent ?? card.innerText ?? "").slice(0, 500),
        left: Number.parseFloat(card.style.left),
        top: Number.parseFloat(card.style.top),
        visible: style.display !== "none" && style.visibility !== "hidden"
          && card.getClientRects().length > 0,
        width: card.getBoundingClientRect().width,
        height: card.getBoundingClientRect().height,
        classes: card.className
      };
    }, noteId);
  }

  async waitForNote(client, noteId, { marker = null, timeout = 20000 } = {}) {
    const started = Date.now();
    await client.page.waitForFunction(({ id, marker }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      if (!shared?.pages?.has(id)) return false;
      if (marker && !String(shared.pages.get(id).system?.body ?? "").includes(marker)) return false;
      const layout = shared.pages.get(ids.layoutPage);
      return !!layout?.system?.cards?.[id];
    }, { id: noteId, marker }, { timeout });
    return Date.now() - started;
  }

  async waitForCard(client, noteId, { marker = null, timeout = 20000 } = {}) {
    const started = Date.now();
    await client.page.waitForFunction(({ id, marker }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      if (!shared?.pages?.has(id)) return false;
      if (marker && !String(shared.pages.get(id).system?.body ?? "").includes(marker)) return false;
      const layout = shared.pages.get(ids.layoutPage);
      if (!layout?.system?.cards?.[id]) return false;
      const card = document.querySelector(`.jn-card[data-id="${CSS.escape(id)}"]`);
      if (!card || card.getClientRects().length === 0) return false;
      const text = card.querySelector(".jn-note-body")?.innerText
        ?? card.querySelector(".jn-note-body")?.textContent ?? card.innerText ?? "";
      return !marker || text.includes(marker);
    }, { id: noteId, marker }, { timeout });
    return Date.now() - started;
  }

  async waitForGeometry(client, noteId, x, y, timeout = 15000) {
    await client.page.waitForFunction(({ id, x, y }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const card = shared?.pages?.get(ids.layoutPage)?.system?.cards?.[id];
      return !!card && Math.abs(card.x - x) < 0.51 && Math.abs(card.y - y) < 0.51;
    }, { id: noteId, x, y }, { timeout });
  }

  async socketEmits(client) {
    return client.page.evaluate(() => globalThis.labEmits.slice());
  }

  async setNoteBody(client, noteId, body) {
    return client.page.evaluate(async ({ id, body }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const page = game.journal.get(ids.shared).pages.get(id);
      try {
        await page.update({ "system.body": body });
        return { accepted: true, body: page.system.body };
      } catch (error) {
        return { accepted: false, error: error.message, body: page.system.body };
      }
    }, { id: noteId, body });
  }
}

/* ------------------------------------------------------------------------------------------------
 * Checks
 * ---------------------------------------------------------------------------------------------- */

function createCheckRunner(artifacts, lab) {
  const check = async function check(group, name, fn, options = {}) {
    const started = Date.now();
    try {
      const details = await fn();
      if (typeof options.blockedWhen === "function") {
        const blocked = options.blockedWhen(details);
        if (blocked) {
          artifacts.addBlocked({
            group, name, details,
            requirement: options.requirement ?? null,
            reason: blocked.reason ?? "blocked",
            kind: options.kind ?? "blocked",
            ms: Date.now() - started
          });
          console.log(`BLOCKED ${group} :: ${name} — ${blocked.reason ?? "blocked"}`);
          return { ok: true, blocked: true, details };
        }
      }
      const verdict = options.verdict ? options.verdict(details) : true;
      if (!verdict) {
        const error = new Error(options.verdictMessage ?? `${name} did not meet its verdict`);
        error.details = details;
        throw error;
      }
      const entry = {
        group, name, ok: true, ms: Date.now() - started, details: details ?? null,
        ...(options.kind ? { kind: options.kind } : {}),
        ...(options.requirement ? { requirement: options.requirement } : {}),
        ...(options.defect ? { defect: options.defect } : {})
      };
      artifacts.addCheck(entry);
      console.log(`PASS ${group} :: ${name}`);
      return { ok: true, details };
    } catch (error) {
      const artifactsForFailure = await artifacts.captureFailure(
        `${group}-${name}`, error, [...lab.clients.values()]);
      const entry = {
        group, name, ok: false, ms: Date.now() - started,
        error: error.message,
        stack: error.stack ?? null,
        details: error.details ?? null,
        artifacts: artifactsForFailure,
        ...(options.kind ? { kind: options.kind } : {}),
        ...(options.requirement ? { requirement: options.requirement } : {}),
        ...(options.defect ? { defect: options.defect } : {})
      };
      artifacts.addCheck(entry);
      console.log(`FAIL ${group} :: ${name} — ${error.message}`);
      return { ok: false, error, details: error.details ?? null };
    }
  };
  check.blocked = (group, name, details = null, options = {}) => {
    artifacts.addBlocked({
      group, name, details, requirement: options.requirement ?? null,
      reason: options.reason ?? details?.reason ?? "blocked",
      kind: options.kind ?? "blocked",
      artifacts: options.artifacts ?? null
    });
    console.log(`BLOCKED ${group} :: ${name} — ${options.reason ?? details?.reason ?? "blocked"}`);
    return { ok: true, blocked: true, details };
  };
  return check;
}

function closeTo(actual, expected, tolerance = 0.51) {
  return Number.isFinite(actual) && Number.isFinite(expected)
    && Math.abs(actual - expected) <= tolerance;
}

function assertReply(reply, expectedType, label) {
  assert.equal(reply?.type, expectedType,
    `${label}: expected ${expectedType}, got ${reply?.type ?? "no reply"} ` +
    `(reason=${reply?.reason ?? "none"})`);
}

/* ------------------------------------------------------------------------------------------------
 * Scenarios
 * ---------------------------------------------------------------------------------------------- */

async function scenarioUi(lab, check) {
  const group = "ui";
  const alice = await lab.join("Lab Alice", { app: true });
  const bob = await lab.join("Lab Bob", { app: true });
  await lab.waitNoGM(alice);
  await lab.waitNoGM(bob);

  const marker = lab.marker("ui-peer");
  const before = await bob.page.evaluate(() => ({
    cardCount: document.querySelectorAll(".jn-card").length,
    firstCardId: document.querySelector(".jn-card")?.dataset.id ?? null
  }));

  const created = await check(group, "alice-creates-via-real-ui", async () => {
    const result = await alice.page.evaluate(async ({ marker, x, y }) => {
      const created = await labApp._creation.createToolbarNoteAt(x, y);
      for (let attempt = 0; attempt < 60; attempt++) {
        if (labApp._sharedEditor().isEditing()) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const editing = labApp._sharedEditor().isEditing();
      const textarea = labApp.element.querySelector("textarea.jn-source-input");
      if (!textarea) return { created: !!created, editing, textarea: false, noteId: null };
      const body = `# ${marker}\n\nVisible peer check without a GM.`;
      textarea.value = body;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 2400));
      await labApp._sharedEditor().close({ reason: "lab-runner" });
      const noteId = labApp._selectedNoteId;
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const note = game.journal.get(ids.shared).pages.get(noteId);
      return {
        created: !!created,
        editing,
        textarea: true,
        noteId,
        body: note?.system?.body ?? null,
        revision: note?.system?.revision ?? null,
        status: labApp._sharedEditor()._session?.status?.() ?? null
      };
    }, { marker, x: 180 + Math.floor(Math.random() * 120), y: 180 + Math.floor(Math.random() * 120) });
    assert.ok(result.created, "toolbar creation did not run");
    assert.ok(result.textarea, "the real Markdown source textarea was not present");
    assert.ok(result.noteId, "no note id was selected after creation");
    assert.equal(result.body, `# ${marker}\n\nVisible peer check without a GM.`);
    lab.fixtures.uiNote = { ...result, marker };
    return result;
  });
  if (!created.ok) return;

  const noteId = created.details.noteId;
  const peer = await check(group, "peer-visible-card-by-exact-id", async () => {
    const elapsedMs = await lab.waitForCard(bob, noteId, { marker, timeout: 20000 });
    const dom = await lab.domCard(bob, noteId);
    const note = await lab.noteState(bob, noteId);
    const first = await bob.page.evaluate(marker => {
      const firstCard = document.querySelector(".jn-card");
      return {
        firstCardId: firstCard?.dataset.id ?? null,
        firstCardText: (firstCard?.innerText ?? firstCard?.textContent ?? "").slice(0, 200),
        legacyProbeMatched: !!firstCard?.textContent?.includes(marker)
      };
    }, marker);
    return {
      noteId,
      elapsedMs,
      dom,
      data: { notePresent: note.notePresent, body: note.body },
      first,
      cardCount: await bob.page.evaluate(() => document.querySelectorAll(".jn-card").length),
      before
    };
  }, {
    kind: "defect-1",
    defect: "peer-visible-rendering",
    verdict: details => details.dom.present && details.dom.visible
      && details.dom.text.includes(marker) && details.data.notePresent,
    verdictMessage: "the second client received the note data but did not visibly render the exact card"
  });
  if (peer.ok) {
    lab.artifacts.defects["peer-visible-rendering"] = "not-reproduced";
    const path = await lab.artifacts.screenshot(bob.page, "peer-visible-exact-card");
    if (path) lab.artifacts.addCheck({
      group, name: "peer-visible-screenshot", ok: true, ms: 0, details: { path }
    });
  } else {
    lab.artifacts.defects["peer-visible-rendering"] = "reproduced";
  }

  // Diagnostic reproduction of the old probe, which read the first card instead of the exact id.
  // This is informational: a false negative here is the review defect, not a product failure.
  await check(group, "legacy-first-card-probe-diagnostic", async () => {
    const first = await bob.page.evaluate(marker => {
      const firstCard = document.querySelector(".jn-card");
      const text = firstCard?.textContent ?? "";
      return {
        firstCardId: firstCard?.dataset.id ?? null,
        firstCardText: text.slice(0, 200),
        cardCount: document.querySelectorAll(".jn-card").length,
        legacyProbeMatched: text.includes(marker)
      };
    }, marker);
    return { noteId, ...first, falseNegativeReproduced: !first.legacyProbeMatched };
  }, { kind: "diagnostic" });
}

async function ensureCoreFixtures(lab, check) {
  if (lab.fixtures.coreA && lab.fixtures.coreB) return lab.fixtures;
  const alice = await lab.join("Lab Alice");
  const bob = await lab.join("Lab Bob");
  const a = await lab.createNote(alice, "core-a", { x: 140, y: 140 });
  const b = await lab.createNote(bob, "core-b", { x: 560, y: 140 });
  assert.ok(a.noteId && b.noteId, "direct note creation did not return ids");
  assertReply(a.reply, "noteCreated", "direct create A");
  assertReply(b.reply, "noteCreated", "direct create B");
  assert.deepEqual(a.emits, [], "direct create A emitted a module socket message");
  assert.deepEqual(b.emits, [], "direct create B emitted a module socket message");
  lab.fixtures.coreA = a;
  lab.fixtures.coreB = b;
  await check("core", "both-create-notes-directly", async () => ({
    alice: { noteId: a.noteId, replyType: a.reply?.type, emits: a.emits },
    bob: { noteId: b.noteId, replyType: b.reply?.type, emits: b.emits }
  }));
  return lab.fixtures;
}

async function scenarioCore(lab, check) {
  const group = "core";
  const alice = await lab.join("Lab Alice");
  const bob = await lab.join("Lab Bob");
  await lab.openApp(alice);
  await lab.openApp(bob);
  await lab.waitNoGM(alice);
  await lab.waitNoGM(bob);
  const fixtures = await ensureCoreFixtures(lab, check);
  const { coreA: a, coreB: b } = fixtures;

  await check(group, "both-clients-see-both-notes-and-cards", async () => {
    const out = {};
    for (const [name, client] of [["alice", alice], ["bob", bob]]) {
      const elapsedA = await lab.waitForCard(client, a.noteId, { marker: a.marker });
      const elapsedB = await lab.waitForCard(client, b.noteId, { marker: b.marker });
      out[name] = {
        a: await lab.noteState(client, a.noteId),
        b: await lab.noteState(client, b.noteId),
        domA: await lab.domCard(client, a.noteId),
        domB: await lab.domCard(client, b.noteId),
        elapsedA,
        elapsedB
      };
    }
    for (const value of Object.values(out)) {
      assert.ok(value.domA.present && value.domA.visible, "A card not visible");
      assert.ok(value.domB.present && value.domB.visible, "B card not visible");
    }
    return out;
  });

  const targetA = { x: 260 + Math.floor(Math.random() * 120), y: 340 };
  await check(group, "move-card-visible-on-peer", async () => {
    // The automatic card sizing translates the visual left/top by the stored auto-size origin,
    // so the DOM position is not numerically equal to the world x/y. Compare the peer's DOM
    // delta with the confirmed world delta instead; both are exact visible-render evidence.
    const beforeData = await lab.noteState(bob, a.noteId);
    const beforeDom = await lab.domCard(bob, a.noteId);
    const moved = await lab.moveCard(alice, a.noteId, targetA.x, targetA.y);
    assert.notEqual(moved.reply, false, "moveCard was refused");
    await lab.waitForGeometry(bob, a.noteId, targetA.x, targetA.y);
    const dom = await lab.domCard(bob, a.noteId);
    const data = await lab.noteState(bob, a.noteId);
    assert.equal(data.card.x, targetA.x);
    assert.equal(data.card.y, targetA.y);
    // Auto-size measurement rounds the translated origin by a few pixels; 4px is far below a
    // card move and still proves the visible peer card followed the confirmed world move.
    assert.ok(closeTo(dom.left - beforeDom.left, targetA.x - beforeData.card.x, 4),
      `peer DOM x delta ${dom.left - beforeDom.left} != ${targetA.x - beforeData.card.x}`);
    assert.ok(closeTo(dom.top - beforeDom.top, targetA.y - beforeData.card.y, 4),
      `peer DOM y delta ${dom.top - beforeDom.top} != ${targetA.y - beforeData.card.y}`);
    return { moved, beforeData, beforeDom, data, dom, emits: moved.emits };
  });

  const separateA = { x: 350, y: 430 };
  const separateB = { x: 640, y: 430 };
  await check(group, "concurrent-writes-to-separate-cards-survive", async () => {
    const replies = await Promise.all([
      lab.moveCard(alice, a.noteId, separateA.x, separateA.y),
      lab.moveCard(bob, b.noteId, separateB.x, separateB.y)
    ]);
    await lab.waitForGeometry(alice, a.noteId, separateA.x, separateA.y);
    await lab.waitForGeometry(bob, a.noteId, separateA.x, separateA.y);
    await lab.waitForGeometry(alice, b.noteId, separateB.x, separateB.y);
    await lab.waitForGeometry(bob, b.noteId, separateB.x, separateB.y);
    return {
      replies: replies.map(reply => ({ reply: reply.reply, emits: reply.emits })),
      aliceA: await lab.noteState(alice, a.noteId),
      bobA: await lab.noteState(bob, a.noteId),
      aliceB: await lab.noteState(alice, b.noteId),
      bobB: await lab.noteState(bob, b.noteId)
    };
  });

  await check(group, "concurrent-moves-of-one-card-converge", async () => {
    const left = { x: 250, y: 520 };
    const right = { x: 700, y: 520 };
    await Promise.all([
      lab.moveCard(alice, a.noteId, left.x, left.y),
      lab.moveCard(bob, a.noteId, right.x, right.y)
    ]);
    await sleep(900);
    const aliceData = await lab.noteState(alice, a.noteId);
    const bobData = await lab.noteState(bob, a.noteId);
    assert.equal(aliceData.card.x, bobData.card.x, "clients disagree on final x");
    assert.equal(aliceData.card.y, bobData.card.y, "clients disagree on final y");
    assert.ok(aliceData.card.x === left.x || aliceData.card.x === right.x,
      "final x is neither competing writer's value");
    const aliceDom = await lab.domCard(alice, a.noteId);
    const bobDom = await lab.domCard(bob, a.noteId);
    assert.ok(closeTo(aliceDom.left, bobDom.left),
      `Alice DOM left ${aliceDom.left} != Bob DOM left ${bobDom.left}`);
    assert.ok(closeTo(aliceDom.top, bobDom.top),
      `Alice DOM top ${aliceDom.top} != Bob DOM top ${bobDom.top}`);
    assert.ok(aliceDom.present && bobDom.present, "a converged card is missing from the DOM");
    return { aliceData, bobData, aliceDom, bobDom };
  });
}

async function scenarioLinks(lab, check) {
  const group = "links";
  const alice = await lab.join("Lab Alice");
  const bob = await lab.join("Lab Bob");
  await lab.openApp(alice);
  await lab.openApp(bob);
  await lab.waitNoGM(alice);
  const first = await lab.createNote(alice, "link-source", { x: 160, y: 600 });
  const second = await lab.createNote(bob, "link-target", { x: 520, y: 600 });
  assert.ok(first.noteId && second.noteId, "link fixtures were not created");
  await lab.waitForCard(alice, second.noteId, { marker: second.marker });
  await lab.waitForCard(bob, first.noteId, { marker: first.marker });

  const readSurface = client => client.page.evaluate(id => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const shared = game.journal.get(ids.shared);
    const layout = shared.pages.get(ids.layoutPage);
    const page = shared.pages.get(id);
    return {
      links: page?.system?.links ?? null,
      cards: layout?.system?.cards ?? null,
      pins: layout?.system?.pins ?? null,
      labels: layout?.system?.labels ?? null
    };
  }, first.noteId);

  await check(group, "link-command-applies-keyed-data", async () => {
    const reply = await alice.page.evaluate(async ({ sourceId, targetId, requestId }) => {
      return globalThis.jn.requestEditReply({
        type: "createLink", sourceId, targetId, requestId
      }, { timeoutMs: 20000 });
    }, {
      sourceId: first.noteId,
      targetId: second.noteId,
      requestId: `link-${lab.config.runId}-${randomId(4)}`
    });
    assert.ok(reply !== false && reply?.type !== "timeout" && !/Rejected$/.test(reply?.type ?? ""),
      `link attempt returned ${reply?.type ?? String(reply)}`);
    await lab.waitForCard(alice, first.noteId, { marker: first.marker });
    await sleep(500);
    const links = await alice.page.evaluate(async id => {
      const { readLinks } = await import(
        "/modules/fvtt-journalinator/scripts/board/link-store.mjs");
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      return readLinks(game.journal.get(ids.shared)?.pages?.get(id));
    }, first.noteId);
    const link = links.find(entry => entry.targetId === second.noteId) ?? null;
    assert.ok(link?.id, "direct createLink produced no keyed link");
    const peer = await bob.page.evaluate(id => {
      const canvas = globalThis.labApp?._sharedCanvas?.();
      const stored = canvas?.linksById?.get(id);
      return {
        rendered: !!document.querySelector(`.jn-links g[data-id="${CSS.escape(id)}"]`),
        targetId: stored?.targetId ?? null
      };
    }, link.id);
    assert.equal(peer.rendered, true, "the peer did not render the created link");
    assert.equal(peer.targetId, second.noteId);
    const capabilities = await alice.page.evaluate(async () => {
      const { directCapabilities } = await import(
        "/modules/fvtt-journalinator/scripts/socket/direct.mjs");
      return directCapabilities();
    });
    assert.ok(capabilities.supported.includes("createLink"));
    // Clean up this link so later scenarios start from a small board graph.
    await alice.page.evaluate(async ({ noteId, linkId }) =>
      globalThis.jn.requestEditReply({
        type: "deleteLink", noteId, linkId
      }, { timeoutMs: 20000 }), { noteId: first.noteId, linkId: link.id });
    return { reply, link, peer, capabilities };
  });

  await check(group, "direct-mode-graph-controls-enabled", async () => {
    const controls = await alice.page.evaluate(() => {
      const root = globalThis.labApp.element;
      const pen = root.querySelector(".journalinator-pen-menu");
      const penSummary = pen?.querySelector("summary");
      return {
        offlineBanner: !!root.querySelector(".journalinator-offline-banner"),
        noteButtonDisabled: !!root.querySelector(".journalinator-new")?.disabled,
        pinButtonDisabled: !!root.querySelector(".journalinator-add-pin")?.disabled,
        penInert: pen?.hasAttribute("inert") || penSummary?.hasAttribute("inert") || false,
        subBoardDisabled: !!root.querySelector(".journalinator-sub-board")?.disabled,
        trashDisabled: !!root.querySelector(".journalinator-trash")?.disabled,
        canvasReadOnly: globalThis.labApp._sharedCanvas().readOnly
      };
    });
    assert.equal(controls.offlineBanner, false, "unexpected offline banner in direct mode");
    assert.equal(controls.noteButtonDisabled, false, "note creation should stay enabled");
    assert.equal(controls.pinButtonDisabled, false, "pin tool should be enabled in direct mode");
    assert.equal(controls.penInert, false, "link pen should be enabled in direct mode");
    assert.equal(controls.subBoardDisabled, false, "sub-board tool should be enabled");
    assert.equal(controls.trashDisabled, false,
      "trash should be available because restore uses narrow direct writes");
    assert.equal(controls.canvasReadOnly, false, "shared canvas should be writable");
    return controls;
  });
}

async function scenarioDefects(lab, check) {
  const group = "defects";
  const alice = await lab.join("Lab Alice");
  const bob = await lab.join("Lab Bob");
  await lab.openApp(alice);
  await lab.openApp(bob);
  await lab.waitNoGM(alice);
  await lab.waitNoGM(bob);
  const a = await lab.createNote(alice, "rollback-a", { x: 180, y: 700 });
  const b = await lab.createNote(bob, "rollback-b", { x: 480, y: 700 });
  assert.ok(a.noteId && b.noteId, "defect fixtures were not created");
  await lab.waitForGeometry(alice, a.noteId, a.x, a.y);
  await lab.waitForGeometry(alice, b.noteId, b.x, b.y);

  const grant = await alice.page.evaluate(async ({ noteId, clientSessionId }) => {
    return globalThis.jn.requestEditReply({
      type: "beginNoteEdit", noteId, clientSessionId
    }, { timeoutMs: 15000 });
  }, { noteId: a.noteId, clientSessionId: `lab-${lab.config.runId}-alice-defect` });
  assertReply(grant, "noteEditGranted", "beginNoteEdit");
  const movedB = { x: 850 + Math.floor(Math.random() * 50), y: 850 };
  const saveBody = `# ${a.marker}\n\nThis body must not survive the simulated page failure.`;

  const setup = await alice.page.evaluate(async ({ noteId, grant, saveBody }) => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const page = game.journal.get(ids.shared).pages.get(noteId);
    globalThis.__labOriginalUpdate = page.update.bind(page);
    globalThis.__labReachedPageUpdate = false;
    globalThis.__labReleasePageUpdate = null;
    page.update = async (changes, options) => {
      if (changes && Object.hasOwn(changes, "system.body")) {
        globalThis.__labReachedPageUpdate = true;
        await new Promise(resolve => { globalThis.__labReleasePageUpdate = resolve; });
        throw new Error("lab fault injection: page write failed after layout update");
      }
      return globalThis.__labOriginalUpdate(changes, options);
    };
    globalThis.__labSaveReply = globalThis.jn.requestEditReply({
      type: "saveNoteBody",
      noteId,
      lease: grant.lease,
      sequence: 1,
      baseRevision: grant.revision,
      body: saveBody,
      geometry: { x: 360, y: 760 },
      eventIds: []
    }, { timeoutMs: 30000 })
      .then(reply => ({ type: reply?.type ?? null, reason: reply?.reason ?? null }))
      .catch(error => ({ error: error.message }));
    return { installed: true };
  }, { noteId: a.noteId, grant, saveBody });
  assert.equal(setup.installed, true);

  const broadRollback = await check(group, "failed-save-does-not-undo-another-players-card", async () => {
    await alice.page.waitForFunction(() => globalThis.__labReachedPageUpdate === true,
      null, { timeout: 10000 });
    const competitor = await lab.moveCard(bob, b.noteId, movedB.x, movedB.y);
    assert.notEqual(competitor.reply, false, "competing move was refused");
    await lab.waitForGeometry(alice, b.noteId, movedB.x, movedB.y);
    const beforeRelease = {
      a: await lab.noteState(alice, a.noteId),
      b: await lab.noteState(alice, b.noteId)
    };
    await alice.page.evaluate(() => globalThis.__labReleasePageUpdate());
    const saveReply = await alice.page.evaluate(() => globalThis.__labSaveReply);
    await sleep(1400);
    const aliceB = await lab.noteState(alice, b.noteId);
    const bobB = await lab.noteState(bob, b.noteId);
    const aliceA = await lab.noteState(alice, a.noteId);
    const unusedB = await lab.domCard(bob, b.noteId);
    const details = {
      noteId: a.noteId,
      unrelatedNoteId: b.noteId,
      movedB,
      competitor,
      beforeRelease,
      saveReply,
      aliceA,
      aliceB,
      bobB,
      bobDom: unusedB,
      bodyAfterFailure: aliceA.body,
      unrelatedCardPreserved: closeTo(aliceB.card?.x, movedB.x)
        && closeTo(aliceB.card?.y, movedB.y)
        && closeTo(bobB.card?.x, movedB.x)
        && closeTo(bobB.card?.y, movedB.y),
      noteACardRolledBack: closeTo(aliceA.card?.x, a.x) && closeTo(aliceA.card?.y, a.y)
    };
    return details;
  }, {
    kind: "defect-2",
    defect: "broad-rollback",
    verdict: details => details.unrelatedCardPreserved,
    verdictMessage: "card B moved after the snapshot was restored by card A's failed save"
  });
  if (broadRollback.ok) {
    lab.artifacts.defects["broad-rollback"] = "not-reproduced";
  } else if (broadRollback.details
      && Object.hasOwn(broadRollback.details, "unrelatedCardPreserved")) {
    lab.artifacts.defects["broad-rollback"] = "reproduced";
  } else {
    lab.artifacts.defects["broad-rollback"] = "inconclusive";
  }

  // Leave the client's document instance unpatched even if the assertion above failed.
  await alice.page.evaluate(noteId => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const page = game.journal.get(ids.shared).pages.get(noteId);
    if (globalThis.__labOriginalUpdate) page.update = globalThis.__labOriginalUpdate;
    delete globalThis.__labOriginalUpdate;
    delete globalThis.__labReachedPageUpdate;
    delete globalThis.__labReleasePageUpdate;
    delete globalThis.__labSaveReply;
  }, a.noteId).catch(() => {});
}

async function scenarioReload(lab, check) {
  const group = "reload";
  const alice = await lab.join("Lab Alice");
  let bob = await lab.join("Lab Bob");
  await lab.openApp(alice);
  await lab.openApp(bob);
  await lab.waitNoGM(alice);
  const fixtures = await ensureCoreFixtures(lab, check);
  const note = fixtures.coreA;
  const before = await lab.noteState(alice, note.noteId);
  const domBefore = await lab.domCard(alice, note.noteId);

  await lab.close("Lab Bob");
  bob = await lab.join("Lab Bob", { app: true });
  await lab.waitNoGM(bob);
  const result = await check(group, "fresh-player-reload-sees-exact-note", async () => {
    const elapsed = await lab.waitForCard(bob, note.noteId, { marker: note.marker, timeout: 25000 });
    const after = await lab.noteState(bob, note.noteId);
    const dom = await lab.domCard(bob, note.noteId);
    const shell = await bob.page.evaluate(() => {
      const root = globalThis.labApp.element;
      return {
        offlineBanner: !!root.querySelector(".journalinator-offline-banner"),
        noteButtonDisabled: !!root.querySelector(".journalinator-new")?.disabled,
        pinButtonDisabled: !!root.querySelector(".journalinator-add-pin")?.disabled,
        canvasReadOnly: globalThis.labApp._sharedCanvas().readOnly,
        mode: game.settings.get("fvtt-journalinator", "sharedWriteMode"),
        activeGM: game.users.activeGM?.id ?? null
      };
    });
    assert.equal(after.body, note.body, "body did not survive reload");
    assert.equal(after.card.x, before.card.x, "card x did not survive reload");
    assert.equal(after.card.y, before.card.y, "card y did not survive reload");
    assert.ok(dom.present && dom.visible, "exact card is not visible after reload");
    assert.ok(dom.text.includes(note.marker), "card text missing after reload");
    assert.equal(shell.offlineBanner, false);
    assert.equal(shell.noteButtonDisabled, false);
    assert.equal(shell.pinButtonDisabled, false, "pin tool should stay enabled in direct mode");
    assert.equal(shell.canvasReadOnly, false);
    assert.equal(shell.activeGM, null);
    return { elapsed, before, domBefore, after, dom, shell };
  });
  if (result.ok) {
    const path = await lab.artifacts.screenshot(bob.page, "reload-exact-card");
    if (path) lab.artifacts.addCheck({ group, name: "reload-screenshot", ok: true, ms: 0, details: { path } });
  }
}

async function scenarioRollback(lab, check) {
  const group = "rollback";
  const alice = await lab.join("Lab Alice");
  const bob = await lab.join("Lab Bob");
  await lab.waitNoGM(alice);
  const fixture = await lab.createNote(alice, "rollback-permissions", { x: 300, y: 860 });
  assert.ok(fixture.noteId, "rollback fixture was not created");
  await lab.waitForNote(alice, fixture.noteId, { marker: fixture.marker });
  const beforeRollback = await lab.noteState(alice, fixture.noteId);

  const gm = await lab.join("Gamemaster");
  await gm.page.waitForFunction(() => !!game.users.activeGM, null, { timeout: 15000 });
  const switched = await lab.setMode(gm, "gm-relay");
  await gm.page.waitForFunction(() => !game.settings.get(
    "fvtt-journalinator", "directModeOwnershipBackup"), null, { timeout: 15000 })
    .catch(() => {});
  const afterSnapshot = await lab.permissionSnapshot(gm);

  await check(group, "rollback-restores-exact-prior-access", async () => {
    const baseline = lab.permissionBaseline;
    assert.ok(baseline, "no pre-direct permission baseline was captured");
    const differences = [];
    for (const [key, expected] of Object.entries(baseline.docs)) {
      const actual = afterSnapshot.docs[key];
      if (!actual) differences.push({ key, issue: "missing" });
      else if (canonicalJson(actual) !== canonicalJson(expected)) {
        differences.push({ key, expected, actual });
      }
    }
    const noteAfter = await gm.page.evaluate(id => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const page = game.journal.get(ids.shared).pages.get(id);
      const aliceUser = [...game.users].find(user => user.name === "Lab Alice");
      return {
        body: page?.system?.body ?? null,
        ownership: page?.ownership ?? null,
        aliceLevel: page ? (page.ownership?.[aliceUser.id] ?? page.ownership?.default ?? 0) : null
      };
    }, fixture.noteId);
    assert.equal(switched.mode, "gm-relay", "mode did not switch to gm-relay");
    assert.deepEqual(differences, [], "rollback did not restore a pre-existing ownership map");
    assert.equal(noteAfter.body, fixture.body, "rollback changed the direct-created note body");
    assert.ok(noteAfter.aliceLevel < 3, "player kept OWNER on a direct-created page after rollback");
    lab.fixtures.rollbackNote = { ...fixture, beforeRollback, noteAfter, switched };
    return { switched, differences, noteAfter, beforeRollback, baselineDocs: Object.keys(baseline.docs).length };
  });

  await lab.close("Gamemaster");
  const gmGone = await lab.waitNoGM(alice, 60000);
  if (!gmGone) {
    const stale = await lab.state(alice).catch(() => ({}));
    check.blocked(group, "gm-disconnect-after-close", {
      activeGM: stale.activeGM ?? null,
      userIds: stale.userIds ?? null,
      gmClients: [...lab.clients.keys()].filter(key => key === "Gamemaster")
    }, {
      reason: "Foundry still reported an active GM after closing the only GM client",
      kind: "lab-blocker"
    });
  }
  const aliceId = (await lab.state(alice)).userIds["Lab Alice"];
  const downgraded = await alice.page.waitForFunction(({ id, userId }) => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const page = game.journal.get(ids.shared).pages.get(id);
    return page && (page.ownership?.[userId] ?? page.ownership?.default ?? 0) < 3;
  }, { id: fixture.noteId, userId: aliceId }, { timeout: 20000 }).then(() => true).catch(() => false);

  await check(group, "player-access-downgraded-on-both-clients", async () => {
    const aliceState = await lab.noteState(alice, fixture.noteId);
    const bobState = await lab.noteState(bob, fixture.noteId);
    return { downgraded, aliceState, bobState };
  }, {
    verdict: details => details.downgraded
      && details.aliceState.playerLevel < 3 && details.bobState.playerLevel < 3,
    verdictMessage: "player ownership was not downgraded on one or both clients after rollback"
  });

  let currentBody = fixture.body;
  await check(group, "real-player-write-rejected-after-rollback", async () => {
    const write = await lab.setNoteBody(alice, fixture.noteId, `${currentBody}\n\nMUST BE DENIED`);
    const after = await lab.noteState(alice, fixture.noteId);
    if (write.accepted) currentBody = after.body;
    assert.equal(write.accepted, false, "player write unexpectedly succeeded after rollback");
    assert.equal(after.body, currentBody, "body changed despite the rejected write");
    return { write, after };
  });

  const gm2 = await lab.join("Gamemaster");
  const reenabled = await lab.setMode(gm2, "direct");
  await lab.close("Gamemaster");
  const gm2Gone = await lab.waitNoGM(alice, 60000);
  if (!gm2Gone) {
    const stale = await lab.state(alice).catch(() => ({}));
    check.blocked(group, "gm-disconnect-after-reenable-close", {
      activeGM: stale.activeGM ?? null,
      userIds: stale.userIds ?? null,
      gmClients: [...lab.clients.keys()].filter(key => key === "Gamemaster")
    }, {
      reason: "Foundry still reported an active GM after closing the re-enable GM client",
      kind: "lab-blocker"
    });
  }
  const restored = await alice.page.waitForFunction(({ id, userId }) => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const page = game.journal.get(ids.shared).pages.get(id);
    return page && (page.ownership?.[userId] ?? page.ownership?.default ?? 0) >= 3;
  }, { id: fixture.noteId, userId: aliceId }, { timeout: 20000 }).then(() => true).catch(() => false);

  await check(group, "re-enable-direct-restores-player-write", async () => {
    const body = `${currentBody}\n\nRe-enabled direct write ${lab.config.runId}.`;
    const write = await lab.setNoteBody(alice, fixture.noteId, body);
    await sleep(300);
    const after = await lab.noteState(alice, fixture.noteId);
    assert.equal(write.accepted, true, `player write rejected after re-enable: ${write.error}`);
    assert.equal(after.body, body);
    assert.ok(after.playerLevel >= 3, "player owner level was not restored");
    return { reenabled, restored, write, after };
  });
}

async function scenarioRestart(lab, check, server) {
  const group = "restart";
  const alice = await lab.join("Lab Alice");
  await lab.waitNoGM(alice);
  const fixture = await lab.createNote(alice, "restart-note", { x: 700, y: 300 });
  assert.ok(fixture.noteId, "restart fixture was not created");
  await lab.waitForNote(alice, fixture.noteId, { marker: fixture.marker });
  const before = await lab.noteState(alice, fixture.noteId);

  if (!server.owned) {
    lab.artifacts.skipped.push({
      scenario: "restart",
      reason: "Foundry was already running; the runner refuses to stop a server it did not start"
    });
    lab.artifacts.write();
    return;
  }

  await lab.closeAll();
  await server.restart();
  const fresh = await lab.join("Lab Alice", { app: true });
  await lab.waitNoGM(fresh, 45000);

  await check(group, "fresh-login-after-server-restart-keeps-direct-data", async () => {
    const elapsed = await lab.waitForCard(fresh, fixture.noteId, { marker: fixture.marker, timeout: 30000 });
    const after = await lab.noteState(fresh, fixture.noteId);
    const dom = await lab.domCard(fresh, fixture.noteId);
    const shell = await fresh.page.evaluate(() => {
      const root = globalThis.labApp.element;
      return {
        mode: game.settings.get("fvtt-journalinator", "sharedWriteMode"),
        activeGM: game.users.activeGM?.id ?? null,
        world: game.world.id,
        offlineBanner: !!root.querySelector(".journalinator-offline-banner"),
        noteButtonDisabled: !!root.querySelector(".journalinator-new")?.disabled,
        pinButtonDisabled: !!root.querySelector(".journalinator-add-pin")?.disabled
      };
    });
    assert.equal(shell.world, lab.config.world);
    assert.equal(shell.mode, "direct");
    assert.equal(shell.activeGM, null);
    assert.equal(after.body, fixture.body, "body did not survive a server restart");
    assert.equal(after.card.x, before.card.x, "card x did not survive a server restart");
    assert.equal(after.card.y, before.card.y, "card y did not survive a server restart");
    assert.ok(dom.present && dom.visible && dom.text.includes(fixture.marker));
    assert.equal(shell.offlineBanner, false);
    assert.equal(shell.noteButtonDisabled, false);
    assert.equal(shell.pinButtonDisabled, false, "pin tool should stay enabled after restart");
    return { elapsed, before, after, dom, shell };
  });

  await check(group, "ordinary-write-after-restart-does-not-resume-gm-routing", async () => {
    const beforeData = await lab.noteState(fresh, fixture.noteId);
    const beforeDom = await lab.domCard(fresh, fixture.noteId);
    const x = 760 + Math.floor(Math.random() * 80);
    const y = 360 + Math.floor(Math.random() * 80);
    const moved = await lab.moveCard(fresh, fixture.noteId, x, y);
    await lab.waitForGeometry(fresh, fixture.noteId, x, y);
    const after = await lab.noteState(fresh, fixture.noteId);
    const dom = await lab.domCard(fresh, fixture.noteId);
    assert.notEqual(moved.reply, false, "direct move was refused after restart");
    assert.deepEqual(moved.emits, [], "a module socket message was emitted in direct mode");
    assert.equal(after.card.x, x);
    assert.equal(after.card.y, y);
    assert.ok(closeTo(dom.left - beforeDom.left, x - beforeData.card.x, 4),
      "DOM x did not follow the confirmed direct move after restart");
    assert.ok(closeTo(dom.top - beforeDom.top, y - beforeData.card.y, 4),
      "DOM y did not follow the confirmed direct move after restart");
    lab.fixtures.restartNote = { ...fixture, after };
    return { moved, beforeData, beforeDom, after, dom };
  });
}

/* ------------------------------------------------------------------------------------------------
 * Main
 * ---------------------------------------------------------------------------------------------- */

async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage());
    return 0;
  }
  const config = buildConfig(args);
  const artifacts = new Artifacts(config);
  const server = new FoundryServer(config, artifacts);
  const startedAt = nowIso();
  let browser = null;
  let lab = null;
  let exitCode = 0;

  let moduleRefCommit = null;
  if (config.moduleRef) {
    moduleRefCommit = gitResolve(config.moduleSourceRoot, config.moduleRef);
    config.moduleSource = snapshotGitRef(
      config.moduleSourceRoot,
      config.moduleRef,
      path.join(config.outDir, "module-source-snapshot")
    );
  }

  const metadata = {
    runId: config.runId,
    startedAt,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    baseUrl: config.baseUrl,
    dataPath: config.dataPath,
    world: config.world,
    moduleSource: config.moduleSource,
    moduleSourceRoot: config.moduleSourceRoot,
    moduleRef: config.moduleRef,
    moduleRefCommit,
    moduleSourceGit: gitInfo(config.moduleSource),
    checkoutGit: gitInfo(REPO_ROOT),
    moduleDir: config.moduleDir,
    scenarios: config.scenarios,
    foundryMain: config.foundryMain,
    playwright: config.playwright
  };
  artifacts.meta(metadata);
  console.log(`Run ${config.runId}; evidence ${config.outDir}`);

  try {
    // 1. Disk/module identity before touching the world.
    const moduleVerification = verifyModuleCopy(config, artifacts);
    if (!moduleVerification.diff.equal) {
      throw new Error(
        "Served module copy does not match the integrated checkout. " +
        `missing=${moduleVerification.diff.missing.length} ` +
        `extra=${moduleVerification.diff.extra.length} ` +
        `changed=${moduleVerification.diff.changed.length}. ` +
        "Re-run with --sync-module after reviewing the target.");
    }
    console.log(`Module copy verified: ${moduleVerification.source.hash}`);

    // 2. Server availability. Never attach the runner to another data directory.
    const serverState = await server.ensure();
    metadata.server = serverState;
    artifacts.meta(metadata);

    const served = await verifyServedModule(config, artifacts);
    const servedMismatch = served.filter(file => !file.matchesDisk);
    if (servedMismatch.length) {
      throw new Error(`Served module files do not match the verified lab copy: ` +
        servedMismatch.map(file => file.url).join(", "));
    }

    // 3. Browser and the first state read, before any journal mutation.
    const playwright = loadPlaywright(config);
    browser = await playwright.chromium.launch({
      headless: !config.headful,
      args: ["--no-sandbox", "--disable-gpu"]
    });
    lab = new Lab(config, artifacts, browser);
    const gm = await lab.join("Gamemaster");
    const initialState = await lab.state(gm);
    if (initialState.world !== config.world) {
      throw new Error(`Wrong world loaded: expected ${config.world}, got ${initialState.world}`);
    }
    if (initialState.foundry !== "14.367") {
      throw new Error(`Unexpected Foundry version: ${initialState.foundry}`);
    }
    lab.initialMode = initialState.mode;
    const preflight = {
      initialState,
      loadedModule: {
        version: initialState.moduleVersion,
        entryUrl: `${config.baseUrl}${ENTRY_URL}`,
        servedFiles: served
      },
      moduleVerification,
      server: serverState
    };
    writeJson(path.join(artifacts.dir, "preflight.json"), preflight);
    artifacts.preflight = preflight;
    console.log(`World ${initialState.world}; mode ${initialState.mode}; ` +
      `module ${initialState.moduleVersion}; notes ${initialState.noteCount}`);

    // Start every run from a known relay baseline so rollback can be compared exactly.
    if (initialState.mode !== "gm-relay") {
      await lab.setMode(gm, "gm-relay");
      await gm.page.waitForFunction(() => !game.settings.get(
        "fvtt-journalinator", "directModeOwnershipBackup"), null, { timeout: 15000 })
        .catch(() => {});
    }
    lab.permissionBaseline = await lab.permissionSnapshot(gm);
    writeJson(path.join(artifacts.dir, "permission-baseline.json"), lab.permissionBaseline);

    const directSetup = await lab.setMode(gm, "direct");
    const grants = await gm.page.evaluate(() => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const layout = shared.pages.get(ids.layoutPage);
      const alice = [...game.users].find(user => user.name === "Lab Alice");
      const bob = [...game.users].find(user => user.name === "Lab Bob");
      const level = (doc, user) => doc?.ownership?.[user.id] ?? doc?.ownership?.default ?? 0;
      return {
        parentAlice: level(shared, alice),
        parentBob: level(shared, bob),
        layoutAlice: level(layout, alice),
        layoutBob: level(layout, bob),
        activityAlice: level(shared.pages.get(ids.activityPage), alice),
        historyAlice: level(game.journal.get(ids.history).pages.get(ids.historyPage), alice)
      };
    });
    writeJson(path.join(artifacts.dir, "setup.json"), { directSetup, grants });
    assert.equal(grants.parentAlice, 3, "Alice did not get parent ownership in direct mode");
    assert.equal(grants.parentBob, 3, "Bob did not get parent ownership in direct mode");
    assert.ok(grants.activityAlice < 3, "hidden activity page leaked player ownership");
    assert.ok(grants.historyAlice < 3, "hidden history page leaked player ownership");
    await lab.close("Gamemaster");
    await lab.waitNoGM(await lab.join("Lab Alice"), 30000).catch(() => {});

    const check = createCheckRunner(artifacts, lab);
    const selected = config.scenarios;
    const runScenario = async name => {
      console.log(`-- scenario ${name}`);
      if (name === "ui") await scenarioUi(lab, check);
      else if (name === "core") await scenarioCore(lab, check);
      else if (name === "links") await scenarioLinks(lab, check);
      else if (name === "defects") await scenarioDefects(lab, check);
      else if (name === "rollback") await scenarioRollback(lab, check);
      else if (name === "reload") await scenarioReload(lab, check);
      else if (name === "restart") await scenarioRestart(lab, check, server);
      else if (ROUND2_SCENARIOS.includes(name)) {
        await runRound2Scenario(name, { lab, check, server, artifacts });
      }
      else if (name === "round3") await runRound3Scenario({ lab, check, server, artifacts });
      else if (name === "round3pins") await runRound3Scenario({ lab, server, artifacts,
        check: (group, title, action, options) => title ===
          "two-player-pin-merge-convert-and-main-redistribution"
          ? check(group, title, action, options) : Promise.resolve() });
    };
    for (const name of selected) {
      await runScenario(name);
      // A scenario failure is recorded as a check. Continue with independent scenarios.
      artifacts.write();
    }

    // Restore the mode the lab was in before this run. This is a lab cleanup step, not a
    // product operation: direct mode leaves the recorded backup in place for a later rollback.
    if (!config.skipModeRestore && !lab.clients.has("Gamemaster")) {
      const gmFinal = await lab.join("Gamemaster");
      await lab.setMode(gmFinal, lab.initialMode);
      const finalState = await lab.state(gmFinal);
      writeJson(path.join(artifacts.dir, "final-state.json"), finalState);
      await lab.close("Gamemaster");
    }

    const failures = artifacts.checks.filter(entry => !entry.ok);
    exitCode = failures.length ? 1 : 0;
    artifacts.status = failures.length
      ? "failed"
      : (artifacts.blockedChecks.length ? "passed-with-blockers" : "passed");
  } catch (error) {
    artifacts.status = "blocked";
    artifacts.blocker = {
      message: error.message,
      stack: error.stack ?? null,
      serverLog: tail(path.join(artifacts.dir, "server.log")),
      serverExistedBefore: server.existedBefore,
      serverOwned: server.owned
    };
    writeJson(path.join(artifacts.dir, "blocker.json"), artifacts.blocker);
    console.error(`BLOCKED: ${error.stack ?? error.message}`);
    exitCode = 2;
  } finally {
    try {
      if (lab) {
        await lab.closeAll();
      }
      if (browser) await browser.close();
    } catch (error) {
      artifacts.append("runner", `${nowIso()} browser cleanup failed: ${error.message}`);
    }
    try {
      const stopped = await server.stop();
      artifacts.serverStop = stopped;
    } catch (error) {
      artifacts.append("runner", `${nowIso()} server cleanup failed: ${error.message}`);
      artifacts.serverStop = { error: error.message };
    }
    artifacts.finishedAt = nowIso();
    artifacts.write({ finishedAt: artifacts.finishedAt, exitCode });
    console.log(`Evidence: ${artifacts.dir}/run.json`);
    if (artifacts.status === "blocked") {
      console.error(`Blocked: ${artifacts.blocker?.message ?? "unknown"}`);
    } else {
      const failed = artifacts.checks.filter(entry => !entry.ok);
      console.log(`${failed.length ? "FAILED" : (artifacts.blockedChecks.length
        ? "PASSED WITH BLOCKERS" : "PASSED")}: ` +
        `${artifacts.checks.length - failed.length - artifacts.blockedChecks.length}/` +
        `${artifacts.checks.length - artifacts.blockedChecks.length} checks` +
        (artifacts.blockedChecks.length ? `, ${artifacts.blockedChecks.length} blocked` : ""));
      for (const defect of Object.entries(artifacts.defects)) {
        console.log(`defect ${defect[0]}: ${defect[1]}`);
      }
    }
  }
  return exitCode;
}

run().then(code => {
  process.exitCode = code;
}).catch(error => {
  console.error(error);
  process.exitCode = 2;
});
