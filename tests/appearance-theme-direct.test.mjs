import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("ThemeDirectGM001", { isGM: true, name: "GM" });
const player = makeUser("ThemeDirectPlay01", { name: "Player" });
const privateOwnerA = makeUser("ThemePrivateOwn01", { name: "Private A" });
const privateOwnerB = makeUser("ThemePrivateOwn02", { name: "Private B" });
const privateOwnerC = makeUser("ThemePrivateOwn03", { name: "Private C" });
const privateOwnerD = makeUser("ThemePrivateOwn04", { name: "Private D" });
const env = installFoundry({
  user: gm,
  users: [gm, player, privateOwnerA, privateOwnerB, privateOwnerC, privateOwnerD]
});
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { this.closed = true; return this; }
    },
    DialogV2: {
      confirm: async () => true,
      prompt: async () => null,
      wait: async () => null
    }
  },
  apps: { FilePicker: class { render() {} } }
};

const containers = await makeContainers(env);
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
const {
  MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING
} = await import("../scripts/store/write-mode.mjs");
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
assert.equal((await reconcileDirectPermissions()).ok, true);

const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
const { AppearancePanel } = await import("../scripts/app/appearance-panel.mjs");
const { applyDefaultWood, WOOD_DEFAULT_SETTING } = await import("../scripts/appearance/default-background.mjs");
const { SETTINGS } = await import("../scripts/appearance/types.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { makeNoteOnTestBoard } = await import("./board-fixtures.mjs");

const layout = () => containers.shared.pages.get(containers.ids.layoutPage);

async function resetWorld() {
  layout().system.appearance = null;
  gm.active = true;
  game.user = gm;
  await game.settings.set(MODULE_ID, "visualStyle", "fantasy");
  await game.settings.set(MODULE_ID, "boardTheme", "stylized");
  await game.settings.set(MODULE_ID, SETTINGS.sharedInterface, null);
  await game.settings.set(MODULE_ID, SETTINGS.interfaceSnapshot, null);
  await game.settings.set(MODULE_ID, SETTINGS.preferences, null);
  await game.settings.set(MODULE_ID, SETTINGS.library, null);
  await game.settings.set(MODULE_ID, WOOD_DEFAULT_SETTING, false);
  env.notifications.length = 0;
  env.socketLog.length = 0;
}

function warnings() {
  return env.notifications.filter(([kind]) => kind === "warn");
}

function mountPanel(api, {
  user = gm,
  backgroundTarget = { kind: "shared-background" }
} = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const previews = [];
  const backgroundPreviews = [];
  const panel = new AppearancePanel({
    appearance: api,
    user,
    t: key => key,
    escape: value => String(value),
    backgroundTarget,
    backgroundRoot: backgroundTarget?.kind === "viewer" ? "personalBackground" : "background",
    backgroundModePersonal: backgroundTarget?.kind === "viewer",
    onPreview: value => previews.push(value),
    onPreviewBackground: value => backgroundPreviews.push(value),
    getSceneName: () => "Board"
  });
  panel.mount(host);
  return { panel, host, previews, backgroundPreviews };
}

function interfaceTokens(api, target = { kind: "shared-interface" }) {
  const value = api.resolve({ target }).value;
  return (value.interface ?? value).tokens;
}

function viewerTokens(api, user) {
  return api.resolve({ target: { kind: "viewer", userId: user.id } }).value.interface.tokens;
}

async function setPersonalViewer(api, user) {
  const target = { kind: "viewer", userId: user.id };
  const read = api.settings.read(target);
  await api.settings.apply({
    target,
    expectedRevision: read.revision,
    patch: { set: { followGM: false, backgroundMode: "personal" }, unset: [] }
  });
  return target;
}

async function setupPrivateOwner(owner, { noteId, body }) {
  gm.active = false;
  game.user = owner;
  const page = await privateStore.createFor(owner);
  const workspace = privateStore.read(page);
  const rev = privateStore.inspectWorkspace(page).rev;
  const made = makeNoteOnTestBoard(privateStore, { body, noteId, cards: {} });
  workspace.notes[made.note.id] = made.note;
  workspace.layout.cards[made.note.id] = made.card;
  const saved = await privateStore.save(page, workspace, rev);
  return { page, noteId: made.note.id, rev: saved.rev };
}

function clickElement(element) {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

test.afterEach(() => {
  disposeAppearanceRuntime();
  document.body.replaceChildren();
});

test("GM direct Standard and Fantasy agree across dropdown, style, interface, background and reload", async () => {
  await resetWorld();
  const api = await startAppearanceRuntime();
  const mounted = mountPanel(api);
  const { panel, host } = mounted;
  try {
    await panel.selectTheme("standard");
    assert.equal(panel.error, "");
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "standard");
    assert.equal(host.querySelector("[data-ap-theme]").value, "standard");
    assert.equal(host.querySelector(".jn-ap-error").hidden, true);
    assert.ok(layout().system.appearance, "GM direct background wrote the layout page");
    assert.equal(layout().system.appearance.values.background.color.value, "#1b1b1d");
    assert.equal(api.settings.read({ kind: "shared-interface" }).stored.interface
      .roles.accent.value, "#a393f2");
    assert.equal(panel.tokens.accent, interfaceTokens(api).accent);
    assert.equal(warnings().length, 0, "no GM-free unavailable warning");
    assert.equal(env.socketLog.length, 0, "direct theme writes never relay");

    await panel.selectTheme("fantasy");
    assert.equal(panel.error, "");
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
    assert.equal(host.querySelector("[data-ap-theme]").value, "fantasy");
    assert.equal(layout().system.appearance.revision, 2);
    assert.notEqual(layout().system.appearance.values.background.color.value, "#1b1b1d");
    assert.equal(panel.tokens.accent, interfaceTokens(api).accent);
    assert.equal(env.socketLog.length, 0);
  } finally {
    panel.destroy();
    host.remove();
    disposeAppearanceRuntime();
  }

  const reloadedApi = await startAppearanceRuntime();
  const reopened = mountPanel(reloadedApi);
  try {
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
    assert.equal(reopened.host.querySelector("[data-ap-theme]").value, "fantasy");
    assert.ok(reopened.host.querySelector('[data-ap-preset="builtin:dark"]')
      .classList.contains("is-selected"));
    assert.equal(reopened.panel.tokens.accent, interfaceTokens(reloadedApi).accent);
    const storedBackground = layout().system.appearance.values.background;
    const resolved = reloadedApi.resolve({ target: { kind: "shared-background" } }).value;
    assert.equal(String(resolved.color).toLowerCase(), storedBackground.color.value);
    reopened.panel.requestTab("canvas");
    assert.equal(reopened.panel.canvasPanel?.selectedPresetId,
      "journalinator:background-stylized");
  } finally {
    reopened.panel.destroy();
    reopened.host.remove();
    disposeAppearanceRuntime();
  }
});

test("direct scoped shared background writes as GM with no active GM and no warning", async () => {
  await resetWorld();
  gm.active = false;
  const api = await startAppearanceRuntime();
  const socketsBefore = env.socketLog.length;
  try {
    const result = await api.settings.apply({
      target: { kind: "shared-background" },
      expectedRevision: 0,
      patch: {
        set: { background: { color: { type: "literal", value: "#101010" } } },
        unset: []
      }
    });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(layout().system.appearance.revision, 1);
    assert.equal(layout().system.appearance.values.background.color.value, "#101010");
    assert.equal(env.socketLog.length, socketsBefore);
    assert.equal(warnings().length, 0);
    const reloaded = api.settings.read({ kind: "shared-background" });
    assert.equal(reloaded.revision, 1);
    assert.equal(reloaded.stored.background.color.value, "#101010");
  } finally {
    gm.active = true;
    game.user = gm;
    disposeAppearanceRuntime();
  }
});

test("startup wood default saves the shared background directly without a warning", async () => {
  await resetWorld();
  const api = await startAppearanceRuntime();
  gm.active = false;
  const socketsBefore = env.socketLog.length;
  try {
    assert.equal(game.users.activeGM, null, "no online GM is required");
    const applied = await applyDefaultWood({
      settings: game.settings,
      user: gm,
      activeGM: game.users.activeGM,
      appearance: api
    });
    assert.equal(applied, true);
    assert.equal(game.settings.get(MODULE_ID, "boardTheme"), "dark-wood");
    assert.equal(game.settings.get(MODULE_ID, WOOD_DEFAULT_SETTING), true);
    assert.ok(layout().system.appearance, "startup wood background is stored");
    assert.equal(layout().system.appearance.values.background.definitionId,
      "journalinator:background-dark-wood");
    assert.equal(layout().system.appearance.values.background.picture.enabled, false);
    assert.equal(env.socketLog.length, socketsBefore);
    assert.equal(warnings().length, 0);
  } finally {
    gm.active = true;
    game.user = gm;
    disposeAppearanceRuntime();
  }
});

test("direct GM canvas background option saves without an online GM or warning", async () => {
  await resetWorld();
  gm.active = false;
  const api = await startAppearanceRuntime();
  const socketsBefore = env.socketLog.length;
  const mounted = mountPanel(api);
  try {
    mounted.panel.requestTab("canvas");
    const preset = mounted.host.querySelector('[data-ap-canvas-preset="builtin:canvas-blue"]');
    assert.ok(preset, "the canvas option list is available");
    preset.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await mounted.panel.save();
    assert.equal(mounted.panel.canvasPanel?.error ?? "", "");
    assert.ok(layout().system.appearance, "the canvas option wrote the layout page");
    assert.equal(layout().system.appearance.values.background.color.value, "#151e2f");
    assert.equal(api.settings.read({ kind: "shared-background" }).revision, 1);
    assert.equal(env.socketLog.length, socketsBefore);
    assert.equal(warnings().length, 0);
  } finally {
    mounted.panel.destroy();
    mounted.host.remove();
    gm.active = true;
    game.user = gm;
    disposeAppearanceRuntime();
  }
});

test("player personal theme saves interface and personal background in one revision", async () => {
  await resetWorld();
  game.user = player;
  const api = await startAppearanceRuntime();
  const target = { kind: "viewer", userId: player.id };
  const read = api.settings.read(target);
  await api.settings.apply({
    target,
    expectedRevision: read.revision,
    patch: { set: { followGM: false, backgroundMode: "personal" }, unset: [] }
  });
  const revisionBefore = api.settings.read(target).revision;
  const socketsBefore = env.socketLog.length;
  const mounted = mountPanel(api, { user: player, backgroundTarget: target });
  try {
    await mounted.panel.selectTheme("standard");
    assert.equal(mounted.panel.error, "");
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "standard");
    assert.equal(mounted.host.querySelector("[data-ap-theme]").value, "standard");
    assert.equal(mounted.host.querySelector(".jn-ap-error").hidden, true);
    const saved = api.settings.read(target);
    assert.equal(saved.effectiveInput.interface.roles.accent.value, "#a393f2");
    assert.equal(saved.effectiveInput.personalBackground.color.value, "#1b1b1d");
    assert.equal(saved.effectiveInput.personalBackground.picture.enabled, false);
    assert.equal(saved.revision, revisionBefore + 1, "one combined viewer write");
    assert.equal(env.socketLog.length, socketsBefore);
  } finally {
    mounted.panel.destroy();
    mounted.host.remove();
    game.user = gm;
    disposeAppearanceRuntime();
  }
});

