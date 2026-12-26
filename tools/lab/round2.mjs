/*
 * Round 2 live matrix: repeatable real-Foundry scenarios for the GM-independent journal.
 *
 * This module is test tooling only and is never imported by the shipping module. It receives the
 * already-verified lab harness (one Foundry instance, one disposable data directory) and adds
 * scenarios for:
 *
 *   private       private workspace create / GM assign / accept / detach / decline / orphan
 *   users         role 0 -> player promotion and demotion without a GM reload
 *   multitab      same-account tabs (same profile and separate contexts), stale saves, reload
 *   recovery      real claim dialog: copy / save-as-note / restore, durable resolution probe
 *   boardui       labels, trash/restore and per-note appearance through the real UI
 *   gmflap        GM connects/disconnects during live editing; no relay routing resumes
 *   setupfailure  interrupted direct setup and a failed rollback, then clean retries
 *
 * Every wait is bounded. A capability the integrated build does not expose yet is recorded as a
 * blocked check with evidence, never as a silent pass.
 */

import assert from "node:assert/strict";
import path from "node:path";

import { randomId, sleep, writeJson } from "./support.mjs";

export const ROUND2_REQUIREMENTS = Object.freeze({
  "L1-private": "1. Private workspace create/assign/accept/detach/decline/orphan",
  "L1-users": "2. Player added or demoted after direct setup (no GM reload)",
  "L1-multitab": "3. Same-account tabs/contexts, concurrent edits, stale replies, reload",
  "L1-recovery": "4. Real claim dialog, stale save, copy/save-as-note/restore, durable resolution",
  "L1-boardui": "5. Labels, trash, restore and appearance through the UI with peer rendering",
  "L1-gmflap": "6. GM connect/disconnect during active operations; no relay routing resumes",
  "L1-setupfailure": "7. Interrupted setup and rollback after a real failed write",
  "L1-graph": "9. Direct links/routes/pins and link/pin appearance through the UI",
  "L1-undo": "10. Direct undo/redo, peer-conflict refusal, unrelated peer change preserved",
  "L1-perf": "11. Real-browser timing and stored note bytes",
  "L1-summary": "8. Baseline comparison and machine-readable matrix"
});

export const ROUND2_SCENARIOS = Object.freeze([
  "setupfailure", "private", "users", "multitab", "recovery", "boardui", "graphui",
  "undos", "gmflap", "perf"
]);

const SKIN = Object.freeze({
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
});

/* ------------------------------------------------------------------------------------------------
 * Small page helpers
 * ---------------------------------------------------------------------------------------------- */

async function waitFor(client, fn, arg, { timeout = 20000, label = "condition" } = {}) {
  const started = Date.now();
  try {
    if (fn.constructor.name === "AsyncFunction") {
      let lastError = null;
      while (Date.now() - started < timeout) {
        try {
          if (await client.page.evaluate(fn, arg)) return Date.now() - started;
          lastError = null;
        } catch (error) {
          lastError = error;
        }
        await sleep(200);
      }
      throw lastError ?? new Error("condition remained false");
    }
    await client.page.waitForFunction(fn, arg, { timeout });
    return Date.now() - started;
  } catch (error) {
    const detail = error?.message?.split("\n")[0] ?? String(error);
    throw new Error(`${label} timed out after ${timeout}ms (${detail})`);
  }
}

async function waitSelector(client, selector, { timeout = 15000, label = selector } = {}) {
  const started = Date.now();
  try {
    await client.page.waitForSelector(selector, { timeout, state: "attached" });
    return Date.now() - started;
  } catch {
    throw new Error(`${label} did not appear within ${timeout}ms`);
  }
}

async function appReady(client) {
  await waitFor(client, () => !!globalThis.labApp?.rendered, null,
    { label: "journal app rendered" });
}

async function ensureNoGM(lab, client, timeout = 30000) {
  return lab.waitNoGM(client, timeout);
}

async function closeGM(lab, name = "Gamemaster") {
  if (!lab.clients.has(name)) return;
  await lab.close(name);
}

async function anyClient(lab) {
  const client = [...lab.clients.values()].find(entry => !entry.page.isClosed());
  if (!client) throw new Error("no live browser client is available");
  return client;
}

async function ensureDirect(lab) {
  const probe = await anyClient(lab);
  const mode = await probe.page.evaluate(() =>
    game.settings.get("fvtt-journalinator", "sharedWriteMode"));
  if (mode === "direct") return { mode, changed: false };
  const gm = await lab.join("Gamemaster");
  await gm.page.waitForFunction(() => !!game.users.activeGM, null, { timeout: 20000 });
  const result = await lab.setMode(gm, "direct");
  await closeGM(lab);
  await ensureNoGM(lab, probe);
  return { mode: result.mode, changed: true, result };
}

async function notePageIds(client) {
  return client.page.evaluate(() => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const shared = game.journal.get(ids.shared);
    return [...(shared?.pages ?? [])]
      .filter(page => page.type === "fvtt-journalinator.note")
      .map(page => page.id);
  });
}

function ownershipLevel(map, userId) {
  if (!map || !userId) return 0;
  return Object.hasOwn(map, userId) ? Number(map[userId]) || 0 : Number(map.default) || 0;
}

/** Parent, layout, history/activity and every note page ownership for one user. */
async function grantSnapshot(client, userId) {
  return client.page.evaluate(id => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const shared = game.journal.get(ids.shared);
    const history = game.journal.get(ids.history);
    const level = (doc) => {
      if (!doc) return null;
      return Object.hasOwn(doc.ownership ?? {}, id)
        ? Number(doc.ownership[id]) || 0
        : Number(doc.ownership?.default) || 0;
    };
    const has = (doc) => !!doc && Object.hasOwn(doc.ownership ?? {}, id);
    const pages = {};
    for (const page of shared?.pages ?? []) {
      pages[page.id] = { type: page.type, level: level(page), explicit: has(page) };
    }
    return {
      shared: level(shared),
      sharedExplicit: has(shared),
      layout: level(shared?.pages?.get(ids.layoutPage)),
      layoutExplicit: has(shared?.pages?.get(ids.layoutPage)),
      activity: level(shared?.pages?.get(ids.activityPage)),
      history: level(history?.pages?.get(ids.historyPage)),
      notePages: Object.fromEntries(Object.entries(pages)
        .filter(([, value]) => value.type === "fvtt-journalinator.note")),
      pages
    };
  }, userId);
}

async function waitGrantEverywhere(client, userId, expected, { timeout = 20000 } = {}) {
  await waitFor(client, ({ id, expected }) => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const shared = game.journal.get(ids.shared);
    const layout = shared?.pages?.get(ids.layoutPage);
    const level = doc => (doc && Object.hasOwn(doc.ownership ?? {}, id)
      ? Number(doc.ownership[id]) || 0
      : Number(doc?.ownership?.default) || 0);
    if (expected === "absent") {
      if (!shared || Object.hasOwn(shared.ownership ?? {}, id)) return false;
      if (!layout || Object.hasOwn(layout.ownership ?? {}, id)) return false;
      for (const page of shared?.pages ?? []) {
        if (page.type === "fvtt-journalinator.note"
            && Object.hasOwn(page.ownership ?? {}, id)) return false;
      }
      return true;
    }
    return level(shared) >= expected && level(layout) >= expected;
  }, { id: userId, expected }, { timeout, label: `ownership ${expected} for ${userId}` });
}

async function beginEdit(client, noteId, clientSessionId) {
  return client.page.evaluate(async payload => globalThis.jn.requestEditReply({
    type: "beginNoteEdit",
    noteId: payload.noteId,
    clientSessionId: payload.clientSessionId
  }, { timeoutMs: 20000 }), { noteId, clientSessionId });
}

async function saveBody(client, {
  noteId, lease, sequence, baseRevision, body, geometry = null, requestId
}) {
  return client.page.evaluate(async payload => globalThis.jn.requestEditReply({
    type: "saveNoteBody",
    noteId: payload.noteId,
    lease: payload.lease,
    sequence: payload.sequence,
    baseRevision: payload.baseRevision,
    body: payload.body,
    geometry: payload.geometry,
    eventIds: []
  }, { timeoutMs: 30000 }), {
    noteId, lease, sequence, baseRevision, body, geometry, requestId
  });
}

async function endEdit(client, noteId, lease) {
  return client.page.evaluate(async payload => globalThis.jn.requestEditReply({
    type: "endNoteEdit",
    noteId: payload.noteId,
    lease: payload.lease
  }, { timeoutMs: 20000 }), { noteId, lease });
}

async function tabSessionId(client) {
  return client.page.evaluate(async () => {
    const module = await import("/modules/fvtt-journalinator/scripts/app/editor/session-id.mjs");
    return module.getTabSessionId();
  });
}

async function noteClaims(client, noteId) {
  return client.page.evaluate(id => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const page = game.journal.get(ids.shared)?.pages?.get(id);
    return page?.system?.saveClaims ?? null;
  }, noteId);
}

async function noteRaw(client, noteId) {
  return client.page.evaluate(id => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const page = game.journal.get(ids.shared)?.pages?.get(id);
    return page ? {
      id: page.id,
      body: page.system?.body ?? null,
      revision: page.system?.revision ?? null,
      deleted: page.system?.deleted ?? null,
      appearance: page.system?.appearance ?? null,
      ownership: page.ownership ?? null,
      saveClaims: page.system?.saveClaims ?? null
    } : null;
  }, noteId);
}

async function cardBox(client, noteId) {
  return client.page.evaluate(id => {
    const el = document.querySelector(`.jn-card[data-id="${CSS.escape(id)}"]`);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + Math.min(rect.height / 2, 60)
    };
  }, noteId);
}

async function clickCard(client, noteId) {
  const points = await client.page.evaluate(id => {
    const el = document.querySelector(`.jn-card[data-id="${CSS.escape(id)}"]`);
    if (!el) return [];
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return [];
    const candidates = [
      { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      { x: rect.left + rect.width * 0.25, y: rect.top + rect.height * 0.35 },
      { x: rect.left + rect.width * 0.75, y: rect.top + rect.height * 0.35 },
      { x: rect.left + rect.width * 0.5, y: rect.top + Math.min(40, rect.height * 0.2) }
    ];
    return candidates.filter(point => {
      const hit = document.elementFromPoint(point.x, point.y);
      return hit?.closest?.(".jn-card")?.dataset?.id === id;
    });
  }, noteId);
  if (!points.length) {
    const box = await cardBox(client, noteId);
    if (!box) throw new Error(`card ${noteId} is not visible to click`);
    points.push(box);
  }
  await client.page.mouse.click(points[0].x, points[0].y);
  await sleep(180);
}

async function openEditorViaUi(client, noteId) {
  const box = await cardBox(client, noteId);
  if (!box) throw new Error(`card ${noteId} is not visible to double-click`);
  await client.page.mouse.click(box.x, box.y);
  await sleep(80);
  await client.page.mouse.click(box.x, box.y, { clickCount: 2 });
  await sleep(250);
}

async function selectPrivateView(client) {
  await appReady(client);
  const already = await client.page.evaluate(() =>
    globalThis.labApp?._currentView?.() === "private");
  if (already) return;
  await client.page.evaluate(() => {
    const menu = document.querySelector(".jn-view-menu");
    if (menu && "open" in menu) menu.open = true;
  });
  await client.page.locator('.jn-view-option[data-view="private"]').first()
    .click({ force: true, timeout: 10000 });
  await waitFor(client, () => globalThis.labApp?._currentView?.() === "private", null,
    { label: "private view" });
  await sleep(300);
}

async function selectSharedView(client) {
  await appReady(client);
  const already = await client.page.evaluate(() =>
    globalThis.labApp?._currentView?.() === "shared");
  if (already) return;
  await client.page.evaluate(() => {
    const menu = document.querySelector(".jn-view-menu");
    if (menu && "open" in menu) menu.open = true;
  });
  await client.page.locator('.jn-view-option[data-view="shared"]').first()
    .click({ force: true, timeout: 10000 });
  await waitFor(client, () => globalThis.labApp?._currentView?.() === "shared", null,
    { label: "shared view" });
  await sleep(300);
}

async function privatePages(client) {
  return client.page.evaluate(async () => {
    const { privateStore } = await import(
      "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
    return privateStore.pages().map(page => ({
      id: page.id,
      name: page.name,
      ownership: page.ownership ?? null,
      flags: privateStore.flags(page),
      state: privateStore.state(page),
      ownerId: privateStore.ownerId(page)
    }));
  });
}

async function privatePage(client, pageId) {
  const pages = await privatePages(client);
  return pages.find(page => page.id === pageId) ?? null;
}

async function tryPrivatePageUpdate(client, pageId, marker) {
  return client.page.evaluate(async ({ id, marker }) => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const container = game.journal.get(ids.private);
    const page = container?.pages?.get(id) ?? null;
    if (!page) return { ok: false, reason: "missing", name: null };
    try {
      await page.update({ name: marker });
      return { ok: true, name: page.name, ownership: page.ownership };
    } catch (error) {
      return { ok: false, reason: "denied", error: error.message, name: page.name };
    }
  }, { id: pageId, marker });
}

/* ------------------------------------------------------------------------------------------------
 * GM admin dialog / user helpers
 * ---------------------------------------------------------------------------------------------- */

async function openPrivateAdmin(lab, gm) {
  await lab.openApp(gm);
  await closeAllAdminDialogs(gm);
  await gm.page.evaluate(() => { void globalThis.labApp._actions.invoke("admin.private"); });
  await waitSelector(gm, ".jn-pa-root", { label: "private admin dialog" });
  await sleep(350);
}

async function closeTopDialog(client) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const state = await client.page.evaluate(() => {
      const dialogs = [...document.querySelectorAll("dialog.dialog")]
        .filter(element => element.isConnected && element.open);
      if (!dialogs.length) return { done: true };
      const top = dialogs.at(-1);
      const button = top.querySelector(
        'button[data-action="close"], .dialog-button[data-action="close"]')
        ?? [...top.querySelectorAll("button.dialog-button, .dialog-footer button")].at(-1);
      if (button) {
        button.click();
        return { done: false, closed: true, label: button.textContent?.trim() ?? "" };
      }
      top.close();
      return { done: false, closed: true, forced: true };
    });
    if (state.done) return true;
    await sleep(200);
  }
  return false;
}

async function closeAllAdminDialogs(client) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const remaining = await client.page.evaluate(() => {
      const dialogs = [...document.querySelectorAll("dialog.dialog")];
      for (const dialog of dialogs) {
        if (dialog.querySelector(".jn-pa-root")) {
          try { dialog.close(); } catch { /* already closed */ }
          dialog.remove();
        }
      }
      return document.querySelectorAll(".jn-pa-root").length;
    });
    if (!remaining) return true;
    await sleep(150);
  }
  return false;
}

async function adminMenuAction(lab, gm, pageId, action, { userId = null } = {}) {
  const row = gm.page.locator(`.jn-pa-journal[data-id="${pageId}"]`).first();
  await row.waitFor({ state: "visible", timeout: 10000 });
  await row.locator(".jn-pa-menu-button").click();
  await gm.page.locator(".jn-pa-menu:not([hidden])").waitFor({ state: "visible", timeout: 5000 });
  await gm.page.locator(`.jn-pa-menu [data-act="${action}"]`).first().click();
  if (action === "assign") {
    const select = gm.page.locator('select[name="userId"]').last();
    await select.waitFor({ state: "visible", timeout: 5000 });
    await select.selectOption(userId);
    const ok = gm.page.locator('button[data-action="ok"]').last();
    if (await ok.count()) await ok.click({ timeout: 5000 });
    else await gm.page.keyboard.press("Enter");
  }
  await sleep(350);
}

async function adminCreateFor(lab, gm, userId) {
  await gm.page.locator(".jn-private-admin-create").first().click({ timeout: 5000 });
  const select = gm.page.locator('select[name="userId"]').last();
  await select.waitFor({ state: "visible", timeout: 5000 });
  await select.selectOption(userId);
  const ok = gm.page.locator('button[data-action="ok"]').last();
  if (await ok.count()) await ok.click({ timeout: 5000 });
  else await gm.page.keyboard.press("Enter");
  await sleep(500);
}

async function createUser(gm, name, role = 0) {
  return gm.page.evaluate(async payload => {
    const user = await User.create({ name: payload.name, role: payload.role });
    return { id: user.id, name: user.name, role: user.role };
  }, { name, role });
}

async function updateUserRole(gm, userId, role) {
  return gm.page.evaluate(async payload => {
    const user = game.users.get(payload.userId);
    if (!user) return { ok: false, reason: "missing" };
    await user.update({ role: payload.role });
    return { ok: true, role: user.role };
  }, { userId, role });
}

async function deleteUser(gm, userId) {
  return gm.page.evaluate(async id => {
    const user = game.users.get(id);
    if (!user) return { ok: true, missing: true };
    await user.delete();
    return { ok: true, id };
  }, userId);
}

async function userIdByName(client, name) {
  return client.page.evaluate(wanted => {
    const user = [...game.users].find(candidate => candidate.name === wanted);
    return user?.id ?? null;
  }, name);
}