test("private background theme carries owner workspace revision and saves without data loss", async () => {
  await resetWorld();
  gm.active = false;
  game.user = privateOwnerA;
  const page = await privateStore.createFor(privateOwnerA);
  const target = { kind: "private-background", workspaceId: page.id };
  const before = privateStore.inspectWorkspace(page);
  assert.equal(before.ok, true);
  const api = await startAppearanceRuntime();
  await setPersonalViewer(api, privateOwnerA);
  const ownerRead = api.settings.read(target);
  assert.equal(ownerRead.workspaceRevision, before.rev);
  const previousUser = game.user;
  game.user = gm;
  const unauthorizedRead = api.settings.read(target);
  assert.equal(unauthorizedRead.workspaceRevision, undefined,
    "only the bound owner read exposes the private workspace revision");
  assert.ok(unauthorizedRead.diagnostics.length > 0);
  game.user = previousUser;
  const socketsBefore = env.socketLog.length;
  const mounted = mountPanel(api, { user: privateOwnerA, backgroundTarget: target });
  try {
    await mounted.panel.selectTheme("standard");
    assert.equal(mounted.panel.error, "");
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "standard");
    assert.equal(mounted.host.querySelector("[data-ap-theme]").value, "standard");
    const afterStandard = privateStore.inspectWorkspace(page);
    assert.equal(afterStandard.ok, true);
    assert.equal(afterStandard.rev, before.rev + 1);
    assert.equal(afterStandard.workspace.layout.appearance.values.background.color.value,
      "#1b1b1d");
    assert.deepEqual(afterStandard.workspace.notes, before.workspace.notes);

    await mounted.panel.selectTheme("fantasy");
    assert.equal(mounted.panel.error, "");
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
    assert.equal(mounted.host.querySelector("[data-ap-theme]").value, "fantasy");
    const afterFantasy = privateStore.inspectWorkspace(page);
    assert.equal(afterFantasy.rev, before.rev + 2);
    assert.notEqual(afterFantasy.workspace.layout.appearance.values.background.color.value,
      "#1b1b1d");
    assert.deepEqual(afterFantasy.workspace.notes, before.workspace.notes);
    assert.equal(env.socketLog.length, socketsBefore);
  } finally {
    mounted.panel.destroy();
    mounted.host.remove();
    game.user = gm;
    gm.active = true;
    disposeAppearanceRuntime();
  }
});