async function cleanupPrivatePages(lab, gm) {
  await gm.page.evaluate(async () => {
    const { privateStore } = await import(
      "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
    for (const page of privateStore.pages()) {
      try { await privateStore.remove(page); } catch { /* best-effort lab cleanup */ }
    }
  });
}

/* ------------------------------------------------------------------------------------------------
 * Scenario 1 — private workspaces
 * ---------------------------------------------------------------------------------------------- */

async function scenarioPrivate(lab, check) {
  const group = "private";
  const requirement = "L1-private";
  const gm = await lab.join("Gamemaster");
  await gm.page.waitForFunction(() => !!game.users.activeGM, null, { timeout: 20000 });
  await ensureDirect(lab);
  await openPrivateAdmin(lab, gm);
  await cleanupPrivatePages(lab, gm);
  await closeTopDialog(gm);

  const alice = await lab.join("Lab Alice", { app: true });
  const bob = await lab.join("Lab Bob", { app: true });
  const aliceId = await userIdByName(alice, "Lab Alice");
  const bobId = await userIdByName(alice, "Lab Bob");
  assert.ok(aliceId && bobId, "lab users are missing");

  await selectPrivateView(alice);
  let created = null;
  await check(group, "player-creates-own-private-workspace", async () => {
    await alice.page.locator(".jn-private-create").first().click({ timeout: 10000 });
    await waitFor(alice, async () => {
      const { privateStore } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      return !!privateStore.findActive(game.user.id);
    }, null, { label: "private workspace created" });
    const pages = await privatePages(alice);
    const page = pages.find(entry => entry.ownerId === aliceId) ?? null;
    assert.ok(page, "no active private page for Lab Alice");
    created = page;
    assert.equal(page.state, "active");
    assert.equal(ownershipLevel(page.ownership, aliceId), 3,
      "creator did not receive page OWNER");
    assert.equal(ownershipLevel(page.ownership, bobId), 0,
      "another player received private page access");
    assert.equal(Number(page.ownership?.default ?? 0), 0,
      "private page default was not NONE");
    return { page, ownership: page.ownership };
  }, { requirement });

  if (!created) return;
  const pageId = created.id;

  await check(group, "allowed-and-denied-private-writes", async () => {
    const allowed = await tryPrivatePageUpdate(alice, pageId,
      `JN-LAB-${lab.config.runId}-alice-private`);
    const denied = await tryPrivatePageUpdate(bob, pageId,
      `JN-LAB-${lab.config.runId}-bob-private`);
    assert.equal(allowed.ok, true, `owner write was denied: ${allowed.error ?? allowed.reason}`);
    assert.equal(denied.ok, false, "a non-owner could write the private workspace");
    return { allowed, denied };
  }, { requirement });

  await check(group, "gm-detach-revokes-page-ownership", async () => {
    await openPrivateAdmin(lab, gm);
    await adminMenuAction(lab, gm, pageId, "detach");
    await closeTopDialog(gm);
    await waitFor(alice, async id => {
      const { privateStore } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      const page = privateStore.findById(id);
      return !!page && privateStore.state(page) === "orphaned";
    }, pageId, { label: "workspace detached" });
    const page = await privatePage(alice, pageId);
    assert.equal(page.state, "orphaned");
    assert.equal(ownershipLevel(page.ownership, aliceId), 0, "detach left the prior owner access");
    const denied = await tryPrivatePageUpdate(alice, pageId,
      `JN-LAB-${lab.config.runId}-after-detach`);
    assert.equal(denied.ok, false, "detached owner could still write the page");
    return { page, denied };
  }, { requirement });

  await check(group, "gm-assign-player-accepts", async () => {
    await openPrivateAdmin(lab, gm);
    await adminMenuAction(lab, gm, pageId, "assign", { userId: bobId });
    await closeTopDialog(gm);
    const pending = await waitFor(alice, async ({ id, userId }) => {
      const { privateStore } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      const page = privateStore.findById(id);
      return !!page && privateStore.state(page) === "pending"
        && privateStore.flags(page).pendingOwnerUserId === userId;
    }, { id: pageId, userId: bobId }, { label: "pending assignment" });
    const pendingPage = await privatePage(alice, pageId);
    assert.equal(pendingPage.state, "pending");
    await selectPrivateView(bob);
    await bob.page.locator(".jn-private-accept").first().click({ timeout: 10000 });
    await waitFor(bob, async ({ id, userId }) => {
      const { privateStore } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      const page = privateStore.findById(id);
      return !!page && privateStore.state(page) === "active"
        && privateStore.ownerId(page) === userId;
    }, { id: pageId, userId: bobId }, { label: "assignment accepted" });
    const active = await privatePage(bob, pageId);
    assert.equal(ownershipLevel(active.ownership, bobId), 3, "new owner did not receive OWNER");
    assert.equal(ownershipLevel(active.ownership, aliceId), 0, "old owner kept access");
    const allowed = await tryPrivatePageUpdate(bob, pageId,
      `JN-LAB-${lab.config.runId}-bob-accepted`);
    const denied = await tryPrivatePageUpdate(alice, pageId,
      `JN-LAB-${lab.config.runId}-alice-after-assign`);
    assert.equal(allowed.ok, true, `accepted owner write denied: ${allowed.error ?? allowed.reason}`);
    assert.equal(denied.ok, false, "previous owner could still write after reassignment");
    return { pending, pendingPage, active, allowed, denied };
  }, { requirement });

  await check(group, "assign-then-decline-leaves-orphan", async () => {
    await openPrivateAdmin(lab, gm);
    await adminMenuAction(lab, gm, pageId, "detach");
    await closeTopDialog(gm);
    await sleep(300);
    await openPrivateAdmin(lab, gm);
    await adminMenuAction(lab, gm, pageId, "assign", { userId: bobId });
    await closeTopDialog(gm);
    await waitFor(bob, async id => {
      const { privateStore } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      const page = privateStore.findById(id);
      return !!page && privateStore.state(page) === "pending";
    }, pageId, { label: "pending assignment for decline" });
    await selectPrivateView(bob);
    await bob.page.locator(".jn-private-decline").first().click({ timeout: 10000 });
    await waitFor(bob, async id => {
      const { privateStore } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      const page = privateStore.findById(id);
      return !!page && privateStore.state(page) === "orphaned";
    }, pageId, { label: "assignment declined" });
    const page = await privatePage(bob, pageId);
    const denied = await tryPrivatePageUpdate(bob, pageId,
      `JN-LAB-${lab.config.runId}-after-decline`);
    assert.equal(denied.ok, false, "declining player could still write the page");
    assert.equal(Object.hasOwn(page.ownership ?? {}, bobId), false,
      "decline left an explicit ownership key");
    return { page, denied };
  }, { requirement });

  await check(group, "orphan-missing-user-workspace-is-detached", async () => {
    const name = `Lab Orphan ${lab.config.runId.slice(0, 6)}`;
    const user = await createUser(gm, name, 1);
    await openPrivateAdmin(lab, gm);
    await adminCreateFor(lab, gm, user.id);
    await waitFor(gm, async userId => {
      const { privateStore } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      return !!privateStore.findActive(userId);
    }, user.id, { label: "workspace created for orphan user" });
    const before = await privatePages(gm);
    const orphanPage = before.find(entry => entry.ownerId === user.id) ?? null;
    assert.ok(orphanPage, "GM create-for-player did not create a workspace");
    await deleteUser(gm, user.id);
    await waitFor(gm, async ({ pageId, userId }) => {
      const { privateStore } = await import(
        "/modules/fvtt-journalinator/scripts/store/private-store.mjs");
      const page = privateStore.findById(pageId);
      const flags = page?.flags?.["fvtt-journalinator"]?.private ?? null;
      return !!page && !game.users.get(userId) && flags?.state === "orphaned"
        && !flags?.ownerUserId && !flags?.pendingOwnerUserId
        && !Object.hasOwn(page.ownership ?? {}, userId);
    }, { pageId: orphanPage.id, userId: user.id },
    { label: "orphaned after user deletion", timeout: 25000 });
    await sleep(500);
    const after = await privatePage(gm, orphanPage.id);
    assert.equal(after.state, "orphaned");
    assert.equal(Object.hasOwn(after.ownership ?? {}, user.id), false,
      "deleted user's ownership grant survived");
    assert.equal(after.name, orphanPage.name, "orphaning lost the workspace data/name");
    return { user, before: orphanPage, after };
  }, { requirement });

  // Lab cleanup: remove the test workspaces without touching live data.
  await cleanupPrivatePages(lab, gm).catch(() => {});
  await closeTopDialog(gm).catch(() => {});
  await closeGM(lab, "Gamemaster");
  await ensureNoGM(lab, alice);
  await selectSharedView(alice).catch(() => {});
  await selectSharedView(bob).catch(() => {});
}

/* ------------------------------------------------------------------------------------------------
 * Scenario 2 — users added/demoted after direct setup
 * ---------------------------------------------------------------------------------------------- */

async function scenarioUsers(lab, check) {
  const group = "users";
  const requirement = "L1-users";
  const gm = await lab.join("Gamemaster");
  await gm.page.waitForFunction(() => !!game.users.activeGM, null, { timeout: 20000 });
  await ensureDirect(lab);
  const alice = await lab.join("Lab Alice", { app: true });

  const suffix = lab.config.runId.slice(0, 6);
  const newbieName = `Lab Newbie ${suffix}`;
  const revokedName = `Lab Revoked ${suffix}`;
  const newbie = await createUser(gm, newbieName, 0);
  const revoked = await createUser(gm, revokedName, 1);

  await check(group, "role-0-user-is-not-granted", async () => {
    const grant = await grantSnapshot(gm, newbie.id);
    assert.equal(grant.sharedExplicit, false, "role 0 user received an explicit parent grant");
    assert.equal(grant.layoutExplicit, false, "role 0 user received an explicit layout grant");
    assert.equal(Object.values(grant.notePages).some(page => page.explicit && page.level >= 3), false,
      "role 0 user received a note page grant");
    return { grant };
  }, { requirement });

  await check(group, "promotion-grants-without-gm-reload", async () => {
    const before = Date.now();
    const promoted = await updateUserRole(gm, newbie.id, 1);
    assert.equal(promoted.ok, true, "could not promote the user");
    const elapsed = await waitGrantEverywhere(gm, newbie.id, 3, { timeout: 25000 })
      .then(() => Date.now() - before);
    const gmGrant = await grantSnapshot(gm, newbie.id);
    const aliceGrant = await grantSnapshot(alice, newbie.id);
    assert.ok(gmGrant.shared >= 3 && gmGrant.layout >= 3,
      "GM did not apply the new player's grants");
    // Foundry may filter another user's ownership entries from a non-GM client; the
    // authoritative grant is the GM snapshot and the new player's own real write below.
    return {
      elapsedMs: elapsed,
      gmReloaded: false,
      gmGrant,
      aliceGrant,
      peerObserved: aliceGrant.shared >= 3
    };
  }, { requirement });

  const newbieClient = await lab.joinAs("Lab Newbie", newbieName, { app: true });
  const fixture = lab.fixtures.usersNote
    ?? (lab.fixtures.usersNote = await lab.createNote(alice, "users-note", { x: 780, y: 260 }));
  await lab.waitForCard(newbieClient, fixture.noteId, { marker: fixture.marker });

  await check(group, "newly-added-player-writes-without-reload", async () => {
    const client = newbieClient;
    const x = 820 + Math.floor(Math.random() * 60);
    const y = 320 + Math.floor(Math.random() * 40);
    const moved = await lab.moveCard(client, fixture.noteId, x, y);
    await lab.waitForGeometry(client, fixture.noteId, x, y);
    const after = await lab.noteState(client, fixture.noteId);
    assert.notEqual(moved.reply, false, "newly added player's direct move was refused");
    assert.deepEqual(moved.emits, [], "newly added player emitted a relay write");
    assert.equal(after.card.x, x);
    return { moved, after, user: newbie };
  }, { requirement });

  await check(group, "revoked-and-demoted-players-lose-grants", async () => {
    // A never-connected player is granted, then removed while direct mode is active.
    await waitGrantEverywhere(gm, revoked.id, 3, { timeout: 20000 });
    await deleteUser(gm, revoked.id);
    await waitGrantEverywhere(gm, revoked.id, "absent", { timeout: 25000 });
    const revokedGrant = await grantSnapshot(gm, revoked.id);

    // The connected player is demoted to role 0. Foundry may close their session; if it stays
    // open, the very next direct write must be refused.
    const demoted = await updateUserRole(gm, newbie.id, 0);
    assert.equal(demoted.ok, true, "could not demote the connected player");
    await waitGrantEverywhere(gm, newbie.id, "absent", { timeout: 25000 });
    const demotedGrant = await grantSnapshot(gm, newbie.id);

    let sessionEnded = newbieClient.page.isClosed();
    if (!sessionEnded) {
      sessionEnded = !(await newbieClient.page.evaluate(() => !!globalThis.game?.ready
        && !!globalThis.game?.user && globalThis.game?.user?.role >= 1).catch(() => false));
    }
    let write = null;
    if (!sessionEnded) {
      const before = await lab.noteState(newbieClient, fixture.noteId).catch(() => null);
      write = await lab.moveCard(newbieClient, fixture.noteId, 900, 900).catch(error => ({
        reply: { type: "error", reason: error.message },
        emits: []
      }));
      const after = await lab.noteState(newbieClient, fixture.noteId).catch(() => null);
      write = { ...write, before: before?.card ?? null, after: after?.card ?? null };
      if (before && after) {
        assert.equal(after.card.x, before.card.x, "demoted player's move changed stored geometry");
        assert.equal(after.card.y, before.card.y, "demoted player's move changed stored geometry");
      }
      assert.ok(write.reply === false || write.reply?.type === "timeout"
        || /Rejected$/.test(write.reply?.type ?? "")
        || (write.reply?.type === "error" && /context|destroyed|not defined|socket/i
          .test(write.reply?.reason ?? "")),
      `demoted player got an unexpected reply ${write.reply?.type ?? "none"}: ` +
        `${write.reply?.reason ?? ""}`);
    }
    assert.equal(revokedGrant.shared >= 3, false, "removed player kept parent access");
    assert.equal(Object.values(revokedGrant.notePages).some(page => page.explicit), false,
      "removed player kept an explicit page grant");
    return { revoked, revokedGrant, demoted, demotedGrant, sessionEnded, write };
  }, { requirement });

  // Cleanup: close the test session and remove the test user; the world is disposable.
  if (!newbieClient.page.isClosed()) await lab.close("Lab Newbie").catch(() => {});
  await deleteUser(gm, newbie.id).catch(() => {});
  await closeGM(lab, "Gamemaster");
  await ensureNoGM(lab, alice).catch(() => {});
}

/* ------------------------------------------------------------------------------------------------
 * Scenario 3 — same-account tabs and separate contexts
 * ---------------------------------------------------------------------------------------------- */

async function scenarioMultitab(lab, check) {
  const group = "multitab";
  const requirement = "L1-multitab";
  const alice = await lab.join("Lab Alice", { app: true });
  await ensureNoGM(lab, alice);
  await ensureDirect(lab);
  const tab = await lab.joinTab("Lab Alice", { tabName: "Lab Alice (tab 2)", app: true });
  await ensureNoGM(lab, tab);

  const aliceId = await alice.page.evaluate(() => game.user.id);
  const tabId = await tab.page.evaluate(() => game.user.id);
  const fixture = await lab.createNote(alice, "multitab-note", { x: 880, y: 420 });
  await lab.waitForCard(tab, fixture.noteId, { marker: fixture.marker });

  await check(group, "same-profile-tabs-are-one-account", async () => {
    assert.equal(aliceId, tabId, "same-profile tabs resolved to different users");
    const aSession = await tabSessionId(alice);
    const bSession = await tabSessionId(tab);
    assert.notEqual(aSession, bSession, "both tabs shared one sessionStorage tab id");
    return { aliceId, tabId, aSession, bSession };
  }, { requirement });

  const concurrent = await check(group, "concurrent-tab-saves-keep-both-bodies", async () => {
    const aSession = await tabSessionId(alice);
    const bSession = await tabSessionId(tab);
    const grantA = await beginEdit(alice, fixture.noteId, aSession);
    const grantB = await beginEdit(tab, fixture.noteId, bSession);
    assert.equal(grantA.type, "noteEditGranted", "tab A did not get an edit grant");
    assert.equal(grantB.type, "noteEditGranted", "tab B did not get an edit grant");
    const bodyA = `# ${fixture.marker}\n\nTab A ${randomId(3)}`;
    const bodyB = `# ${fixture.marker}\n\nTab B ${randomId(3)}`;
    const [replyA, replyB] = await Promise.all([
      saveBody(alice, {
        noteId: fixture.noteId, lease: grantA.lease, sequence: 1,
        baseRevision: grantA.revision, body: bodyA, requestId: `mt-a-${randomId(4)}`
      }),
      saveBody(tab, {
        noteId: fixture.noteId, lease: grantB.lease, sequence: 1,
        baseRevision: grantB.revision, body: bodyB, requestId: `mt-b-${randomId(4)}`
      })
    ]);
    await sleep(1400);
    const raw = await noteRaw(alice, fixture.noteId);
    const claims = raw?.saveClaims ?? {};
    const bodies = Object.values(claims).map(claim => claim?.body).filter(Boolean);
    const finalBody = raw?.body;
    const winner = finalBody === bodyA ? "A" : finalBody === bodyB ? "B" : null;
    const loser = winner === "A" ? bodyB : bodyA;
    assert.ok(winner, "final body is neither tab's exact text");
    assert.ok(bodies.includes(loser), "losing tab's exact body was not preserved in saveClaims");
    await endEdit(alice, fixture.noteId, grantA.lease).catch(() => {});
    await endEdit(tab, fixture.noteId, grantB.lease).catch(() => {});
    lab.fixtures.multitabNote = { ...fixture, finalBody, winner, loser };
    return {
      replies: [replyA, replyB].map(reply => ({ type: reply?.type, reason: reply?.reason })),
      winner, finalBody, loser, claimBodies: bodies
    };
  }, { requirement });

  await check(group, "stale-tab-save-is-explicit-and-claimed", async () => {
    const after = await noteRaw(alice, fixture.noteId);
    const session = await tabSessionId(tab);
    const grant = await beginEdit(tab, fixture.noteId, session);
    assert.equal(grant.type, "noteEditGranted");
    const staleBody = `# ${fixture.marker}\n\nStale tab reply ${randomId(3)}`;
    const stale = await saveBody(tab, {
      noteId: fixture.noteId,
      lease: grant.lease,
      sequence: 2,
      baseRevision: grant.revision - 1,
      body: staleBody,
      requestId: `mt-stale-${randomId(4)}`
    });
    assert.equal(stale.type, "noteSaveRejected");
    assert.equal(stale.reason, "staleRevision");
    await sleep(700);
    const raw = await noteRaw(alice, fixture.noteId);
    const claims = Object.values(raw?.saveClaims ?? {});
    assert.ok(claims.some(claim => claim?.body === staleBody),
      "stale tab body was not preserved in saveClaims");
    await endEdit(tab, fixture.noteId, grant.lease).catch(() => {});
    return { stale, staleBody, revision: after.revision, rawBody: raw.body };
  }, { requirement });

  await check(group, "tab-reload-keeps-body-and-claim", async () => {
    const before = await noteRaw(alice, fixture.noteId);
    await lab.reload("Lab Alice (tab 2)", { app: true });
    const reloaded = lab.clients.get("Lab Alice (tab 2)");
    await ensureNoGM(lab, reloaded);
    await lab.waitForCard(reloaded, fixture.noteId, { marker: fixture.marker });
    const after = await noteRaw(reloaded, fixture.noteId);
    const expected = lab.fixtures.multitabNote?.loser;
    assert.equal(after.body, before.body, "reload changed the saved body");
    assert.ok(Object.values(after.saveClaims ?? {}).some(claim => claim?.body === expected),
      "reload lost the losing tab's claim");
    return { before: { body: before.body, revision: before.revision },
      after: { body: after.body, revision: after.revision }, expected };
  }, { requirement });

  const contextTab = await lab.joinAs("Lab Alice (context 2)", "Lab Alice", { app: true });
  await ensureNoGM(lab, contextTab);
  await check(group, "separate-contexts-same-account-stale-save", async () => {
    const sameUser = await contextTab.page.evaluate(() => game.user.id);
    assert.equal(sameUser, aliceId, "separate contexts resolved to different accounts");
    const second = await lab.createNote(alice, "multitab-context-note", { x: 920, y: 520 });
    await lab.waitForCard(contextTab, second.noteId, { marker: second.marker });
    const sessionA = await tabSessionId(alice);
    const sessionB = await tabSessionId(contextTab);
    const grantA = await beginEdit(alice, second.noteId, sessionA);
    const grantB = await beginEdit(contextTab, second.noteId, sessionB);
    const bodyA = `# ${second.marker}\n\nContext A ${randomId(3)}`;
    const bodyB = `# ${second.marker}\n\nContext B ${randomId(3)}`;
    const [replyA, replyB] = await Promise.all([
      saveBody(alice, {
        noteId: second.noteId, lease: grantA.lease, sequence: 1,
        baseRevision: grantA.revision, body: bodyA, requestId: `mc-a-${randomId(4)}`
      }),
      saveBody(contextTab, {
        noteId: second.noteId, lease: grantB.lease, sequence: 1,
        baseRevision: grantB.revision, body: bodyB, requestId: `mc-b-${randomId(4)}`
      })
    ]);
    await sleep(1400);
    const raw = await noteRaw(alice, second.noteId);
    const claims = Object.values(raw?.saveClaims ?? {});
    assert.ok([bodyA, bodyB].includes(raw.body), "separate-context final body is not exact");
    const loser = raw.body === bodyA ? bodyB : bodyA;
    assert.ok(claims.some(claim => claim?.body === loser),
      "separate-context losing body was not claimed");
    await endEdit(alice, second.noteId, grantA.lease).catch(() => {});
    await endEdit(contextTab, second.noteId, grantB.lease).catch(() => {});
    await lab.reload("Lab Alice (context 2)", { app: true });
    const reloaded = lab.clients.get("Lab Alice (context 2)");
    await lab.waitForCard(reloaded, second.noteId, { marker: second.marker });
    const afterReload = await noteRaw(reloaded, second.noteId);
    assert.equal(afterReload.body, raw.body, "separate-context reload changed the body");
    return {
      replies: [replyA, replyB].map(reply => ({ type: reply?.type, reason: reply?.reason })),
      body: raw.body, loser, reloadBody: afterReload.body
    };
  }, { requirement });

  await lab.close("Lab Alice (context 2)").catch(() => {});
  await lab.close("Lab Alice (tab 2)").catch(() => {});
}

/* ------------------------------------------------------------------------------------------------
 * Scenario 4 — claim recovery through the real dialog
 * ---------------------------------------------------------------------------------------------- */

async function makeStaleClaim(lab, label, { x = 940, y = 620 } = {}) {
  const alice = await lab.join("Lab Alice", { app: true });
  const bob = await lab.join("Lab Bob", { app: true });
  const fixture = await lab.createNote(alice, label, { x, y });
  await lab.waitForCard(bob, fixture.noteId, { marker: fixture.marker });
  const sessionA = await tabSessionId(alice);
  const sessionB = await tabSessionId(bob);
  const grantA = await beginEdit(alice, fixture.noteId, sessionA);
  const grantB = await beginEdit(bob, fixture.noteId, sessionB);
  const savedBody = `# ${fixture.marker}\n\nWinning body ${randomId(3)}`;
  const staleBody = `# ${fixture.marker}\n\nLosing body ${randomId(3)}`;
  const ack = await saveBody(alice, {
    noteId: fixture.noteId, lease: grantA.lease, sequence: 1,
    baseRevision: grantA.revision, body: savedBody, requestId: `rec-a-${randomId(4)}`
  });
  assert.equal(ack.type, "noteSaveAck", "winning save was not acknowledged");
  const stale = await saveBody(bob, {
    noteId: fixture.noteId, lease: grantB.lease, sequence: 1,
    baseRevision: grantB.revision, body: staleBody, requestId: `rec-b-${randomId(4)}`
  });
  assert.equal(stale.type, "noteSaveRejected");
  assert.equal(stale.reason, "staleRevision");
  await endEdit(alice, fixture.noteId, grantA.lease).catch(() => {});
  await endEdit(bob, fixture.noteId, grantB.lease).catch(() => {});
  await sleep(500);
  return { ...fixture, savedBody, staleBody, ack, stale, bob };
}

async function openClaimDialog(client, noteId) {
  await fitFixtures(client, [noteId]);
  await openEditorViaUi(client, noteId);
  await waitSelector(client, ".jn-recovery-claims", { label: "claim recovery dialog" });
  await sleep(200);
  return client.page.evaluate(() => {
    const dialog = document.querySelector(".jn-recovery-claims");
    const claims = [...dialog?.querySelectorAll(".jn-recovery-claim") ?? []].map(entry => ({
      id: entry.dataset.claimId,
      outcome: entry.dataset.outcome,
      text: entry.querySelector(".jn-recovery-preview")?.textContent ?? ""
    }));
    return {
      currentBody: dialog?.querySelector(".jn-recovery-preview")?.textContent ?? "",
      claims
    };
  });
}

async function closeEditor(client) {
  await client.page.evaluate(async () => {
    try { await globalThis.labApp?._sharedEditor?.()?.close?.({ reason: "lab-runner" }); } catch {}
  });
  await sleep(500);
}

async function scenarioRecovery(lab, check) {
  const group = "recovery";
  const requirement = "L1-recovery";
  const alice = await lab.join("Lab Alice", { app: true });
  await ensureNoGM(lab, alice);
  await ensureDirect(lab);

  const fixture = await makeStaleClaim(lab, "recovery-claim", { x: 950, y: 650 });
  let dialogState = null;

  await check(group, "real-claim-dialog-shows-both-bodies", async () => {
    dialogState = await openClaimDialog(fixture.bob, fixture.noteId);
    assert.ok(dialogState.claims.some(claim => claim.text === fixture.staleBody),
      "claim dialog did not show the losing Markdown exactly");
    assert.equal(dialogState.currentBody, fixture.savedBody,
      "claim dialog did not show the current saved body");
    const screenshot = await lab.artifacts.screenshot(fixture.bob.page, "claim-dialog");
    return { dialogState, screenshot };
  }, { requirement });

  if (!dialogState) return;

  await check(group, "claim-copy-keeps-dialog-and-markdown", async () => {
    const claim = dialogState.claims.find(entry => entry.text === fixture.staleBody);
    const copied = await fixture.bob.page.evaluate(claimId => {
      const section = document.querySelector(
        `.jn-recovery-claim[data-claim-id="${CSS.escape(claimId)}"]`);
      section?.querySelector('[data-action="copy"]')?.click();
      return !!section;
    }, claim.id);
    await sleep(300);
    const copiedState = await fixture.bob.page.evaluate(claimId => {
      const section = document.querySelector(
        `.jn-recovery-claim[data-claim-id="${CSS.escape(claimId)}"]`);
      return section?.dataset.copied ?? null;
    }, claim.id);
    assert.equal(copied, true);
    assert.ok(copiedState === "true" || copiedState === "false",
      "copy action produced neither success nor failure evidence");
    return { claimId: claim.id, copiedState };
  }, { requirement });

  await check(group, "claim-save-as-new-note", async () => {
    const claim = dialogState.claims.find(entry => entry.text === fixture.staleBody);
    const before = await notePageIds(fixture.bob);
    await fixture.bob.page.evaluate(claimId => {
      const section = document.querySelector(
        `.jn-recovery-claim[data-claim-id="${CSS.escape(claimId)}"]`);
      section?.querySelector('[data-action="save-note"]')?.click();
    }, claim.id);
    let settledState = null;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      settledState = await fixture.bob.page.evaluate(claimId => {
        const section = document.querySelector(
          `.jn-recovery-claim[data-claim-id="${CSS.escape(claimId)}"]`);
        return {
          saved: section?.dataset.saved ?? null,
          saving: section?.dataset.saving ?? null,
          notice: section?.dataset.notice ?? null
        };
      }, claim.id);
      if (settledState?.saved !== null && settledState.saved !== undefined) break;
      await sleep(200);
    }
    await sleep(500);
    const afterIds = await notePageIds(fixture.bob);
    const created = afterIds.find(id => !before.includes(id));
    assert.ok(created,
      `save-as-note did not create a page (state=${JSON.stringify(settledState)}, ` +
      `before=${before.length}, after=${afterIds.length})`);
    const createdRaw = await noteRaw(fixture.bob, created);
    assert.equal(createdRaw?.body, fixture.staleBody,
      "saved note body differs from the claim Markdown");
    return { claimId: claim.id, created, body: createdRaw.body, settledState };
  }, { requirement });

  await check(group, "claim-restore-writes-reviewed-body", async () => {
    const claim = dialogState.claims.find(entry => entry.text === fixture.staleBody);
    await fixture.bob.page.evaluate(claimId => {
      const section = document.querySelector(
        `.jn-recovery-claim[data-claim-id="${CSS.escape(claimId)}"]`);
      section?.querySelector('[data-action="restore"]')?.click();
    }, claim.id);
    await waitFor(fixture.bob, () => {
      const input = document.querySelector("textarea.jn-source-input");
      return !!input;
    }, null, { label: "editor surface after restore" });
    const draft = await fixture.bob.page.evaluate(() => {
      const input = document.querySelector("textarea.jn-source-input");
      return input?.value ?? null;
    });
    assert.equal(draft, fixture.staleBody, "restored editor text is not the exact claim");
    await closeEditor(fixture.bob);
    await waitFor(fixture.bob, ({ id, body }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const page = game.journal.get(ids.shared).pages.get(id);
      return page?.system?.body === body;
    }, { id: fixture.noteId, body: fixture.staleBody },
    { label: "restored body persisted" }).catch(() => {});
    const raw = await noteRaw(fixture.bob, fixture.noteId);
    assert.equal(raw?.body, fixture.staleBody, "restored body was not saved");
    return { claimId: claim.id, draft, storedBody: raw.body };
  }, { requirement });

  // Durable resolution probe. This is a Round 2 contract: discarding a claim must not offer it
  // again after a reload. Record the raw claim record so a missing command is unambiguous.
  const second = await makeStaleClaim(lab, "recovery-resolution", { x: 980, y: 700 });
  const secondDialog = await openClaimDialog(second.bob, second.noteId);
  const secondClaim = secondDialog.claims.find(entry => entry.text === second.staleBody);
  assert.ok(secondClaim, "second scenario did not create a recoverable claim");
  const beforeResolve = await noteRaw(second.bob, second.noteId);
  await second.bob.page.evaluate(claimId => {
    const section = document.querySelector(
      `.jn-recovery-claim[data-claim-id="${CSS.escape(claimId)}"]`);
    section?.querySelector('[data-action="discard"]')?.click();
  }, secondClaim.id);
  await sleep(400);
  await closeEditor(second.bob);
  const afterResolve = await noteRaw(second.bob, second.noteId);
  await lab.reload("Lab Bob", { app: true });
  const reloaded = lab.clients.get("Lab Bob");
  await ensureNoGM(lab, reloaded);
  await lab.waitForCard(reloaded, second.noteId, { marker: second.marker });
  await openEditorViaUi(reloaded, second.noteId);
  await sleep(900);
  const reappeared = await reloaded.page.evaluate(claimId => {
    const section = document.querySelector(
      `.jn-recovery-claim[data-claim-id="${CSS.escape(claimId)}"]`);
    return !!section;
  }, secondClaim.id);
  const claimRecord = afterResolve?.saveClaims?.[secondClaim.id] ?? null;
  const durableMarker = !!claimRecord
    && (Number.isFinite(claimRecord.resolvedAt) || typeof claimRecord.resolution === "string"
      || typeof claimRecord.resolvedBy === "string" || claimRecord.recoveredAt != null);
  const evidence = {
    claimId: secondClaim.id,
    reappeared,
    durableMarker,
    claimBefore: beforeResolve?.saveClaims?.[secondClaim.id] ?? null,
    claimAfter: claimRecord,
    blocker: "claim-resolution-command"
  };
  const evidenceFile = path.join(lab.artifacts.dir, "state",
    `recovery-resolution-${secondClaim.id}.json`);
  writeJson(evidenceFile, evidence);
  if (reappeared || !durableMarker) {
    await reloaded.page.evaluate(() => {
      document.querySelector('.jn-recovery-claims [data-action="defer"]')?.click();
    }).catch(() => {});
    await sleep(300);
    await closeEditor(reloaded).catch(() => {});
    check.blocked(group, "resolved-claim-does-not-reappear-after-reload", evidence, {
      requirement,
      reason: "claim resolution is not durably wired in this build",
      artifacts: [evidenceFile]
    });
  } else {
    await check(group, "resolved-claim-does-not-reappear-after-reload", async () => evidence,
      { requirement });
    await closeEditor(reloaded).catch(() => {});
  }
}

/* ------------------------------------------------------------------------------------------------
 * Scenario 5 — labels, trash/restore and appearance through the UI
 * ---------------------------------------------------------------------------------------------- */

async function labelBox(client, labelId) {
  return client.page.evaluate(id => {
    const el = document.querySelector(`.jn-label[data-id="${CSS.escape(id)}"]`);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }, labelId);
}

async function labelsOn(client) {
  return client.page.evaluate(() => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const layout = game.journal.get(ids.shared)?.pages?.get(ids.layoutPage);
    return Object.entries(layout?.system?.labels ?? {}).map(([id, value]) => ({ id, ...value }));
  });
}

async function scenarioBoardUi(lab, check) {
  const group = "boardui";
  const requirement = "L1-boardui";
  const alice = await lab.join("Lab Alice", { app: true });
  const bob = await lab.join("Lab Bob", { app: true });
  await ensureNoGM(lab, alice);
  await ensureNoGM(lab, bob);
  await ensureDirect(lab);
  const origin = scenarioOrigin(lab, 0, 1800);
  const fixture = await lab.createNote(alice, "boardui-note", { x: origin.x, y: origin.y });
  await lab.waitForCard(alice, fixture.noteId, { marker: fixture.marker });
  await lab.waitForCard(bob, fixture.noteId, { marker: fixture.marker });
  // label.add places the label at the viewport center. Frame the new card first so the
  // reusable lab world's older cards do not intercept its click gestures.
  await fitFixtures(alice, [fixture.noteId]);
  await fitFixtures(bob, [fixture.noteId]);

  let labelId = null;
  let labelText = null;
  let labelRendered = false;
  await check(group, "label-add-through-ui-is-stored", async () => {
    const before = await labelsOn(alice);
    await alice.page.evaluate(() => {
      globalThis.labApp._actions.invoke("label.add");
    });
    await waitFor(alice, count => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const layout = game.journal.get(ids.shared)?.pages?.get(ids.layoutPage);
      return Object.keys(layout?.system?.labels ?? {}).length > count;
    }, before.length, { label: "new label stored" });
    const after = await labelsOn(alice);
    const added = after.find(entry => !before.some(old => old.id === entry.id));
    assert.ok(added, "label.add did not create a keyed label");
    labelId = added.id;
    labelText = added.text;
    await waitFor(bob, ({ id }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const layout = game.journal.get(ids.shared)?.pages?.get(ids.layoutPage);
      return Object.hasOwn(layout?.system?.labels ?? {}, id);
    }, { id: labelId }, { label: "peer received label data" });
    return { before: before.length, added };
  }, { requirement });

  if (labelId) {
    const render = await check(group, "free-labels-render-on-owner-and-peer", async () => {
      await sleep(500);
      const probe = async client => client.page.evaluate(id => {
        const el = document.querySelector(`.jn-label[data-id="${CSS.escape(id)}"]`);
        const rect = el?.getBoundingClientRect();
        return {
          present: !!el,
          text: el?.textContent ?? null,
          visible: !!el && el.getClientRects().length > 0,
          width: rect?.width ?? 0,
          height: rect?.height ?? 0,
          allLabels: [...document.querySelectorAll(".jn-label")].slice(0, 20)
            .map(node => ({ id: node.dataset.id, text: node.textContent }))
        };
      }, labelId);
      const owner = await probe(alice);
      const peer = await probe(bob);
      const authoredReport = await alice.page.evaluate(() => {
        const canvas = globalThis.labApp?._sharedCanvas?.();
        return {
          canvasLabels: Object.keys(canvas?.layout?.labels ?? {}).length,
          labelEls: canvas?.labelEls?.size ?? null,
          bug: "JournalCanvas.update never calls cards.renderLabel for free labels"
        };
      });
      return { owner, peer, authoredReport, labelId, labelText };
    }, {
      requirement,
      verdict: details => details.owner.present && details.owner.visible
        && details.peer.present && details.peer.visible
        && details.owner.text === details.labelText
        && details.peer.text === details.labelText,
      verdictMessage:
        "a UI-created free label is stored but has no rendered owner/peer element"
    });
    labelRendered = render.ok;
    if (labelRendered) {
      await lab.artifacts.screenshot(bob.page, "label-peer-render");
    } else {
      check.blocked(group, "label-edit-through-ui-and-peer-render",
        { labelId, reason: "free labels are not rendered" }, {
          requirement,
          reason: "dependent on free-label rendering"
        });
      check.blocked(group, "label-remove-through-ui",
        { labelId, reason: "free labels are not rendered" }, {
          requirement,
          reason: "dependent on free-label rendering"
        });
    }
  }

  if (labelId && labelRendered) {
    await check(group, "label-edit-through-ui-and-peer-render", async () => {
      const box = await labelBox(alice, labelId);
      assert.ok(box, "label is not visible for editing");
      await alice.page.mouse.click(box.x, box.y);
      await sleep(90);
      await alice.page.mouse.click(box.x, box.y);
      await waitSelector(alice, 'input[name="value"]', { label: "label text prompt" });
      const nextText = `${labelText} ${lab.config.runId.slice(0, 4)}`;
      await alice.page.locator('input[name="value"]').last().fill(nextText);
      const ok = alice.page.locator('button[data-action="ok"]').last();
      if (await ok.count()) await ok.click({ timeout: 5000 });
      else await alice.page.keyboard.press("Enter");
      await waitFor(bob, ({ id, text }) => {
        const el = document.querySelector(`.jn-label[data-id="${CSS.escape(id)}"]`);
        return !!el && (el.textContent ?? "").includes(text);
      }, { id: labelId, text: nextText }, { label: "edited label reaches peer" });
      const peers = await labelsOn(bob);
      const peerLabel = peers.find(entry => entry.id === labelId);
      assert.equal(peerLabel?.text, nextText, "peer stored a different label text");
      labelText = nextText;
      return { labelId, nextText, peerLabel };
    }, { requirement });

    await check(group, "label-remove-through-ui", async () => {
      const box = await labelBox(alice, labelId);
      assert.ok(box, "label disappeared before removal");
      await alice.page.locator(`.jn-label[data-id="${labelId}"]`).click({ button: "right" });
      await alice.page.locator('.jn-context-menu [data-action="remove-label"]')
        .waitFor({ state: "visible", timeout: 15000 });
      const removed = await alice.page.evaluate(id => {
        const button = document.querySelector('.jn-context-menu [data-action="remove-label"]');
        if (!button) return false;
        button.click();
        return true;
      });
      assert.equal(removed, true, "context menu did not offer remove-label");
      await waitFor(bob, id => {
        const ids = game.settings.get("fvtt-journalinator", "containerIds");
        const layout = game.journal.get(ids.shared)?.pages?.get(ids.layoutPage);
        return !Object.hasOwn(layout?.system?.labels ?? {}, id);
      }, labelId, { label: "label removed on peer" });
      const domGone = await bob.page.evaluate(id =>
        !document.querySelector(`.jn-label[data-id="${CSS.escape(id)}"]`), labelId);
      assert.equal(domGone, true, "peer still rendered the removed label");
      return { labelId, domGone };
    }, { requirement });
  }

  await check(group, "trash-and-restore-through-ui", async () => {
    await clickCard(alice, fixture.noteId);
    await alice.page.evaluate(() => { globalThis.labApp._actions.invoke("canvas.delete"); });
    await waitFor(alice, id => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      return !!game.journal.get(ids.shared)?.pages?.get(id)?.system?.deleted;
    }, fixture.noteId, { label: "note trashed" });
    await sleep(600);
    const trashed = await lab.noteState(alice, fixture.noteId);
    const peerGone = await bob.page.evaluate(id =>
      !document.querySelector(`.jn-card[data-id="${CSS.escape(id)}"]`), fixture.noteId);
    assert.ok(trashed.deleted, "stored note is not marked deleted");
    assert.equal(peerGone, true, "peer still renders the trashed card");

    await bob.page.locator(".journalinator-trash").first().click({ timeout: 10000 });
    await waitSelector(bob, `.jn-trash-row[data-note-id="${fixture.noteId}"] .jn-trash-restore`,
      { label: "trash restore row" });
    await bob.page.locator(
      `.jn-trash-row[data-note-id="${fixture.noteId}"] .jn-trash-restore`).first()
      .click({ timeout: 10000 });
    await waitFor(bob, id => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const page = game.journal.get(ids.shared)?.pages?.get(id);
      const layout = game.journal.get(ids.shared)?.pages?.get(ids.layoutPage);
      return !!page && !page.system.deleted && !!layout?.system?.cards?.[id];
    }, fixture.noteId, { label: "note restored" });
    await lab.waitForCard(alice, fixture.noteId, { marker: fixture.marker });
    await lab.waitForCard(bob, fixture.noteId, { marker: fixture.marker });
    const restored = await lab.noteState(alice, fixture.noteId);
    assert.equal(restored.body, fixture.body, "restore changed the note body");
    return { trashed, peerGone, restored };
  }, { requirement });

  await check(group, "note-appearance-through-ui-and-peer-render", async () => {
    await clickCard(alice, fixture.noteId);
    await waitFor(alice, () => {
      const bar = document.querySelector(".jn-note-controls");
      return !!bar && !bar.hidden;
    }, null, { label: "note controls visible" });
    const peerBefore = await bob.page.evaluate(id => {
      const view = globalThis.labApp._sharedCanvas().cardViews.get(id);
      const el = document.querySelector(`.jn-card[data-id="${CSS.escape(id)}"]`);
      return {
        classes: el?.className ?? null,
        requestedRendererId: view?.requestedRendererId ?? null,
        effectiveRendererId: view?.effectiveRendererId ?? null
      };
    }, fixture.noteId);
    await alice.page.locator(".jn-ap-note-type-button").first().click({ timeout: 10000 });
    await waitSelector(alice, ".jn-note-type-panel:not([hidden])", { label: "type panel" });
    const chosen = await alice.page.evaluate(() => {
      const rows = [...document.querySelectorAll(
        ".jn-note-type-panel .jn-note-type-choice:not([disabled])")];
      const row = rows.find(entry => entry.dataset.rendererId === "journalinator:profile")
        ?? rows.find(entry => !entry.classList.contains("is-selected"));
      if (!row) return null;
      const id = row.dataset.rendererId;
      row.click();
      return id;
    });
    assert.ok(chosen, "no selectable note renderer in the UI");
    await waitFor(alice, ({ id, rendererId }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const page = game.journal.get(ids.shared)?.pages?.get(id);
      return Number(page?.system?.appearance?.revision ?? 0) > 0
        && page?.system?.appearance?.values?.note?.rendererId === rendererId;
    }, { id: fixture.noteId, rendererId: chosen },
    { label: "canonical appearance stored" }).catch(() => {});
    await waitFor(bob, ({ id, rendererId }) => {
      const view = globalThis.labApp._sharedCanvas().cardViews.get(id);
      const el = document.querySelector(`.jn-card[data-id="${CSS.escape(id)}"]`);
      return !!view && !!el && (view.requestedRendererId === rendererId
        || view.effectiveRendererId === rendererId)
        && el.getClientRects().length > 0;
    }, { id: fixture.noteId, rendererId: chosen }, { label: "peer renderer update" });
    const peerAfter = await bob.page.evaluate(id => {
      const view = globalThis.labApp._sharedCanvas().cardViews.get(id);
      const el = document.querySelector(`.jn-card[data-id="${CSS.escape(id)}"]`);
      const body = el?.querySelector(".jn-note-body");
      return {
        classes: el?.className ?? null,
        requestedRendererId: view?.requestedRendererId ?? null,
        effectiveRendererId: view?.effectiveRendererId ?? null,
        text: (body?.innerText ?? body?.textContent ?? "").slice(0, 300),
        visible: !!el && el.getClientRects().length > 0
      };
    }, fixture.noteId);
    const stored = await noteRaw(alice, fixture.noteId);
    assert.equal(peerAfter.visible, true);
    assert.ok(peerAfter.text.includes(fixture.marker), "peer card lost the exact note text");
    assert.ok(peerAfter.requestedRendererId === chosen
      || peerAfter.effectiveRendererId === chosen,
    `peer renderer is ${peerAfter.requestedRendererId}/${peerAfter.effectiveRendererId}, ` +
      `expected ${chosen}`);
    assert.ok(stored.appearance, "no canonical appearance envelope was stored");
    const screenshot = await lab.artifacts.screenshot(bob.page, "appearance-peer-render");
    return { chosen, peerBefore, peerAfter, appearance: stored.appearance, screenshot };
  }, { requirement });
}