test("private canvas options carry revision, fail stale owner edits and retry without data loss", async () => {
  await resetWorld();
  const owner = privateOwnerB;
  const { page, noteId, rev } = await setupPrivateOwner(owner, {
    noteId: "PrivateCanvasNote1", body: "# Private canvas note\n\nKeep secret body"
  });
  const api = await startAppearanceRuntime();
  await setPersonalViewer(api, owner);
  const target = { kind: "private-background", workspaceId: page.id };
  const socketsBefore = env.socketLog.length;
  const mounted = mountPanel(api, { user: owner, backgroundTarget: target });
  try {
    mounted.panel.requestTab("canvas");
    const child = mounted.panel.canvasPanel;
    assert.equal(child.baseWorkspaceRevision, rev);
    assert.equal(api.settings.read(target).workspaceRevision, rev);

    const external = privateStore.read(page);
    external.notes[noteId].body = "# Private canvas note\n\nEdited externally";
    const externalSaved = await privateStore.save(page, external, rev);
    assert.equal(externalSaved.rev, rev + 1);

    const preset = mounted.host.querySelector('[data-ap-canvas-preset="builtin:canvas-blue"]');
    assert.ok(preset, "private canvas option is available");
    clickElement(preset);
    await mounted.panel.save();
    assert.match(child.error, /staleRevision/);
    const blocked = privateStore.inspectWorkspace(page);
    assert.equal(blocked.rev, rev + 1, "stale write is not silently rebased");
    assert.equal(blocked.workspace.layout.appearance ?? null, null);
    assert.equal(blocked.workspace.notes[noteId].body,
      "# Private canvas note\n\nEdited externally");

    const retry = mounted.host.querySelector('[data-ap-canvas-action="retry"]');
    assert.ok(retry, "failed private canvas write exposes Retry");
    clickElement(retry);
    await mounted.panel.save();
    assert.equal(child.error, "");
    const afterRetry = privateStore.inspectWorkspace(page);
    assert.equal(afterRetry.rev, rev + 2);
    assert.equal(afterRetry.workspace.layout.appearance.values.background.color.value,
      "#151e2f");
    assert.equal(afterRetry.workspace.notes[noteId].body,
      "# Private canvas note\n\nEdited externally");
    assert.deepEqual(afterRetry.workspace.notes[noteId].lastSave,
      blocked.workspace.notes[noteId].lastSave);
    assert.equal(layout().system.appearance ?? null, null,
      "private-only canvas writes never touch the shared layout");
    assert.equal(env.socketLog.length, socketsBefore);
  } finally {
    mounted.panel.destroy();
    mounted.host.remove();
    game.user = gm;
    gm.active = true;
    disposeAppearanceRuntime();
  }
});