/* ------------------------------------------------------------------------------------------------
 * Scenario 6 — keyed graph through the real UI (links, route, pin, appearance)
 * ---------------------------------------------------------------------------------------------- */

async function linksOf(client, noteId) {
  return client.page.evaluate(async id => {
    const { readLinks } = await import(
      "/modules/fvtt-journalinator/scripts/board/link-store.mjs");
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const page = game.journal.get(ids.shared)?.pages?.get(id);
    return page ? readLinks(page) : [];
  }, noteId);
}

/** A run-specific empty board region, far outside notes left by earlier lab runs. */
function scenarioOrigin(lab, dx = 0, dy = 0) {
  const seed = Number.parseInt(String(lab.config.runId ?? "").slice(0, 8), 16) || Date.now();
  return {
    x: 10000 + (seed % 100000) + dx,
    y: 5000 + (Math.floor(seed / 100000) % 10000) + dy
  };
}

async function fitFixtures(client, ids) {
  await client.page.evaluate(noteIds => {
    globalThis.labApp?._sharedCanvas?.().fitNotes(noteIds);
  }, ids).catch(() => {});
  await sleep(300);
}

async function cardEdge(client, noteId, side = "right") {
  return client.page.evaluate(({ id, side }) => {
    const el = document.querySelector(`.jn-card[data-id="${CSS.escape(id)}"]`);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      // The tool projects a paper click to its nearest edge. Use an interior spot: a
      // two-pixel border click can land on the board or the edge-preview SVG instead.
      x: rect.left + rect.width * (side === "left" ? 0.25 : 0.75),
      y: rect.top + rect.height * 0.7
    };
  }, { id: noteId, side });
}

async function linkHitPoint(client, linkId) {
  return client.page.evaluate(id => {
    const hit = document.querySelector(`.jn-link-hit[data-id="${CSS.escape(id)}"]`);
    if (!hit || typeof hit.getTotalLength !== "function") return null;
    const length = hit.getTotalLength();
    if (!Number.isFinite(length) || length <= 0) return null;
    const matrix = hit.getScreenCTM();
    if (!matrix) return null;
    const candidates = [];
    for (const fraction of [0.5, 0.3, 0.7, 0.15, 0.85]) {
      const point = hit.getPointAtLength(length * fraction);
      const x = point.x * matrix.a + point.y * matrix.c + matrix.e;
      const y = point.x * matrix.b + point.y * matrix.d + matrix.f;
      const element = document.elementFromPoint(x, y);
      const target = element?.closest?.(".jn-link-hit");
      if (target?.dataset?.id === id) candidates.push({ x, y, fraction, verified: true });
    }
    const rect = hit.getBoundingClientRect();
    candidates.push({
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      fraction: null,
      verified: false
    });
    return candidates;
  }, linkId);
}

async function selectLinkViaUi(client, linkId) {
  const points = await linkHitPoint(client, linkId);
  if (!points?.length) throw new Error(`link ${linkId} has no clickable SVG hit path`);
  let clicked = false;
  for (const point of points) {
    await client.page.mouse.click(point.x, point.y);
    await sleep(200);
    const selected = await client.page.evaluate(id => {
      const canvas = globalThis.labApp?._sharedCanvas?.();
      return canvas?.selectedLinkId === id || canvas?.selectedLinkIds?.has?.(id) === true;
    }, linkId).catch(() => false);
    if (selected) {
      clicked = true;
      break;
    }
  }
  if (!clicked) {
    throw new Error(`link ${linkId} hit path could not be selected through the UI`);
  }
  await client.page.locator(".jn-floating-toolbar").waitFor({ state: "visible", timeout: 10000 });
}

async function openLinkGroup(client, group) {
  const button = client.page.locator(
    `.jn-floating-toolbar [data-group="${group}"]`).first();
  await button.waitFor({ state: "visible", timeout: 10000 });
  await button.click();
  await client.page.locator(".jn-floating-popover").waitFor({ state: "visible", timeout: 10000 });
  await sleep(150);
}

async function closeLinkSelection(client) {
  await client.page.evaluate(() => {
    globalThis.labApp?._sharedCanvas?.().selection?.closeLinkToolbar?.();
  }).catch(() => {});
  await sleep(120);
}

async function focusCanvas(client) {
  await client.page.evaluate(() => {
    const canvas = globalThis.labApp?._sharedCanvas?.();
    canvas?.root?.focus?.({ preventScroll: true });
  });
}

async function cardAnchors(client, noteId) {
  return client.page.evaluate(id => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const layout = game.journal.get(ids.shared)?.pages?.get(ids.layoutPage);
    return layout?.system?.cards?.[id]?.anchors ?? null;
  }, noteId);
}

async function pinScreenPoint(client, noteId, anchorKind = "minor", pinRef = null) {
  return client.page.evaluate(({ id, kind, ref }) => {
    const pins = [...document.querySelectorAll(".jn-pin[data-pin-ref]")]
      .filter(pin => pin.dataset.noteId === id);
    const pin = (ref ? pins.find(entry => entry.dataset.pinRef === ref) : null)
      ?? pins.find(entry => entry.dataset.anchorKind === kind) ?? pins.at(-1) ?? null;
    if (!pin) return null;
    const rect = pin.getBoundingClientRect();
    return {
      ref: pin.dataset.pinRef,
      anchorId: pin.dataset.anchorId,
      styleKey: pin.dataset.pinStyleKey ?? null,
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      width: rect.width,
      height: rect.height
    };
  }, { id: noteId, kind: anchorKind, ref: pinRef });
}