test("private theme stale workspace revision fails without silent rebase or overwriting newer edit", async () => {
  await resetWorld();
  const owner = privateOwnerC;
  const { page, noteId, rev } = await setupPrivateOwner(owner, {
    noteId: "PrivateThemeStale1", body: "# Initial private body"
  });
  const api = await startAppearanceRuntime();
  await setPersonalViewer(api, owner);
  const target = { kind: "private-background", workspaceId: page.id };
  const beforeTokens = viewerTokens(api, owner);
  let injected = false;
  const wrapped = {
    ...api,
    settings: {
      ...api.settings,
      plan: async request => {
        const planned = await api.settings.plan(request);
        if (!injected && planned?.ok && request?.target?.kind === "private-background") {
          injected = true;
          const workspace = privateStore.read(page);
          workspace.notes[noteId].body = "# Initial private body\n\nExternal edit before apply";
          const currentRev = privateStore.inspectWorkspace(page).rev;
          await privateStore.save(page, workspace, currentRev);
        }
        return planned;
      }
    }
  };
  const mounted = mountPanel(wrapped, { user: owner, backgroundTarget: target });
  try {
    await mounted.panel.selectTheme("standard");
    assert.equal(injected, true);
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
    assert.equal(mounted.host.querySelector("[data-ap-theme]").value, "fantasy");
    const error = mounted.host.querySelector(".jn-ap-error");
    assert.equal(error.hidden, false);
    assert.match(error.textContent, /staleRevision/);
    const stored = privateStore.inspectWorkspace(page);
    assert.equal(stored.rev, rev + 1, "only the external edit was saved");
    assert.equal(stored.workspace.layout.appearance ?? null, null,
      "the stale private background was not applied");
    assert.equal(stored.workspace.notes[noteId].body,
      "# Initial private body\n\nExternal edit before apply");
    assert.deepEqual(viewerTokens(api, owner), beforeTokens,
      "the earlier viewer interface write was rolled back");
    assert.equal(mounted.panel.tokens.accent, beforeTokens.accent);
  } finally {
    mounted.panel.destroy();
    mounted.host.remove();
    game.user = gm;
    gm.active = true;
    disposeAppearanceRuntime();
  }
});

test("private theme rollback skips a background after a newer owner edit", async () => {
  await resetWorld();
  const owner = privateOwnerD;
  const { page, noteId, rev } = await setupPrivateOwner(owner, {
    noteId: "PrivateThemeRollbk1", body: "# Rollback base"
  });
  const api = await startAppearanceRuntime();
  await setPersonalViewer(api, owner);
  const target = { kind: "private-background", workspaceId: page.id };
  const beforeTokens = viewerTokens(api, owner);
  let injected = false;
  const wrapped = {
    ...api,
    settings: {
      ...api.settings,
      apply: async request => {
        const result = await api.settings.apply(request);
        if (!injected && result?.ok && result.changed
            && request?.target?.kind === "private-background") {
          injected = true;
          const workspace = privateStore.read(page);
          workspace.notes[noteId].body = "# Rollback base\n\nNewer owner edit";
          const currentRev = privateStore.inspectWorkspace(page).rev;
          await privateStore.save(page, workspace, currentRev);
        }
        return result;
      }
    }
  };
  const mounted = mountPanel(wrapped, { user: owner, backgroundTarget: target });
  const originalSet = game.settings.set;
  game.settings.set = async (moduleId, key, value) => {
    if (key === "visualStyle" && value === "standard") {
      throw new Error("style setting denied");
    }
    return originalSet(moduleId, key, value);
  };
  try {
    await mounted.panel.selectTheme("standard");
  } finally {
    game.settings.set = originalSet;
  }
  try {
    assert.equal(injected, true);
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
    assert.equal(mounted.host.querySelector("[data-ap-theme]").value, "fantasy");
    const error = mounted.host.querySelector(".jn-ap-error");
    assert.equal(error.hidden, false);
    assert.match(error.textContent, /style setting denied/);
    const stored = privateStore.inspectWorkspace(page);
    assert.equal(stored.rev, rev + 2,
      "background write plus newer owner edit only; rollback was skipped");
    assert.equal(stored.workspace.notes[noteId].body,
      "# Rollback base\n\nNewer owner edit");
    assert.equal(stored.workspace.layout.appearance.values.background.color.value,
      "#1b1b1d", "the newer private edit prevented background rollback");
    assert.deepEqual(viewerTokens(api, owner), beforeTokens,
      "the viewer interface write still rolled back");
  } finally {
    mounted.panel.destroy();
    mounted.host.remove();
    game.user = gm;
    gm.active = true;
    disposeAppearanceRuntime();
  }
});