async function scenarioGraphUi(lab, check) {
  const group = "graphui";
  const requirement = "L1-graph";
  const alice = await lab.join("Lab Alice", { app: true });
  const bob = await lab.join("Lab Bob", { app: true });
  await ensureNoGM(lab, alice);
  await ensureNoGM(lab, bob);
  await ensureDirect(lab);
  const origin = scenarioOrigin(lab);
  const source = await lab.createNote(alice, "graph-source", { x: origin.x, y: origin.y });
  const target = await lab.createNote(alice, "graph-target", { x: origin.x + 650, y: origin.y });
  const third = await lab.createNote(alice, "graph-third", { x: origin.x + 330, y: origin.y + 620 });
  await lab.waitForCard(alice, source.noteId, { marker: source.marker });
  await lab.waitForCard(alice, target.noteId, { marker: target.marker });
  await lab.waitForCard(alice, third.noteId, { marker: third.marker });
  await lab.waitForCard(bob, target.noteId, { marker: target.marker });
  // Prior runs leave notes across the shared board. Zoom onto this run's isolated fixtures so
  // edge clicks and link hit paths cannot land on an older overlapping card.
  const graphIds = [source.noteId, target.noteId, third.noteId];
  await fitFixtures(alice, graphIds);
  await fitFixtures(bob, graphIds);

  let linkId = null;
  let graphUiBlocked = null;
  await check(group, "link-create-through-ui-and-peer-render", async () => {
    await alice.page.evaluate(() => { globalThis.labApp._actions.invoke("link.toggle"); });
    await sleep(400);
    const diag = await alice.page.evaluate(() => {
      const canvas = globalThis.labApp?._sharedCanvas?.();
      return {
        placingLink: canvas?.root?.dataset?.placingLink === "true",
        linkPlacement: !!canvas?.linkPlacement,
        readOnly: canvas?.readOnly ?? null,
        penInert: document.querySelector(".journalinator-pen-menu")?.hasAttribute("inert") ?? null,
        penDisabled: document.querySelector(".journalinator-pen-menu summary")?.hasAttribute("inert") ?? null,
        directWrite: game.settings.get("fvtt-journalinator", "sharedWriteMode")
      };
    });
    if (!diag.placingLink) {
      graphUiBlocked = diag;
      return diag;
    }
    const start = await cardEdge(alice, source.noteId, "right");
    const end = await cardEdge(alice, target.noteId, "left");
    assert.ok(start && end, "source/target card edge is not visible");
    await alice.page.mouse.click(start.x, start.y);
    await sleep(180);
    await alice.page.mouse.click(end.x, end.y);
    await waitFor(alice, async ({ sourceId, targetId }) => {
      const { readLinks } = await import(
        "/modules/fvtt-journalinator/scripts/board/link-store.mjs");
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const page = game.journal.get(ids.shared)?.pages?.get(sourceId);
      return !!page && readLinks(page).some(link => link.targetId === targetId);
    }, { sourceId: source.noteId, targetId: target.noteId },
    { label: "selected cards linked in storage" });
    const links = await linksOf(alice, source.noteId);
    const link = links.find(entry => entry.targetId === target.noteId);
    assert.ok(link?.id,
      `the UI did not create a link between the selected cards; source=${source.noteId} `
      + `target=${target.noteId} links=${JSON.stringify(links)}`);
    linkId = link.id;
    await waitFor(bob, id => !!document.querySelector(
      `.jn-links g[data-id="${CSS.escape(id)}"]`), linkId, { label: "peer link render" });
    const peer = await bob.page.evaluate(id => {
      const group = document.querySelector(`.jn-links g[data-id="${CSS.escape(id)}"]`);
      return {
        present: !!group,
        visible: !!group && group.getClientRects().length > 0,
        html: group?.outerHTML?.slice(0, 500) ?? null
      };
    }, linkId);
    assert.equal(peer.present && peer.visible, true);
    const screenshot = await lab.artifacts.screenshot(bob.page, "link-peer-render");
    return { link, peer, screenshot };
  }, {
    requirement,
    blockedWhen: details => details && details.placingLink === false
      ? { reason: "the shared link tool is not available in direct mode" }
      : null
  });

  if (!linkId) {
    for (const name of ["link-edit-through-ui-and-peer", "link-appearance-through-ui",
      "route-note-through-direct-ui-capability", "pin-create-and-appearance-through-ui",
      "link-delete-through-ui"]) {
      check.blocked(group, name, { graphUiBlocked }, {
        requirement,
        reason: graphUiBlocked
          ? "dependent on the shared link tool, which is disabled in direct mode"
          : "link creation did not produce a link id"
      });
    }
    // Capability fallback: prove the direct handlers themselves are reachable even when the
    // shared toolbar is still gated. This is an API check, not a UI pass.
    await check(group, "direct-link-handler-capability", async () => {
      const created = await alice.page.evaluate(async ({ sourceId, targetId }) =>
        globalThis.jn.requestEditReply({
          type: "createLink", sourceId, targetId
        }, { timeoutMs: 20000 }), { sourceId: source.noteId, targetId: target.noteId });
      assert.notEqual(created, false, "direct createLink was refused");
      await sleep(400);
      const links = await linksOf(alice, source.noteId);
      const link = links.find(entry => entry.targetId === target.noteId) ?? null;
      assert.ok(link?.id, "direct createLink produced no keyed link");
      const updated = await alice.page.evaluate(async ({ noteId, linkId }) =>
        globalThis.jn.requestEditReply({
          type: "updateLink", noteId, linkId, fields: { thickness: 8.6 }
        }, { timeoutMs: 20000 }), { noteId: source.noteId, linkId: link.id });
      assert.notEqual(updated, false, "direct updateLink was refused");
      const deleted = await alice.page.evaluate(async ({ noteId, linkId }) =>
        globalThis.jn.requestEditReply({
          type: "deleteLink", noteId, linkId
        }, { timeoutMs: 20000 }), { noteId: source.noteId, linkId: link.id });
      assert.notEqual(deleted, false, "direct deleteLink was refused");
      return { created, linkId: link.id, updated, deleted };
    }, { requirement, kind: "api-fallback" });
    return;
  }

  if (linkId) {
    await check(group, "link-edit-through-ui-and-peer", async () => {
      await selectLinkViaUi(alice, linkId);
      await openLinkGroup(alice, "thread");
      const before = (await linksOf(alice, source.noteId)).find(link => link.id === linkId);
      const next = 9.4;
      await alice.page.evaluate(value => {
        const input = document.querySelector(".jn-floating-popover .jn-ft-thickness");
        if (!input) return;
        input.value = String(value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }, next);
      await waitFor(bob, ({ noteId, id, value }) => {
        const canvas = globalThis.labApp?._sharedCanvas?.();
        const link = canvas?.linksById?.get(id);
        const thickness = link?.appearance?.values?.link?.thickness ?? link?.thickness;
        return !!link && Math.abs(Number(thickness ?? -1) - value) < 0.01;
      }, { noteId: source.noteId, id: linkId, value: next },
      { label: "peer link thickness edit" });
      const after = (await linksOf(bob, source.noteId)).find(link => link.id === linkId);
      const afterThickness = after?.appearance?.values?.link?.thickness ?? after?.thickness;
      assert.ok(Math.abs(Number(afterThickness) - next) < 0.01,
        `stored peer thickness ${afterThickness} != ${next}`);
      await closeLinkSelection(alice);
      return { before, after };
    }, { requirement });

    await check(group, "link-appearance-through-ui", async () => {
      await selectLinkViaUi(alice, linkId);
      await openLinkGroup(alice, "material");
      const chosen = await alice.page.evaluate(() => {
        const inputs = [...document.querySelectorAll(
          '.jn-floating-popover input[name="jn-ft-link-material"]')];
        const input = inputs.find(entry => !entry.checked) ?? inputs[0];
        if (!input) return null;
        input.checked = true;
        input.dispatchEvent(new Event("change", { bubbles: true }));
        return input.value;
      });
      assert.ok(chosen, "link material UI exposed no material choices");
      await waitFor(bob, ({ id, material }) => {
        const canvas = globalThis.labApp?._sharedCanvas?.();
        const link = canvas?.linksById?.get(id);
        return link?.appearance?.values?.link?.materialId === material
          || link?.materialId === material;
      }, { id: linkId, material: chosen }, { label: "peer link material" });
      const peer = await bob.page.evaluate(id => {
        const group = document.querySelector(`.jn-links g[data-id="${CSS.escape(id)}"]`);
        return {
          present: !!group && group.getClientRects().length > 0,
          html: group?.outerHTML?.slice(0, 800) ?? null
        };
      }, linkId);
      assert.equal(peer.present, true);
      await closeLinkSelection(alice);
      return { chosen, peer };
    }, { requirement });

    await check(group, "route-note-through-direct-ui-capability", async () => {
      const reply = await alice.page.evaluate(async ({ sourceId, linkId, noteId }) =>
        globalThis.jn.requestEditReply({
          type: "routeNoteOnLink", sourceId, linkId, noteId, mode: "route"
        }, { timeoutMs: 20000 }), {
        sourceId: source.noteId, linkId, noteId: third.noteId
      });
      assert.notEqual(reply, false, "routeNoteOnLink was refused");
      await waitFor(bob, ({ noteId, id, routeId }) => {
        const canvas = globalThis.labApp?._sharedCanvas?.();
        const link = canvas?.linksById?.get(id);
        return !!link && (link.routeAnchors ?? []).some(entry => entry?.noteId === routeId);
      }, { noteId: source.noteId, id: linkId, routeId: third.noteId },
      { label: "peer route waypoint" });
      const link = (await linksOf(bob, source.noteId)).find(entry => entry.id === linkId);
      assert.ok((link?.routeAnchors ?? []).some(entry => entry.noteId === third.noteId));
      const detached = await alice.page.evaluate(async ({ sourceId, linkId, noteId }) =>
        globalThis.jn.requestEditReply({
          type: "detachRouteNote", sourceId, linkId, noteId
        }, { timeoutMs: 20000 }), {
        sourceId: source.noteId, linkId, noteId: third.noteId
      });
      assert.notEqual(detached, false, "detachRouteNote was refused");
      return { reply, link, detached };
    }, { requirement });

    await check(group, "pin-create-and-appearance-through-ui", async () => {
      const beforePins = await alice.page.evaluate(() => {
        const ids = game.settings.get("fvtt-journalinator", "containerIds");
        const layout = game.journal.get(ids.shared)?.pages?.get(ids.layoutPage);
        return Object.keys(layout?.system?.pins ?? {});
      });
      await alice.page.evaluate(() => { globalThis.labApp._actions.invoke("pin.toggle"); });
      const boardPoint = await alice.page.evaluate(id => {
        const card = document.querySelector(`.jn-card[data-id="${CSS.escape(id)}"]`);
        const rect = card?.getBoundingClientRect();
        return rect ? { x: rect.left - 70, y: rect.top + rect.height * 0.65 } : null;
      }, third.noteId);
      assert.ok(boardPoint, "third card is not visible for loose pin placement");
      await alice.page.mouse.click(boardPoint.x, boardPoint.y);
      await waitFor(alice, prior => {
        const ids = game.settings.get("fvtt-journalinator", "containerIds");
        const layout = game.journal.get(ids.shared)?.pages?.get(ids.layoutPage);
        return Object.entries(layout?.system?.pins ?? {}).some(([pinId, pin]) =>
          !prior.includes(pinId) && !pin?.noteId);
      }, beforePins, { label: "loose board pin created" });
      await alice.page.evaluate(() => { globalThis.labApp._actions.invoke("pin.toggle"); });
      await sleep(300);
      const newPinId = await alice.page.evaluate(prior => {
        const ids = game.settings.get("fvtt-journalinator", "containerIds");
        const layout = game.journal.get(ids.shared)?.pages?.get(ids.layoutPage);
        return Object.entries(layout?.system?.pins ?? {}).find(([pinId, pin]) =>
          !prior.includes(pinId) && !pin?.noteId)?.[0] ?? null;
      }, beforePins);
      const point = await pinScreenPoint(alice, "", "minor", `p:${newPinId}`);
      assert.equal(point?.ref, `p:${newPinId}`, "new board pin has no DOM element");
      assert.ok(point?.ref, "created pin has no DOM element");
      const beforeStyle = point.styleKey;
      await alice.page.mouse.click(point.x, point.y, { button: "right" });
      await waitSelector(alice, ".jn-pin-menu", { label: "pin appearance popover" });
      const chosen = await alice.page.evaluate(() => {
        const tiles = [...document.querySelectorAll(
          ".jn-pin-style-grid .jn-pin-style-option:not(.jn-pin-style-selected)")];
        const tile = tiles.find(entry => entry.dataset.definitionId?.endsWith("pin-brass"))
          ?? tiles[0] ?? null;
        if (!tile) return null;
        tile.click();
        return tile.dataset.definitionId;
      });
      if (!chosen) {
        check.blocked(group, "pin-appearance-through-ui",
          { reason: "pin style tiles are not exposed" }, {
            requirement, reason: "pin appearance selector not exposed"
          });
        return { point };
      }
      await waitFor(bob, ({ ref, definitionId }) => {
        const pin = document.querySelector(
          `.jn-pin[data-pin-ref="${CSS.escape(ref)}"]`);
        return !!pin && pin.dataset.pinDefinitionId === definitionId;
      }, { ref: point.ref, definitionId: chosen }, { label: "peer pin appearance update" });
      const peerPin = await bob.page.evaluate(ref => {
        const pin = document.querySelector(`.jn-pin[data-pin-ref="${CSS.escape(ref)}"]`);
        return {
          present: !!pin,
          visible: !!pin && pin.getClientRects().length > 0,
          definitionId: pin?.dataset.pinDefinitionId ?? null,
          className: pin?.className ?? null
        };
      }, point.ref);
      assert.equal(peerPin.present, true);
      assert.equal(peerPin.definitionId, chosen,
        "peer pin rendered a different appearance definition");
      const peerStored = await bob.page.evaluate(pinId => {
        const ids = game.settings.get("fvtt-journalinator", "containerIds");
        const layout = game.journal.get(ids.shared)?.pages?.get(ids.layoutPage);
        return layout?.system?.pins?.[pinId]?.appearance?.values?.pin?.definitionId ?? null;
      }, newPinId);
      assert.equal(peerStored, chosen, "peer stored a different pin appearance definition");
      const screenshot = await lab.artifacts.screenshot(bob.page, "pin-peer-appearance");
      return { point, beforeStyle, chosen, peerPin, peerStored, screenshot };
    }, { requirement });

    await check(group, "link-delete-through-ui", async () => {
      await selectLinkViaUi(alice, linkId);
      const button = alice.page.locator(".jn-floating-toolbar .jn-ft-btn-delete").first();
      await button.waitFor({ state: "visible", timeout: 10000 });
      await button.click();
      await waitFor(alice, id => {
        const canvas = globalThis.labApp?._sharedCanvas?.();
        return !canvas?.linksById?.has?.(id);
      }, linkId, { label: "link deleted locally" });
      await waitFor(bob, id => !document.querySelector(
        `.jn-links g[data-id="${CSS.escape(id)}"]`), linkId, { label: "peer link removal" });
      return { linkId };
    }, { requirement });
  }
}

/* ------------------------------------------------------------------------------------------------
 * Scenario 7 — direct undo/redo through the toolbar and keyboard
 * ---------------------------------------------------------------------------------------------- */

async function clearHistory(client) {
  return client.page.evaluate(async () => {
    const { clearDirectHistory } = await import(
      "/modules/fvtt-journalinator/scripts/direct-history.mjs");
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    clearDirectHistory({
      userId: game.user.id,
      shared: game.journal.get(ids.shared)
    });
  });
}

async function historyState(client) {
  return client.page.evaluate(async () => {
    const { directHistoryState } = await import(
      "/modules/fvtt-journalinator/scripts/direct-history.mjs");
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    return directHistoryState({
      userId: game.user.id,
      shared: game.journal.get(ids.shared)
    });
  });
}

async function clickUndoToolbar(client) {
  await client.page.locator(".jn-canvas-undo").first().click({ timeout: 10000 });
  await sleep(500);
}

async function clickRedoToolbar(client) {
  await client.page.locator(".jn-canvas-redo").first().click({ timeout: 10000 });
  await sleep(500);
}

async function keyboardUndo(client) {
  await focusCanvas(client);
  await client.page.keyboard.press("Control+z");
  await sleep(600);
}

async function keyboardRedo(client) {
  await focusCanvas(client);
  await client.page.keyboard.press("Control+Shift+z");
  await sleep(600);
}

async function scenarioUndos(lab, check) {
  const group = "undos";
  const requirement = "L1-undo";
  const alice = await lab.join("Lab Alice", { app: true });
  const bob = await lab.join("Lab Bob", { app: true });
  await ensureNoGM(lab, alice);
  await ensureNoGM(lab, bob);
  await ensureDirect(lab);
  const origin = scenarioOrigin(lab, 2600);
  const a = await lab.createNote(alice, "undo-a", { x: origin.x, y: origin.y });
  const b = await lab.createNote(alice, "undo-b", { x: origin.x + 330, y: origin.y + 550 });
  const c = await lab.createNote(alice, "undo-c", { x: origin.x + 650, y: origin.y });
  for (const fixture of [a, b, c]) {
    await lab.waitForGeometry(alice, fixture.noteId, fixture.x, fixture.y);
    await lab.waitForGeometry(bob, fixture.noteId, fixture.x, fixture.y);
  }
  await fitFixtures(alice, [a.noteId, b.noteId, c.noteId]);
  await fitFixtures(bob, [a.noteId, b.noteId, c.noteId]);

  await check(group, "move-undo-redo-toolbar-and-keyboard", async () => {
    await clearHistory(alice);
    const original = { x: a.x, y: a.y };
    const moved = { x: a.x + 160, y: a.y - 140 };
    await lab.moveCard(alice, a.noteId, moved.x, moved.y);
    await lab.waitForGeometry(alice, a.noteId, moved.x, moved.y);
    const stateAfterMove = await historyState(alice);
    assert.equal(stateAfterMove.canUndo, true, "move did not create an undo step");
    await clickUndoToolbar(alice);
    await lab.waitForGeometry(alice, a.noteId, original.x, original.y);
    await lab.waitForGeometry(bob, a.noteId, original.x, original.y);
    await clickRedoToolbar(alice);
    await lab.waitForGeometry(alice, a.noteId, moved.x, moved.y);
    await lab.waitForGeometry(bob, a.noteId, moved.x, moved.y);
    await keyboardUndo(alice);
    await lab.waitForGeometry(alice, a.noteId, original.x, original.y);
    await keyboardRedo(alice);
    await lab.waitForGeometry(alice, a.noteId, moved.x, moved.y);
    const final = await lab.noteState(alice, a.noteId);
    return {
      stateAfterMove, final: final.card,
      toolbar: "undo/redo clicked", keyboard: "Control+z / Control+Shift+z"
    };
  }, { requirement });

  await check(group, "undo-refuses-after-peer-conflict", async () => {
    await clearHistory(alice);
    const aliceTarget = { x: b.x - 90, y: b.y - 80 };
    const bobTarget = { x: b.x + 260, y: b.y - 80 };
    await lab.moveCard(alice, b.noteId, aliceTarget.x, aliceTarget.y);
    await lab.waitForGeometry(alice, b.noteId, aliceTarget.x, aliceTarget.y);
    await lab.moveCard(bob, b.noteId, bobTarget.x, bobTarget.y);
    await lab.waitForGeometry(alice, b.noteId, bobTarget.x, bobTarget.y);
    const before = await lab.noteState(alice, b.noteId);
    const undoState = await historyState(alice);
    assert.equal(undoState.canUndo, true, "conflicting move left no undo step to refuse");
    await clickUndoToolbar(alice);
    await sleep(700);
    const after = await lab.noteState(alice, b.noteId);
    const peer = await lab.noteState(bob, b.noteId);
    assert.ok(Math.abs(after.card.x - bobTarget.x) < 0.51
      && Math.abs(after.card.y - bobTarget.y) < 0.51,
    `undo overwrote the peer change: ${after.card.x},${after.card.y}`);
    assert.ok(Math.abs(peer.card.x - bobTarget.x) < 0.51);
    const afterState = await historyState(alice);
    assert.equal(afterState.canUndo, true,
      "a refused stale undo removed the step from the local stack");
    return { before, after, peer, undoState, afterState };
  }, { requirement });

  await check(group, "link-delete-undo-preserves-unrelated-peer-change", async () => {
    const linksBefore = await linksOf(alice, a.noteId);
    let linkId = linksBefore[0]?.id ?? null;
    if (!linkId) {
      const reply = await alice.page.evaluate(async ({ sourceId, targetId }) =>
        globalThis.jn.requestEditReply({
          type: "createLink", sourceId, targetId
        }, { timeoutMs: 20000 }), { sourceId: a.noteId, targetId: c.noteId });
      assert.notEqual(reply, false, "createLink setup was refused");
      await sleep(400);
      linkId = (await linksOf(alice, a.noteId))[0]?.id ?? null;
    }
    assert.ok(linkId, "no link is available for the undo test");
    await clearHistory(alice);
    await selectLinkViaUi(alice, linkId);
    await alice.page.locator(".jn-floating-toolbar .jn-ft-btn-delete").first().click();
    await waitFor(alice, id => !(globalThis.labApp?._sharedCanvas?.().linksById?.has?.(id)),
      linkId, { label: "link deleted for undo" });
    const peerMove = { x: c.x + 120, y: c.y + 90 };
    await lab.moveCard(bob, c.noteId, peerMove.x, peerMove.y);
    await lab.waitForGeometry(alice, c.noteId, peerMove.x, peerMove.y);
    await keyboardUndo(alice);
    await waitFor(alice, id => !!globalThis.labApp?._sharedCanvas?.().linksById?.has?.(id),
      linkId, { label: "link restored by undo" });
    await waitFor(bob, id => !!document.querySelector(
      `.jn-links g[data-id="${CSS.escape(id)}"]`), linkId,
    { label: "restored link on peer" });
    const peerCard = await lab.noteState(alice, c.noteId);
    assert.ok(Math.abs(peerCard.card.x - peerMove.x) < 0.51,
      "undoing the link delete moved an unrelated peer card");
    await keyboardRedo(alice);
    await waitFor(alice, id => !(globalThis.labApp?._sharedCanvas?.().linksById?.has?.(id)),
      linkId, { label: "link deleted again by redo" });
    return { linkId, peerMove, peerCard: peerCard.card };
  }, { requirement });
}

/* ------------------------------------------------------------------------------------------------
 * Scenario 8 — real-browser timing and stored bytes
 * ---------------------------------------------------------------------------------------------- */

function elapsedMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function scenarioPerf(lab, check) {
  const group = "perf";
  const requirement = "L1-perf";
  const alice = await lab.join("Lab Alice", { app: true });
  const bob = await lab.join("Lab Bob", { app: true });
  await ensureNoGM(lab, alice);
  await ensureNoGM(lab, bob);
  await ensureDirect(lab);
  const fixture = await lab.createNote(alice, "perf-note", { x: 1400, y: 320 });
  await lab.waitForCard(bob, fixture.noteId, { marker: fixture.marker });

  await check(group, "app-open-and-first-render", async () => {
    const samples = [];
    for (let index = 0; index < 3; index++) {
      await alice.page.evaluate(async () => {
        try { await globalThis.labApp?.close?.({ reason: "lab-perf" }); } catch {}
      });
      await sleep(250);
      const start = process.hrtime.bigint();
      await lab.openApp(alice);
      const ms = elapsedMs(start);
      assert.ok(ms > 0 && ms < 30000, `app open/render ${ms.toFixed(1)} ms`);
      samples.push(Number(ms.toFixed(1)));
    }
    return { ms: median(samples), samples, fixedHarnessDelayMs: 500 };
  }, { requirement });

  await check(group, "save-round-trip", async () => {
    const samples = [];
    for (let index = 0; index < 3; index++) {
      const session = await tabSessionId(alice);
      const grant = await beginEdit(alice, fixture.noteId, session);
      assert.equal(grant.type, "noteEditGranted");
      const body = `# ${fixture.marker}\n\nPerf save ${randomId(3)}`;
      const start = process.hrtime.bigint();
      const result = await alice.page.evaluate(async payload => {
        const browserStart = performance.now();
        const ack = await globalThis.jn.requestEditReply({
          type: "saveNoteBody", noteId: payload.noteId, lease: payload.lease,
          sequence: 1, baseRevision: payload.revision, body: payload.body,
          geometry: null, eventIds: []
        }, { timeoutMs: 30000 });
        return { ack, browserMs: performance.now() - browserStart };
      }, { noteId: fixture.noteId, lease: grant.lease, revision: grant.revision, body });
      const ms = elapsedMs(start);
      assert.equal(result.ack.type, "noteSaveAck");
      samples.push({ hostMs: Number(ms.toFixed(1)),
        browserMs: Number(result.browserMs.toFixed(1)), revision: result.ack.revision });
      await endEdit(alice, fixture.noteId, grant.lease).catch(() => {});
    }
    return { ms: median(samples.map(sample => sample.hostMs)), samples,
      settleWindowIncluded: true, settleWindowMs: 600,
      typingLatencyMeasured: false };
  }, { requirement });

  await check(group, "move-to-peer-render", async () => {
    const samples = [];
    for (let index = 0; index < 3; index++) {
      const before = await lab.noteState(bob, fixture.noteId);
      const x = 1470 + index * 35;
      const y = 400 + index * 20;
      const start = process.hrtime.bigint();
      const moved = await lab.moveCard(alice, fixture.noteId, x, y);
      const ackMs = elapsedMs(start);
      await lab.waitForGeometry(bob, fixture.noteId, x, y);
      await lab.waitForCard(bob, fixture.noteId, { marker: fixture.marker });
      const ms = elapsedMs(start);
      const after = await lab.noteState(bob, fixture.noteId);
      assert.notEqual(moved.reply, false);
      assert.equal(after.card.x, x);
      samples.push({ hostMs: Number(ms.toFixed(1)), ackMs: Number(ackMs.toFixed(1)),
        peerAfterAckMs: Number((ms - ackMs).toFixed(1)),
        worldDeltaX: x - before.card.x, worldDeltaY: y - before.card.y,
        moduleEmits: moved.emits.length });
    }
    return { ms: median(samples.map(sample => sample.hostMs)), samples };
  }, { requirement });

  await check(group, "stored-note-bytes", async () => {
    const bytes = await alice.page.evaluate(id => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const page = game.journal.get(ids.shared)?.pages?.get(id);
      const json = JSON.stringify(page?.system ?? {});
      const encoded = new TextEncoder().encode(json);
      return {
        systemBytes: encoded.byteLength,
        bodyBytes: new TextEncoder().encode(String(page?.system?.body ?? "")).byteLength,
        claimCount: Object.keys(page?.system?.saveClaims ?? {}).length,
        linkCount: Object.keys(page?.system?.linkMap ?? {}).length
      };
    }, fixture.noteId);
    assert.ok(bytes.systemBytes > 0);
    return bytes;
  }, { requirement });

  await check(group, "profile-open-and-save-path", async () => {
    await alice.page.evaluate(async () => {
      const { default: Canvas } = await import(
        "/modules/fvtt-journalinator/scripts/app/canvas.mjs");
      const { default: App } = await import(
        "/modules/fvtt-journalinator/scripts/app/journal-app.mjs");
      const data = globalThis.labPerfProfile = { calls: {} };
      const wrap = (owner, key, label) => {
        const original = owner[key];
        owner[key] = function (...args) {
          const started = performance.now();
          if (label === "canvasUpdate") {
            data.updateStacks ??= [];
            data.updateStacks.push(new Error().stack?.split("\n").slice(1, 7).join("\n"));
          }
          const finish = () => {
            const row = data.calls[label] ?? { count: 0, ms: 0 };
            row.count++;
            row.ms += performance.now() - started;
            data.calls[label] = row;
          };
          const result = original.apply(this, args);
          if (result?.then) return result.finally(finish);
          finish();
          return result;
        };
        data[`restore_${label}`] = () => { owner[key] = original; };
      };
      wrap(Canvas.prototype, "update", "canvasUpdate");
      wrap(Canvas.prototype, "refreshGeometry", "refreshGeometry");
      wrap(App.prototype, "_renderHTML", "renderHTML");
      wrap(App.prototype, "_prepareContext", "prepareContext");
    });
    await alice.page.evaluate(async () => {
      await globalThis.labApp?.close?.({ reason: "lab-profile" });
    });
    await lab.openApp(alice);
    const open = await alice.page.evaluate(() => {
      const data = globalThis.labPerfProfile;
      const calls = structuredClone(data.calls);
      data.calls = {};
      data.updateStacks = [];
      return calls;
    });
    const installCardTimers = async client => client.page.evaluate(id => {
      const canvas = labApp._sharedCanvas();
      const data = globalThis.labPerfProfile ?? (globalThis.labPerfProfile = { calls: {} });
      const originalUpdate = canvas.update;
      const originalRefresh = canvas.refreshNote;
      const originalCard = canvas.cards.renderCard;
      const originalKey = canvas.cards.cardRenderKey;
      const count = (name, started) => {
        const row = data.calls[name] ?? { count: 0, ms: 0 };
        row.count++;
        row.ms += performance.now() - started;
        data.calls[name] = row;
      };
      canvas.update = function (...args) { const t = performance.now();
        const result = originalUpdate.apply(this, args); count("canvasUpdateInstance", t); return result; };
      canvas.refreshNote = function (...args) { const t = performance.now();
        const result = originalRefresh.apply(this, args); count("refreshNote", t); return result; };
      canvas.cards.renderCard = function (...args) { const t = performance.now();
        const result = originalCard.apply(this, args); count("renderCard", t); return result; };
      canvas.cards.cardRenderKey = function (...args) { const t = performance.now();
        const result = originalKey.apply(this, args); count("cardRenderKey", t); return result; };
      data.pageChanges = [];
      data.entryChanges = [];
      const hook = Hooks.on("updateJournalEntryPage", (page, changes) => {
        if (page.id === id) data.pageChanges.push({
          top: Object.keys(changes ?? {}), system: Object.keys(changes?.system ?? {})
        });
      });
      const entryHook = Hooks.on("updateJournalEntry", (entry, changes) => {
        if (entry.id === game.settings.get("fvtt-journalinator", "containerIds").shared) {
          data.entryChanges.push(Object.keys(changes ?? {}));
        }
      });
      data.restoreCard = () => { canvas.update = originalUpdate;
        canvas.refreshNote = originalRefresh; canvas.cards.renderCard = originalCard;
        canvas.cards.cardRenderKey = originalKey; Hooks.off("updateJournalEntryPage", hook);
        Hooks.off("updateJournalEntry", entryHook); };
      data.calls = {};
    }, fixture.noteId);
    await installCardTimers(alice);
    await installCardTimers(bob);
    const session = await tabSessionId(alice);
    const grant = await beginEdit(alice, fixture.noteId, session);
    assert.equal(grant.type, "noteEditGranted");
    const body = `# ${fixture.marker}\n\nProfile save ${randomId(3)}`;
    const started = process.hrtime.bigint();
    const ack = await saveBody(alice, { noteId: fixture.noteId,
      lease: grant.lease, sequence: 1, baseRevision: grant.revision, body });
    const hostMs = elapsedMs(started);
    assert.equal(ack.type, "noteSaveAck");
    await endEdit(alice, fixture.noteId, grant.lease);
    const collect = async client => client.page.evaluate(() => {
      const data = globalThis.labPerfProfile;
      const value = { calls: data.calls, pageChanges: data.pageChanges,
        entryChanges: data.entryChanges, updateStacks: data.updateStacks };
      data.restoreCard?.();
      for (const [key, fn] of Object.entries(data)) {
        if (key.startsWith("restore_") && typeof fn === "function") fn();
      }
      return value;
    });
    return { open, save: { hostMs: Number(hostMs.toFixed(1)),
      alice: await collect(alice), bob: await collect(bob) } };
  }, { requirement });

  await check(group, "save-network-and-gm-work", async () => {
    const watch = async client => {
      const session = await client.page.context().newCDPSession(client.page);
      const frames = { sent: 0, received: 0, sentBytes: 0, receivedBytes: 0 };
      await session.send("Network.enable");
      for (const [event, direction] of [["Network.webSocketFrameSent", "sent"],
        ["Network.webSocketFrameReceived", "received"]]) {
        session.on(event, ({ response }) => {
          frames[direction]++;
          frames[`${direction}Bytes`] += new TextEncoder().encode(
            response?.payloadData ?? "").byteLength;
        });
      }
      return { session, frames };
    };
    const [a, b] = await Promise.all([watch(alice), watch(bob)]);
    try {
      const editSession = await tabSessionId(alice);
      const grant = await beginEdit(alice, fixture.noteId, editSession);
      assert.equal(grant.type, "noteEditGranted");
      const body = `# ${fixture.marker}\n\nNetwork save ${randomId(3)}`;
      const ack = await saveBody(alice, { noteId: fixture.noteId,
        lease: grant.lease, sequence: 1, baseRevision: grant.revision, body });
      assert.equal(ack.type, "noteSaveAck");
      await bob.page.waitForFunction(({ id, body }) => {
        const ids = game.settings.get("fvtt-journalinator", "containerIds");
        return game.journal.get(ids.shared)?.pages?.get(id)?.system?.body === body;
      }, { id: fixture.noteId, body }, { timeout: 20000 });
      await endEdit(alice, fixture.noteId, grant.lease);
      const activeGM = await alice.page.evaluate(() => game.users.activeGM?.id ?? null);
      assert.equal(activeGM, null);
      return { alice: a.frames, bob: b.frames, activeGM,
        scope: "all Foundry WebSocket frames during grant, save and end-edit" };
    } finally {
      await Promise.all([a.session.detach(), b.session.detach()]);
    }
  }, { requirement });
}