test("theme preflight denial writes nothing and keeps the old selector and colors", async () => {
  await resetWorld();
  const api = await startAppearanceRuntime();
  const beforeTokens = interfaceTokens(api);
  let applyCalls = 0;
  const wrapped = {
    ...api,
    settings: {
      ...api.settings,
      plan: async request => {
        if (request?.target?.kind === "shared-background") {
          return {
            ok: false,
            target: request.target,
            error: { code: "forbidden", message: "background preflight denied" }
          };
        }
        return api.settings.plan(request);
      },
      apply: async request => {
        applyCalls += 1;
        return api.settings.apply(request);
      }
    }
  };
  const mounted = mountPanel(wrapped);
  try {
    await mounted.panel.selectTheme("standard");
    assert.equal(applyCalls, 0, "preflight denial prevents every write");
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
    assert.equal(mounted.host.querySelector("[data-ap-theme]").value, "fantasy");
    assert.equal(layout().system.appearance, null);
    assert.deepEqual(interfaceTokens(api), beforeTokens);
    const error = mounted.host.querySelector(".jn-ap-error");
    assert.equal(error.hidden, false);
    assert.match(error.textContent, /forbidden/);
    assert.match(error.textContent, /background preflight denied/);
  } finally {
    mounted.panel.destroy();
    mounted.host.remove();
    disposeAppearanceRuntime();
  }
});

test("partial theme failure rolls back the earlier write and reports the error", async () => {
  await resetWorld();
  const api = await startAppearanceRuntime();
  const beforeTokens = interfaceTokens(api);
  const calls = [];
  const wrapped = {
    ...api,
    settings: {
      ...api.settings,
      apply: async request => {
        calls.push(structuredClone({ target: request.target, patch: request.patch }));
        if (request.target.kind === "shared-background" && !request.patch?.unset?.includes("/background")) {
          return {
            ok: false, changed: false, revision: 0, diagnostics: [],
            error: { code: "storage-failed", message: "background write failed" }
          };
        }
        return api.settings.apply(request);
      }
    }
  };
  const mounted = mountPanel(wrapped);
  try {
    await mounted.panel.selectTheme("standard");
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
    assert.equal(mounted.host.querySelector("[data-ap-theme]").value, "fantasy");
    assert.equal(layout().system.appearance, null);
    assert.deepEqual(interfaceTokens(api), beforeTokens);
    const error = mounted.host.querySelector(".jn-ap-error");
    assert.equal(error.hidden, false);
    assert.match(error.textContent, /storage-failed/);
    assert.match(error.textContent, /background write failed/);
    assert.ok(calls.some(call => call.target.kind === "shared-interface"
      && call.patch?.unset?.includes("/interface")), "the earlier interface write was rolled back");
  } finally {
    mounted.panel.destroy();
    mounted.host.remove();
    disposeAppearanceRuntime();
  }
});