/* ------------------------------------------------------------------------------------------------
 * Scenario 9 — GM flaps during active editing
 * ---------------------------------------------------------------------------------------------- */

async function scenarioGmFlap(lab, check) {
  const group = "gmflap";
  const requirement = "L1-gmflap";
  const alice = await lab.join("Lab Alice", { app: true });
  await ensureNoGM(lab, alice);
  await ensureDirect(lab);
  const fixture = await lab.createNote(alice, "gmflap-note", { x: 1100, y: 340 });
  await lab.waitForCard(alice, fixture.noteId, { marker: fixture.marker });

  const gm = await lab.join("Gamemaster");
  await gm.page.waitForFunction(() => !!game.users.activeGM, null, { timeout: 20000 });
  const session = await tabSessionId(alice);
  const grant = await beginEdit(alice, fixture.noteId, session);
  assert.equal(grant.type, "noteEditGranted");

  await check(group, "save-during-gm-presence-stays-direct", async () => {
    const body = `# ${fixture.marker}\n\nGM present ${randomId(3)}`;
    const replies = [];
    await alice.page.evaluate(() => { globalThis.labEmits.length = 0; });
    const ack = await saveBody(alice, {
      noteId: fixture.noteId, lease: grant.lease, sequence: 1,
      baseRevision: grant.revision, body, requestId: `gf-a-${randomId(4)}`
    });
    replies.push(ack);
    const emits = await alice.page.evaluate(() => globalThis.labEmits.slice());
    const relayed = emits.filter(entry =>
      ["saveNoteBody", "noteSaveAck", "createNote", "moveCard"].includes(entry.type));
    assert.equal(ack.type, "noteSaveAck");
    assert.deepEqual(relayed, [], "a direct save resumed GM relay routing");
    return { ack, emits, relayed };
  }, { requirement });

  await check(group, "gm-disconnect-mid-save-does-not-lose-the-write", async () => {
    const body = `# ${fixture.marker}\n\nGM left mid-save ${randomId(3)}`;
    await alice.page.evaluate(() => { globalThis.labEmits.length = 0; });
    const savePromise = saveBody(alice, {
      noteId: fixture.noteId, lease: grant.lease, sequence: 2,
      baseRevision: grant.revision + 1, body, requestId: `gf-b-${randomId(4)}`
    });
    await sleep(120);
    await closeGM(lab, "Gamemaster");
    const ack = await savePromise;
    await ensureNoGM(lab, alice);
    await waitFor(alice, ({ id, body }) => {
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      return game.journal.get(ids.shared)?.pages?.get(id)?.system?.body === body;
    }, { id: fixture.noteId, body },
    { label: "mid-disconnect body persisted" }).catch(() => {});
    const persisted = await noteRaw(alice, fixture.noteId);
    assert.equal(persisted?.body, body, "mid-disconnect save did not persist");
    const emits = await alice.page.evaluate(() => globalThis.labEmits.slice());
    assert.equal(ack.type, "noteSaveAck", `save was ${ack?.type}/${ack?.reason}`);
    lab.fixtures.gmflapNote = { ...fixture, body, ack };
    return { ack, emits };
  }, { requirement });

  await check(group, "gm-reconnect-and-leave-keeps-direct-writes", async () => {
    const gm2 = await lab.join("Gamemaster");
    await gm2.page.waitForFunction(() => !!game.users.activeGM, null, { timeout: 20000 });
    await sleep(1200);
    const reconnected = await lab.state(alice);
    assert.equal(reconnected.mode, "direct");
    await closeGM(lab, "Gamemaster");
    await ensureNoGM(lab, alice);
    const rawBefore = await noteRaw(alice, fixture.noteId);
    const body = `# ${fixture.marker}\n\nAfter the GM flap ${randomId(3)}`;
    const grant2 = await beginEdit(alice, fixture.noteId, await tabSessionId(alice));
    const ack = await saveBody(alice, {
      noteId: fixture.noteId, lease: grant2.lease, sequence: 3,
      baseRevision: grant2.revision, body, requestId: `gf-c-${randomId(4)}`
    });
    await sleep(300);
    const after = await noteRaw(alice, fixture.noteId);
    assert.equal(ack.type, "noteSaveAck");
    assert.equal(after.body, body);
    await endEdit(alice, fixture.noteId, grant2.lease).catch(() => {});
    return { reconnected: { mode: reconnected.mode, activeGM: reconnected.activeGM },
      rawBefore, ack, after: { body: after.body, revision: after.revision } };
  }, { requirement });

  await endEdit(alice, fixture.noteId, grant.lease).catch(() => {});
}