test("partial theme failure preserves a newer edit made after the first write", async () => {
  await resetWorld();
  const api = await startAppearanceRuntime();
  let injected = false;
  const wrapped = {
    ...api,
    settings: {
      ...api.settings,
      apply: async request => {
        if (request.target.kind === "shared-background") {
          return {
            ok: false, changed: false, revision: 0, diagnostics: [],
            error: { code: "storage-failed", message: "background write failed" }
          };
        }
        const result = await api.settings.apply(request);
        if (!injected && result?.ok && result.changed
            && request.target.kind === "shared-interface"
            && !request.patch?.unset?.length) {
          injected = true;
          const raw = game.settings.get(MODULE_ID, SETTINGS.sharedInterface);
          const next = structuredClone(raw);
          next.revision += 1;
          next.values.interface.roles.accent = { type: "literal", value: "#00aa00" };
          next.lastWrite = { requestId: "ExternalEdit00001", actorId: player.id };
          await game.settings.set(MODULE_ID, SETTINGS.sharedInterface, next);
        }
        return result;
      }
    }
  };
  const mounted = mountPanel(wrapped);
  try {
    await mounted.panel.selectTheme("standard");
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
    assert.equal(mounted.host.querySelector("[data-ap-theme]").value, "fantasy");
    assert.equal(layout().system.appearance, null);
    const stored = game.settings.get(MODULE_ID, SETTINGS.sharedInterface);
    assert.equal(stored.values.interface.roles.accent.value, "#00aa00",
      "the newer edit is not reverted");
    assert.equal(mounted.panel.tokens.accent, "#00aa00",
      "the panel repaints the persisted newer edit");
    const error = mounted.host.querySelector(".jn-ap-error");
    assert.equal(error.hidden, false);
    assert.match(error.textContent, /background write failed/);
  } finally {
    mounted.panel.destroy();
    mounted.host.remove();
    disposeAppearanceRuntime();
  }
});

test("style-setting failure rolls back appearance writes and keeps dropdown and style old", async () => {
  await resetWorld();
  const api = await startAppearanceRuntime();
  const beforeTokens = interfaceTokens(api);
  const beforeBackground = String(
    api.resolve({ target: { kind: "shared-background" } }).value.color
  ).toLowerCase();
  const mounted = mountPanel(api);
  const originalSet = game.settings.set;
  game.settings.set = async (moduleId, key, value) => {
    if (key === "visualStyle" && value === "standard") {
      throw new Error("style setting denied");
    }
    return originalSet(moduleId, key, value);
  };
  try {
    await mounted.panel.selectTheme("standard");
  } finally {
    game.settings.set = originalSet;
  }
  try {
    assert.equal(game.settings.get(MODULE_ID, "visualStyle"), "fantasy");
    assert.equal(mounted.host.querySelector("[data-ap-theme]").value, "fantasy");
    assert.deepEqual(interfaceTokens(api), beforeTokens);
    const afterBackground = String(
      api.resolve({ target: { kind: "shared-background" } }).value.color
    ).toLowerCase();
    assert.equal(afterBackground, beforeBackground);
    const error = mounted.host.querySelector(".jn-ap-error");
    assert.equal(error.hidden, false);
    assert.match(error.textContent, /style setting denied/);
  } finally {
    mounted.panel.destroy();
    mounted.host.remove();
    disposeAppearanceRuntime();
  }
});