/* ------------------------------------------------------------------------------------------------
 * Scenario 7 — interrupted setup and failed rollback
 * ---------------------------------------------------------------------------------------------- */

async function reconcileInPage(gm) {
  return gm.page.evaluate(async () => {
    const { reconcileDirectPermissions } = await import(
      "/modules/fvtt-journalinator/scripts/store/direct-permissions.mjs");
    return reconcileDirectPermissions();
  });
}

/** Change the world mode without letting the setting onChange run a second reconcile. */
async function setModeWithoutHook(gm, mode) {
  return gm.page.evaluate(async targetMode => {
    const settings = globalThis.game.settings;
    const entries = [...(settings.settings?.values?.() ?? [])];
    const entry = entries.find(candidate =>
      candidate?.namespace === "fvtt-journalinator" && candidate?.key === "sharedWriteMode")
      ?? entries.find(candidate => candidate?.id === "fvtt-journalinator.sharedWriteMode")
      ?? null;
    const original = entry?.onChange ?? null;
    if (entry) entry.onChange = null;
    try {
      await settings.set("fvtt-journalinator", "sharedWriteMode", targetMode);
    } finally {
      if (entry) entry.onChange = original;
    }
    return settings.get("fvtt-journalinator", "sharedWriteMode");
  }, mode);
}

/**
 * Make the disposable lab's relay baseline deterministic before injecting a setup fault.
 * This is lab setup, not a product operation: it removes every player grant from the shared
 * documents, keeps GM ownership, clears any stale backup and leaves the world in gm-relay.
 */
async function cleanDirectBaseline(gm) {
  const result = await gm.page.evaluate(async () => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const shared = game.journal.get(ids.shared);
    const history = game.journal.get(ids.history);
    const gms = [...game.users].filter(user => user.isGM).map(user => user.id);
    const players = [...game.users].filter(user => !user.isGM && user.role >= 1)
      .map(user => user.id);
    const documents = [shared, history, ...(shared?.pages ?? []), ...(history?.pages ?? [])]
      .filter(Boolean);
    const failures = [];
    for (const document of documents) {
      const next = { ...(document.ownership ?? {}) };
      for (const userId of players) delete next[userId];
      next.default = 0;
      for (const userId of gms) next[userId] = 3;
      try {
        await document.update({ ownership: next }, { recursive: false });
      } catch (error) {
        failures.push({ id: document.id, error: error.message });
      }
    }
    await game.settings.set("fvtt-journalinator", "directModeOwnershipBackup", null);
    await game.settings.set("fvtt-journalinator", "sharedWriteMode", "gm-relay");
    return { documents: documents.length, players: players.length, gms, failures };
  });
  const audit = await setupOwnershipAudit(gm);
  return { result, audit };
}

async function installSharedSetupFault(gm) {
  return gm.page.evaluate(() => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const shared = game.journal.get(ids.shared);
    globalThis.__labSetupOriginalSharedUpdate ??= shared.update.bind(shared);
    globalThis.__labSetupFailShared = true;
    shared.update = async (changes, options) => {
      if (globalThis.__labSetupFailShared) throw new Error("lab fault: shared update failed");
      return globalThis.__labSetupOriginalSharedUpdate(changes, options);
    };
    return true;
  });
}

async function clearSharedSetupFault(gm) {
  return gm.page.evaluate(() => {
    globalThis.__labSetupFailShared = false;
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const shared = game.journal.get(ids.shared);
    if (globalThis.__labSetupOriginalSharedUpdate) {
      shared.update = globalThis.__labSetupOriginalSharedUpdate;
    }
    delete globalThis.__labSetupOriginalSharedUpdate;
    return true;
  });
}

async function installRollbackFault(gm) {
  return gm.page.evaluate(() => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const shared = game.journal.get(ids.shared);
    const page = [...shared.pages].find(candidate =>
      candidate.type === "fvtt-journalinator.note"
      && Object.values(candidate.ownership ?? {}).some(level => Number(level) >= 3));
    if (!page) return { ok: false, reason: "no-granted-note" };
    globalThis.__labRollbackPageId = page.id;
    globalThis.__labRollbackOriginalUpdate ??= page.update.bind(page);
    globalThis.__labRollbackFail = true;
    page.update = async (changes, options) => {
      if (globalThis.__labRollbackFail
          && changes && Object.hasOwn(changes, "ownership")) {
        throw new Error("lab fault: rollback ownership write failed");
      }
      return globalThis.__labRollbackOriginalUpdate(changes, options);
    };
    return { ok: true, pageId: page.id };
  });
}

async function clearRollbackFault(gm) {
  return gm.page.evaluate(() => {
    globalThis.__labRollbackFail = false;
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const page = game.journal.get(ids.shared)?.pages?.get(globalThis.__labRollbackPageId);
    if (page && globalThis.__labRollbackOriginalUpdate) {
      page.update = globalThis.__labRollbackOriginalUpdate;
    }
    delete globalThis.__labRollbackOriginalUpdate;
    delete globalThis.__labRollbackPageId;
    return true;
  });
}

async function setupOwnershipAudit(client) {
  return client.page.evaluate(() => {
    const ids = game.settings.get("fvtt-journalinator", "containerIds");
    const shared = game.journal.get(ids.shared);
    const history = game.journal.get(ids.history);
    const players = [...game.users].filter(user => !user.isGM && user.role >= 1);
    const docs = [shared, history, ...(shared?.pages ?? []), ...(history?.pages ?? [])]
      .filter(Boolean);
    const leaks = [];
    for (const doc of docs) {
      for (const player of players) {
        const level = Object.hasOwn(doc.ownership ?? {}, player.id)
          ? Number(doc.ownership[player.id]) || 0
          : Number(doc.ownership?.default) || 0;
        if (level >= 3) {
          leaks.push({ id: doc.id, type: doc.type ?? "journal", user: player.name, level });
        }
      }
    }
    return {
      mode: game.settings.get("fvtt-journalinator", "sharedWriteMode"),
      leaks,
      playerCount: players.length,
      sharedPlayers: Object.fromEntries(players.map(player => [
        player.name,
        Object.hasOwn(shared?.ownership ?? {}, player.id)
          ? Number(shared.ownership[player.id]) || 0 : 0
      ]))
    };
  });
}

async function scenarioSetupFailure(lab, check) {
  const group = "setupfailure";
  const requirement = "L1-setupfailure";
  const alice = await lab.join("Lab Alice", { app: true });
  await ensureNoGM(lab, alice);
  await ensureDirect(lab);
  const gm = await lab.join("Gamemaster");
  await gm.page.waitForFunction(() => !!game.users.activeGM, null, { timeout: 20000 });

  // The shared lab world is reused across runs. Reset the disposable relay baseline so the
  // failed setup starts from a known state instead of preserving leftover player owners.
  const baseline = await cleanDirectBaseline(gm);
  const baselineCheck = await check(group, "relay-baseline-is-clean", async () => {
    assert.deepEqual(baseline.audit.leaks, [],
      "the disposable relay baseline still contains player OWNER grants");
    assert.equal(baseline.audit.mode, "gm-relay");
    const backup = await gm.page.evaluate(() =>
      game.settings.get("fvtt-journalinator", "directModeOwnershipBackup"));
    assert.equal(backup, null, "the disposable relay baseline still has a direct backup");
    return baseline;
  }, { requirement });
  if (!baselineCheck.ok) {
    await closeGM(lab, "Gamemaster");
    return;
  }

  const installed = await installSharedSetupFault(gm);
  assert.equal(installed, true);
  let failedSetup = null;
  await check(group, "interrupted-setup-rolls-back-and-refuses-writes", async () => {
    // Run exactly one reconcile: the real setting onChange is temporarily removed so a second
    // reconcile cannot race the injected failure and leave a half-applied plan behind.
    await setModeWithoutHook(gm, "direct");
    await sleep(300);
    failedSetup = await reconcileInPage(gm);
    assert.equal(failedSetup.ok, false, "setup succeeded despite the injected failure");
    assert.equal(failedSetup.reason, "setupIncomplete");
    const audit = await setupOwnershipAudit(gm);
    assert.deepEqual(audit.leaks, [], "partial setup left player OWNER access behind");
    assert.equal(Object.values(audit.sharedPlayers).some(level => level >= 3), false,
      "parent grant survived the failed setup");
    const backup = await gm.page.evaluate(() =>
      game.settings.get("fvtt-journalinator", "directModeOwnershipBackup"));
    const attempt = await lab.createNote(alice, "setupfailure-denied", { x: 1160, y: 420 });
    assert.ok(attempt.reply?.type === "timeout" || /Rejected$/.test(attempt.reply?.type ?? ""),
      `player write was not refused after failed setup (${attempt.reply?.type})`);
    return { failedSetup, audit, backup, attempt: attempt.reply };
  }, { requirement });

  if (!failedSetup || failedSetup.ok !== false) {
    await clearSharedSetupFault(gm).catch(() => {});
    await closeGM(lab, "Gamemaster");
    return;
  }

  await check(group, "clean-retry-applies-setup-and-allows-writes", async () => {
    await clearSharedSetupFault(gm);
    const retry = await reconcileInPage(gm);
    assert.equal(retry.ok, true, `retry failed: ${retry.reason}`);
    const audit = await setupOwnershipAudit(gm);
    assert.equal(Object.values(audit.sharedPlayers).some(level => level >= 3), true,
      "retry did not grant the parent");
    await waitFor(alice, async () => {
      const { directModeWritable } = await import(
        "/modules/fvtt-journalinator/scripts/store/direct-permissions.mjs");
      return directModeWritable();
    }, null, { label: "player observes completed permission setup", timeout: 30000 });
    const playerState = await alice.page.evaluate(async () => {
      const { directModeWritable } = await import(
        "/modules/fvtt-journalinator/scripts/store/direct-permissions.mjs");
      const ids = game.settings.get("fvtt-journalinator", "containerIds");
      const shared = game.journal.get(ids.shared);
      const layout = shared?.pages?.get(ids.layoutPage);
      return {
        mode: game.settings.get("fvtt-journalinator", "sharedWriteMode"),
        backupStatus: game.settings.get("fvtt-journalinator", "directModeOwnershipBackup")?.status ?? null,
        sharedPresent: !!shared,
        layoutPresent: !!layout,
        sharedOwner: shared?.ownership?.[game.user.id] ?? null,
        layoutOwner: layout?.ownership?.[game.user.id] ?? null,
        writable: directModeWritable()
      };
    });
    assert.equal(playerState.writable, true,
      `player did not observe the completed setup: ${JSON.stringify(playerState)}`);
    const fixture = await lab.createNote(alice, "setupfailure-retry", { x: 1200, y: 480 });
    assert.equal(fixture.reply?.type, "noteCreated",
      `retry write was ${fixture.reply?.type}; player state ${JSON.stringify(playerState)}`);
    return { retry, audit, playerState, fixture: { noteId: fixture.noteId, type: fixture.reply?.type } };
  }, { requirement });

  await check(group, "fresh-player-session-after-retry-allows-writes", async () => {
    await lab.reload("Lab Alice", { app: true });
    const refreshed = lab.clients.get("Lab Alice");
    await waitFor(refreshed, async () => {
      const { directModeWritable } = await import(
        "/modules/fvtt-journalinator/scripts/store/direct-permissions.mjs");
      return directModeWritable();
    }, null, { label: "fresh player sees retried setup", timeout: 30000 });
    const fixture = await lab.createNote(refreshed, "setupfailure-fresh-retry",
      { x: 1260, y: 520 });
    assert.equal(fixture.reply?.type, "noteCreated",
      `fresh player write was ${fixture.reply?.type}`);
    return { noteId: fixture.noteId, type: fixture.reply.type };
  }, { requirement });

  let rollbackFailure = null;
  await check(group, "failed-rollback-keeps-backup-and-direct-refused", async () => {
    const fault = await installRollbackFault(gm);
    assert.equal(fault.ok, true, `could not install rollback fault: ${fault.reason}`);
    await setModeWithoutHook(gm, "gm-relay");
    await sleep(300);
    rollbackFailure = await reconcileInPage(gm);
    assert.equal(rollbackFailure.ok, false, "rollback reported success despite the fault");
    assert.equal(rollbackFailure.reason, "restoreIncomplete");
    const backup = await gm.page.evaluate(() =>
      game.settings.get("fvtt-journalinator", "directModeOwnershipBackup"));
    assert.ok(backup, "failed rollback discarded the recovery backup");
    assert.equal(backup.status, "restore-incomplete",
      `backup status is ${backup.status}, expected restore-incomplete`);
    const audit = await setupOwnershipAudit(gm);
    return { fault, rollbackFailure, backupStatus: backup.status, audit };
  }, { requirement });

  await check(group, "rollback-retry-restores-and-clears-backup", async () => {
    await clearRollbackFault(gm);
    const retry = await reconcileInPage(gm);
    assert.equal(retry.ok, true, `rollback retry failed: ${retry.reason}`);
    assert.equal(retry.restored, true);
    const backup = await gm.page.evaluate(() =>
      game.settings.get("fvtt-journalinator", "directModeOwnershipBackup"));
    assert.equal(backup, null, "rollback retry left the backup behind");
    const audit = await setupOwnershipAudit(gm);
    assert.deepEqual(audit.leaks, [], "rollback retry left player OWNER access behind");
    return { retry, backup, audit };
  }, { requirement });

  // Leave the world in direct mode for later scenarios.
  await setModeWithoutHook(gm, "direct");
  const finalSetup = await reconcileInPage(gm);
  assert.equal(finalSetup.ok, true, `final direct re-enable failed: ${finalSetup.reason}`);
  await closeGM(lab, "Gamemaster");
  await ensureNoGM(lab, alice).catch(() => {});
}

/* ------------------------------------------------------------------------------------------------
 * Dispatch
 * ---------------------------------------------------------------------------------------------- */

const SCENARIO_RUNNERS = {
  private: scenarioPrivate,
  users: scenarioUsers,
  multitab: scenarioMultitab,
  recovery: scenarioRecovery,
  boardui: scenarioBoardUi,
  graphui: scenarioGraphUi,
  undos: scenarioUndos,
  gmflap: scenarioGmFlap,
  setupfailure: scenarioSetupFailure,
  perf: scenarioPerf
};

export async function runRound2Scenario(name, context) {
  const runner = SCENARIO_RUNNERS[name];
  if (!runner) throw new Error(`Unknown Round 2 scenario: ${name}`);
  await runner(context.lab, context.check, context);
}
