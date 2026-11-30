/**
 * Focused offline coverage for the compact Appearance menu and Interface tab.
 * The facade follows the public contract; no Foundry globals or timers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import {
  AppearancePanel, appearanceTargetFor, followStateFor, interfaceSettingsFromResolved
} from "../scripts/app/appearance-panel.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
const { document, Event, MouseEvent, KeyboardEvent } = dom.window;

const STRINGS = {
  "JN.Appearance.Title": "Appearance",
  "JN.Appearance.Interface": "Interface",
  "JN.Appearance.Canvas": "Canvas",
  "JN.Appearance.Follow": "Follow GM appearance",
  "JN.Appearance.FollowHint": "Use the shared appearance",
  "JN.Appearance.Dark": "Dark",
  "JN.Appearance.Light": "Light",
  "JN.Appearance.SceneToggle": "Use scene colors",
  "JN.Appearance.SceneReady": "Scene: {scene} · ready",
  "JN.Appearance.SceneLoading": "Loading…",
  "JN.Appearance.LastGood": "Last good palette",
  "JN.Appearance.SceneFallback": "Scene colors unavailable — using fallback",
  "JN.Appearance.New": "New",
  "JN.Appearance.NewPreset": "New preset",
  "JN.Appearance.Notices": "Notices",
  "JN.Appearance.CloseNotices": "Close notices",
  "JN.Appearance.Presets": "Appearance looks",
  "JN.Appearance.Palette": "Palette",
  "JN.Appearance.PresetActions": "Actions for {name}",
  "JN.Appearance.Retry": "Retry",
  "JN.Appearance.Rename": "Rename",
  "JN.Appearance.SaveName": "Save name",
  "JN.Appearance.Delete": "Delete",
  "JN.Appearance.Cancel": "Cancel",
  "JN.Appearance.DeletePresetConfirm": "Delete “{name}”? Existing surfaces keep their look.",
  "JN.Appearance.Undo": "Undo",
  "JN.Appearance.Redo": "Redo",
  "JN.Appearance.Sealed": "Built-in",
  "JN.Appearance.NewLook": "New look",
  "JN.Appearance.Color": "Color",
  "JN.Appearance.Hex": "Hex",
  "JN.Appearance.Done": "Done",
  "JN.Appearance.ContrastWarning": "Contrast adjusted",
  "JN.Appearance.SaveFailed": "Could not save",
  "JN.Appearance.Role.Base": "Base",
  "JN.Appearance.Role.Panel": "Panel",
  "JN.Appearance.Role.Raised": "Raised",
  "JN.Appearance.Role.Control": "Control",
  "JN.Appearance.Role.Text": "Text",
  "JN.Appearance.Role.Muted": "Muted",
  "JN.Appearance.Role.Border": "Border",
  "JN.Appearance.Role.Accent": "Accent",
  "JN.Appearance.Role.Success": "Success",
  "JN.Appearance.Role.Warning": "Warning",
  "JN.Appearance.Role.Danger": "Danger",
  "JN.Appearance.Role.PrivateWorkspace": "Private workspace",
  "JN.Canvas.Unavailable": "Canvas appearance is unavailable here.",
  "JN.Canvas.UnavailableHint": "Open a writable canvas to edit its appearance.",
  "JN.Canvas.NewLook": "New canvas look"
};

const ROLES = ["base", "panel", "raised", "control", "text", "mutedText", "border", "accent"];
const SEMANTIC = ["success", "warning", "danger", "privateWorkspace"];
const DEFAULT_DEFINITION_ID = "journalinator:interface-stylized";

const literal = value => ({ type: "literal", value });
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function interfaceValues({
  mode = "dark",
  base = "#101010", panel = "#181818", raised = "#202020", control = "#2a2a2a",
  text = "#e0e0e0", mutedText = "#a0a0a0", border = "#505050", accent = "#c08040",
  success = "#53936b", warning = "#c79848", danger = "#b04040", privateWorkspace = "#8b69a5",
  live = null
} = {}) {
  return {
    definitionId: DEFAULT_DEFINITION_ID,
    mode,
    roles: {
      base: literal(base), panel: literal(panel), raised: literal(raised), control: literal(control),
      text: literal(text), mutedText: literal(mutedText), border: literal(border), accent: literal(accent)
    },
    semantic: {
      success: literal(success), warning: literal(warning),
      danger: literal(danger), privateWorkspace: literal(privateWorkspace)
    },
    live
  };
}

const PERSONAL_VALUES = interfaceValues();
const SHARED_VALUES = interfaceValues({
  base: "#202830", panel: "#28323c", raised: "#303b46", control: "#384450",
  text: "#f0f0f0", mutedText: "#c0c0c0", border: "#607080", accent: "#4a90d9"
});
const SHIPPED_VALUES = interfaceValues({
  base: "#050505", panel: "#0a0a0a", raised: "#0f0f0f", control: "#141414",
  text: "#fafafa", mutedText: "#bbbbbb", border: "#333333", accent: "#7a4f9c"
});

function hexOf(value) {
  if (typeof value === "string") return value.toLowerCase();
  if (!value || typeof value !== "object") return null;
  if (value.type === "literal") return String(value.value).toLowerCase();
  return value.fallback?.toLowerCase() ?? null;
}

function mergeInterface(base, patch) {
  const output = clone(base);
  if (patch.definitionId) output.definitionId = patch.definitionId;
  if (patch.mode) output.mode = patch.mode;
  if (patch.roles) {
    for (const role of ROLES) {
      if (patch.roles[role] !== undefined) output.roles[role] = clone(patch.roles[role]);
    }
  }
  if (patch.semantic) {
    for (const role of SEMANTIC) {
      if (patch.semantic[role] !== undefined) output.semantic[role] = clone(patch.semantic[role]);
    }
  }
  if (Object.hasOwn(patch, "live")) output.live = patch.live ? clone(patch.live) : null;
  return output;
}

function resolveValues(values, scenario) {
  const roles = {};
  for (const role of ROLES) roles[role] = hexOf(values.roles?.[role]) ?? "#000000";
  const semantic = {};
  for (const role of SEMANTIC) semantic[role] = hexOf(values.semantic?.[role]) ?? "#000000";
  let tokens = { ...roles, semantic: { ...semantic } };
  const diagnostics = [];
  if (values.live) {
    if (scenario.liveFallback) {
      diagnostics.push({ code: "live-fallback", path: "/live", message: "no live palette" });
    } else if (scenario.liveTokens) {
      tokens = {
        ...tokens,
        ...scenario.liveTokens,
        semantic: { ...tokens.semantic, ...(scenario.liveTokens.semantic ?? {}) }
      };
    }
  }
  return {
    value: {
      definitionId: values.definitionId,
      mode: values.mode,
      roles,
      semantic,
      live: values.live ?? null,
      tokens
    },
    diagnostics
  };
}

function createFacade({
  user, interfaceValues: personalValues = PERSONAL_VALUES, sharedValues = SHARED_VALUES,
  revision = 4, followGM = false, presets = [], interfaceDefinitions = [], scenario = {}
} = {}) {
  const target = appearanceTargetFor(user);
  const state = {
    followGM,
    revision,
    personal: clone(personalValues),
    shared: clone(sharedValues),
    applies: [],
    registers: [],
    removed: [],
    presets: clone(presets),
    listeners: new Set(),
    failNextApply: null,
    failNextRegister: null,
    scenario: clone(scenario)
  };

  function read() {
    if (target.kind === "viewer") {
      return {
        stored: null,
        effectiveInput: { followGM: state.followGM, interface: clone(state.personal) },
        revision: state.revision,
        diagnostics: []
      };
    }
    return {
      stored: null,
      effectiveInput: { interface: clone(state.shared) },
      revision: state.revision,
      diagnostics: []
    };
  }

  function resolve({ target: requested, draft = null } = {}) {
    const patch = draft?.set ?? {};
    const following = requested?.kind === "viewer"
      ? (typeof patch.followGM === "boolean" ? patch.followGM : state.followGM)
      : false;
    let values = clone(requested?.kind === "viewer" && following
      ? state.shared
      : (requested?.kind === "viewer" ? state.personal : state.shared));
    if (patch.interface) values = mergeInterface(values, patch.interface);
    const resolved = resolveValues(values, state.scenario);
    return {
      domain: requested?.kind === "viewer" ? "viewer" : "interface",
      value: requested?.kind === "viewer" ? { interface: resolved.value } : resolved.value,
      diagnostics: [...(state.scenario.diagnostics ?? []), ...resolved.diagnostics],
      dependencies: {},
      requestedIds: {},
      key: "fake"
    };
  }

  async function apply(request) {
    state.applies.push(clone(request));
    if (state.failNextApply) {
      const error = state.failNextApply;
      state.failNextApply = null;
      return { ok: false, changed: false, revision: state.revision, error: clone(error) };
    }
    if (request.expectedRevision !== state.revision) {
      return {
        ok: false, changed: false, revision: state.revision,
        error: { code: "staleRevision", message: "stale revision" }
      };
    }
    const patch = request.patch?.set ?? {};
    if (target.kind === "viewer" && typeof patch.followGM === "boolean") {
      state.followGM = patch.followGM;
    }
    if (patch.interface) {
      state.personal = target.kind === "viewer"
        ? mergeInterface(state.personal, patch.interface)
        : state.personal;
      if (target.kind !== "viewer") state.shared = mergeInterface(state.shared, patch.interface);
    }
    state.revision += 1;
    return { ok: true, changed: true, revision: state.revision, diagnostics: [] };
  }

  const api = {
    settings: { read, apply },
    resolve,
    presets: {
      list: () => clone(state.presets),
      register: async (preset, options) => {
        if (state.failNextRegister) {
          const error = state.failNextRegister;
          state.failNextRegister = null;
          throw Object.assign(new Error(error.message), error);
        }
        state.registers.push({ preset: clone(preset), options: clone(options) });
        state.presets = [...state.presets.filter(entry => entry.id !== preset.id), clone(preset)];
        return clone(preset);
      },
      remove: async id => {
        state.removed.push(id);
        state.presets = state.presets.filter(entry => entry.id !== id);
        return true;
      }
    },
    definitions: {
      list: ({ kind } = {}) => [],
      get: (kind, id) => {
        if (kind === "interface") return clone(interfaceDefinitions.find(entry => entry.id === id) ?? null);
        return null;
      }
    },
    subscribe(options, listener) {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    }
  };

  return {
    api,
    state,
    target,
    bumpRevision() { state.revision += 1; },
    emit() { for (const listener of [...state.listeners]) listener({ type: "settings", targets: [target] }); }
  };
}

function translate(key, data) {
  const template = STRINGS[key] ?? key;
  return data
    ? template.replace(/\{([^{}]+)\}/g, (whole, name) => (data[name] === undefined ? whole : String(data[name])))
    : template;
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[character]);
}

function mountPanel(facade, user, options = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const previews = [];
  const closes = [];
  const panel = new AppearancePanel({
    appearance: facade.api,
    user,
    t: translate,
    escape: escapeHTML,
    onPreview: value => previews.push(value),
    onRequestClose: () => closes.push(true),
    backgroundTarget: options.backgroundTarget ?? null,
    getSceneName: options.getSceneName ?? (() => "Harbor")
  });
  panel.mount(host);
  return { panel, host, previews, closes };
}

function click(element) {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

function dblclick(element) {
  element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
}

function change(element) {
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

function input(element) {
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function keydown(element, key) {
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

function preset(id, label, values, extra = {}) {
  return { version: 1, id, label, values: { interface: values }, unset: [], ...extra };
}

test("targets: GMs edit the shared interface, players edit themselves", () => {
  assert.deepEqual(appearanceTargetFor({ id: "gm1", isGM: true }), { kind: "shared-interface" });
  assert.deepEqual(appearanceTargetFor({ id: "alex", isGM: false }), { kind: "viewer", userId: "alex" });
});

test("follow state prefers the explicit flag and falls back to background mode", () => {
  assert.equal(followStateFor({ effectiveInput: { followGM: false, backgroundMode: "follow-shared" } }), false);
  assert.equal(followStateFor({ effectiveInput: { followGM: true, backgroundMode: "personal" } }), true);
  assert.equal(followStateFor({ effectiveInput: { backgroundMode: "follow-shared" } }), true);
  assert.equal(followStateFor({ effectiveInput: { backgroundMode: "personal" } }), false);
  assert.equal(followStateFor({}), false);
});

test("interfaceSettingsFromResolved returns complete literals without mutating input", () => {
  const resolved = {
    definitionId: "journalinator:interface-stylized",
    mode: "light",
    roles: Object.fromEntries(ROLES.map((role, index) => [role, `#00000${index}`.slice(0, 7)])),
    semantic: {
      success: "#102030", warning: "#405060", danger: "#708090", privateWorkspace: "#a0b0c0"
    },
    live: { source: "viewer", surfaceRole: "surface", accentRole: "accent" }
  };
  const before = JSON.stringify(resolved);
  const settings = interfaceSettingsFromResolved(resolved);
  assert.equal(JSON.stringify(resolved), before);
  assert.equal(settings.mode, "light");
  assert.equal(settings.definitionId, resolved.definitionId);
  assert.equal(Object.keys(settings.roles).length, 8);
  assert.equal(Object.keys(settings.semantic).length, 4);
  for (const role of ROLES) assert.equal(settings.roles[role].type, "literal");
  for (const role of SEMANTIC) assert.equal(settings.semantic[role].type, "literal");
  assert.deepEqual(settings.live, resolved.live);
  assert.notEqual(settings.live, resolved.live);
});

test("compact shell: anchored menu, visible tabs/utilities, no rail/footer/token strip", () => {
  const gm = { id: "gm1", isGM: true };
  const facade = createFacade({ user: gm });
  const { panel, host, previews } = mountPanel(facade, gm);

  const menu = host.querySelector(".jn-ap-menu");
  assert.ok(menu);
  assert.ok(menu.classList.contains("jn-ap-panel"));
  assert.equal(menu.querySelector(".jn-ap-rail"), null);
  assert.equal(menu.querySelector(".jn-ap-footer"), null);
  assert.equal(menu.querySelector(".jn-ap-token-strip"), null);
  assert.equal(menu.querySelector(".jn-ap-main"), null);
  assert.equal(menu.querySelector(".jn-ap-body"), null);
  assert.equal(menu.querySelector(".jn-ap-tabs").getAttribute("role"), "tablist");
  assert.equal(menu.querySelectorAll('[role="tab"]').length, 2);
  assert.ok(menu.querySelector(".jn-ap-content"));
  assert.ok(menu.querySelector('[data-ap-action="scene"]'));
  assert.equal(menu.querySelector('[data-ap-action="scene"]').getAttribute("aria-pressed"), "false");
  assert.ok(menu.querySelector('[data-ap-action="new"]'));
  assert.equal(menu.querySelector('[data-ap-action="notices"]'), null, "no notices button when clean");
  assert.equal(menu.querySelector('[data-ap-action="save"]'), null);
  assert.equal(menu.querySelector('[data-ap-action="cancel"]'), null);
  assert.equal(menu.querySelector('[data-ap-action="revert"]'), null);
  assert.equal(menu.querySelector('[data-ap-action="reset-defaults"]'), null);

  assert.ok(host.querySelector('[data-ap-preset="builtin:dark"]'));
  assert.ok(host.querySelector('[data-ap-preset="builtin:light"]'));
  assert.equal(host.querySelectorAll("[data-ap-swatch-role]").length, 0, "built-ins are not editable");
  assert.ok(host.querySelector('[data-ap-preset="builtin:dark"] .jn-ap-lock'));
  assert.equal(previews.at(-1).roles.accent, hexOf(SHARED_VALUES.roles.accent));
});

test("active built-in row is highlighted and sealed", () => {
  const gm = { id: "gm1", isGM: true };
  const facade = createFacade({ user: gm });
  const { host } = mountPanel(facade, gm);

  const active = host.querySelector('[data-ap-preset="builtin:dark"]');
  assert.equal(active.getAttribute("aria-pressed"), "true");
  assert.ok(active.closest(".jn-ap-look").classList.contains("is-selected"));
  assert.equal(active.closest(".jn-ap-look").querySelector(".jn-ap-look-more"), null);
});

test("player Follow hides tabs/utilities/content and preserves personal choices", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player, followGM: true });
  const { panel, host, previews } = mountPanel(facade, player);

  assert.equal(host.querySelector(".jn-ap-follow").hidden, false);
  assert.equal(host.querySelector(".jn-ap-tabs").hidden, true);
  assert.equal(host.querySelector(".jn-ap-utilities").hidden, true);
  assert.equal(host.querySelector(".jn-ap-content").hidden, true);
  assert.equal(previews.at(-1).roles.accent, hexOf(SHARED_VALUES.roles.accent));

  const toggle = host.querySelector('[data-ap-action="follow"]');
  toggle.checked = false;
  change(toggle);
  await panel.save();

  assert.equal(host.querySelector(".jn-ap-tabs").hidden, false);
  assert.equal(host.querySelector(".jn-ap-utilities").hidden, false);
  assert.equal(host.querySelector(".jn-ap-content").hidden, false);
  assert.equal(previews.at(-1).roles.accent, hexOf(PERSONAL_VALUES.roles.accent));
  assert.equal(facade.state.applies.length, 1, "only the follow flag was written");
  assert.deepEqual(facade.state.applies[0].patch, { set: { followGM: false }, unset: [] });
});

test("rail lists personal looks with editable swatches and a labelled overflow", () => {
  const player = { id: "alex", isGM: false };
  const presets = [preset("user-alex:look-9", "Saved look", interfaceValues({ mode: "light" }))];
  const facade = createFacade({ user: player, presets });
  const { host } = mountPanel(facade, player);

  const personal = host.querySelector('[data-ap-preset="user-alex:look-9"]');
  assert.ok(personal);
  assert.match(personal.textContent, /Saved look/);
  assert.equal(personal.getAttribute("aria-pressed"), "false");
  assert.equal(personal.closest(".jn-ap-look").querySelectorAll("[data-ap-swatch-role]").length, 8);
  const more = personal.closest(".jn-ap-look").querySelector(".jn-ap-look-more");
  assert.ok(more);
  assert.match(more.getAttribute("aria-label"), /Saved look/);
  assert.equal(personal.closest(".jn-ap-look").querySelector(".jn-ap-lock"), null);
});

test("sealed built-in looks use shipped defaults rather than saved colours", () => {
  const player = { id: "alex", isGM: false };
  const interfaceDefinitions = [{
    schemaVersion: 1,
    id: "journalinator:interface-stylized",
    provider: "journalinator",
    kind: "interface",
    label: "Stylized interface",
    labelKey: null,
    preview: null,
    defaults: { mode: "dark", roles: SHIPPED_VALUES.roles, semantic: SHIPPED_VALUES.semantic, live: null }
  }];
  const facade = createFacade({ user: player, interfaceDefinitions });
  const { host } = mountPanel(facade, player);

  const swatch = host.querySelector('[data-ap-preset="builtin:dark"]')
    .closest(".jn-ap-look").querySelector(".jn-ap-swatch");
  assert.equal(swatch.style.getPropertyValue("--jn-ap-swatch-color"), "#050505");
  assert.notEqual(swatch.style.getPropertyValue("--jn-ap-swatch-color"), hexOf(PERSONAL_VALUES.roles.base));
});

test("selecting a built-in autosaves with the expected revision and never mutates it", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player, revision: 4, interfaceDefinitions: [{
    schemaVersion: 1, id: "journalinator:interface-parchment", provider: "journalinator",
    kind: "interface", label: "Parchment", defaults: { mode: "light", roles: SHARED_VALUES.roles }
  }] });
  const { panel, host, previews } = mountPanel(facade, player);

  click(host.querySelector('[data-ap-preset="builtin:light"]'));
  await panel.save();

  assert.equal(facade.state.applies.length, 1);
  assert.equal(facade.state.applies[0].expectedRevision, 4);
  assert.equal(facade.state.applies[0].patch.set.interface.mode, "light");
  assert.equal(facade.state.registers.length, 0);
  assert.equal(panel.selectedPresetId, "builtin:light");
  assert.equal(host.querySelector('[data-ap-preset="builtin:light"]').getAttribute("aria-pressed"), "true");
  assert.equal(previews.at(-1).mode, "light");
  assert.equal(panel.isDirty(), false);
});

test("New copies the effective look, registers persist:true and selects it without mutating built-ins", async () => {
  const player = { id: "alex", isGM: false };
  const presets = [preset("user-alex:look-1", "Existing", PERSONAL_VALUES)];
  const facade = createFacade({
    user: player,
    presets,
    scenario: {
      liveTokens: {
        base: "#223344", panel: "#2b3c4d", raised: "#344455", control: "#3d4c5b",
        text: "#eeeeee", mutedText: "#bbbbbb", border: "#556677", accent: "#6699cc"
      }
    }
  });
  const { panel, host } = mountPanel(facade, player);
  const builtinBefore = host.querySelector('[data-ap-preset="builtin:dark"]').closest(".jn-ap-look")
    .querySelector(".jn-ap-swatch").style.getPropertyValue("--jn-ap-swatch-color");

  panel.toggleScene(true);
  await panel.save();
  click(host.querySelector('[data-ap-action="new"]'));
  await panel.save();

  assert.match(panel.selectedPresetId, /^user-alex:look-/);
  const registered = facade.state.registers.at(-1);
  assert.equal(registered.options.persist, true);
  assert.equal(registered.preset.id, panel.selectedPresetId);
  assert.equal(registered.preset.values.interface.roles.base.value, "#223344",
    "scene-derived effective colours are copied");
  assert.equal(registered.preset.values.interface.live, null);
  assert.equal(panel.sceneOn, false);
  assert.equal(facade.state.registers.every(entry => !entry.preset.id.startsWith("builtin:")), true);
  assert.equal(host.querySelector('[data-ap-preset="builtin:dark"]').closest(".jn-ap-look")
    .querySelector(".jn-ap-swatch").style.getPropertyValue("--jn-ap-swatch-color"),
  builtinBefore, "the built-in is unchanged");
  assert.equal(panel.isDirty(), false);
});

test("personal colour edits paint live and autosave to settings and the personal preset", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player, revision: 7 });
  const { panel, host, previews } = mountPanel(facade, player);

  panel.newLook();
  await panel.save();
  const newId = panel.selectedPresetId;
  const registerCount = facade.state.registers.length;

  const swatch = host.querySelector(`[data-ap-swatch-preset="${newId}"][data-ap-swatch-role="accent"]`);
  click(swatch);
  const editor = host.querySelector(".jn-ap-color-editor");
  assert.equal(editor.hidden, false);
  assert.equal(editor.getAttribute("role"), "dialog");
  assert.ok(editor.querySelector('input[type="color"]'));
  assert.ok(editor.querySelector("[data-ap-color-hex]"));

  const hex = editor.querySelector("[data-ap-color-hex]");
  hex.value = "#123456";
  input(hex);
  assert.equal(previews.at(-1).roles.accent, "#123456", "paint is live");
  await panel.save();

  const editApply = facade.state.applies.at(-1);
  assert.equal(editApply.expectedRevision, 8, "the current expected revision after New");
  assert.equal(editApply.patch.set.interface.roles.accent.value, "#123456");
  assert.deepEqual(editApply.patch.unset, []);
  assert.equal(facade.state.registers.length, registerCount + 1);
  const updated = facade.state.registers.at(-1);
  assert.equal(updated.options.persist, true);
  assert.equal(updated.preset.values.interface.roles.accent.value, "#123456");
  assert.equal(panel.isDirty(), false);
});

test("colour editor undo/redo writes the restored value and resets on close", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host } = mountPanel(facade, player);
  panel.newLook();
  await panel.save();
  const id = panel.selectedPresetId;
  click(host.querySelector(`[data-ap-swatch-preset="${id}"][data-ap-swatch-role="accent"]`));

  const first = host.querySelector("[data-ap-color-hex]");
  first.value = "#111111";
  input(first);
  await panel.save();
  const second = host.querySelector("[data-ap-color-hex]");
  second.value = "#222222";
  input(second);
  await panel.save();
  const appliesBeforeUndo = facade.state.applies.length;

  click(host.querySelector('[data-ap-action="color-undo"]'));
  await panel.save();
  assert.equal(facade.state.applies.length, appliesBeforeUndo + 1);
  assert.equal(facade.state.applies.at(-1).patch.set.interface.roles.accent.value, "#111111");
  assert.equal(panel.draft.values.roles.accent.value, "#111111", "undo writes the restored value");

  click(host.querySelector('[data-ap-action="color-redo"]'));
  await panel.save();
  assert.equal(facade.state.applies.at(-1).patch.set.interface.roles.accent.value, "#222222");

  click(host.querySelector('[data-ap-action="color-done"]'));
  assert.equal(panel.hasOpenPopover(), false);
  assert.equal(panel.colorHistory, null);
});

test("a rejected write recovers the last persisted value, shows Retry and stays open", async () => {
  const player = { id: "alex", isGM: false };
  const presets = [preset("user-alex:look-1", "Saved", PERSONAL_VALUES)];
  const facade = createFacade({ user: player, presets, revision: 2 });
  const { panel, host } = mountPanel(facade, player);
  click(host.querySelector('[data-ap-preset="user-alex:look-1"]'));
  await panel.save();
  const persistedAccent = panel.baseValues.roles.accent.value;

  facade.state.failNextApply = { code: "conflict", message: "denied" };
  click(host.querySelector('[data-ap-swatch-preset="user-alex:look-1"][data-ap-swatch-role="accent"]'));
  const hex = host.querySelector("[data-ap-color-hex]");
  hex.value = "#abcdef";
  input(hex);
  await panel.save();

  const error = host.querySelector(".jn-ap-error");
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /Could not save/);
  assert.match(error.textContent, /conflict/);
  assert.ok(error.querySelector('[data-ap-action="retry"]'));
  assert.ok(host.querySelector(".jn-ap-menu"), "the menu stays open");
  assert.equal(panel.draft.values.roles.accent.value, persistedAccent, "last persisted value recovered");
  assert.equal(panel.isDirty(), false);
  assert.equal(host.querySelector(".jn-ap-content").hidden, false);

  click(error.querySelector('[data-ap-action="retry"]'));
  await panel.save();
  assert.equal(facade.state.applies.at(-1).patch.set.interface.roles.accent.value, "#abcdef");
  assert.equal(host.querySelector(".jn-ap-error").hidden, true);
  assert.equal(panel.draft.values.roles.accent.value, "#abcdef");
});

test("notices appear only when needed and carry human-readable diagnostics", () => {
  const gm = { id: "gm1", isGM: true };
  const clean = mountPanel(createFacade({ user: gm }), gm);
  assert.equal(clean.host.querySelector('[data-ap-action="notices"]'), null);

  const facade = createFacade({
    user: gm,
    scenario: {
      diagnostics: [
        { code: "contrast-adjusted", path: "/interface/roles/text/base", message: "text adjusted to reach 4.5" },
        { code: "missing-definition", path: "/interface/roles/accent", message: "missing interface definition x" }
      ]
    }
  });
  const { host } = mountPanel(facade, gm);
  const button = host.querySelector('[data-ap-action="notices"]');
  assert.ok(button);
  assert.match(button.textContent, /2/);
  assert.equal(button.getAttribute("aria-expanded"), "false");
  click(button);
  const notices = host.querySelector(".jn-ap-notices");
  assert.equal(notices.hidden, false);
  assert.match(notices.textContent, /Contrast adjusted/);
  assert.match(notices.textContent, /Text/);
  assert.match(notices.textContent, /Base/);
  assert.match(notices.textContent, /missing interface definition x/);
  assert.match(notices.textContent, /missing-definition/);
});

test("scene toggle dims other looks and clicking one turns scene off in a single update", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({
    user: player,
    scenario: {
      liveTokens: { base: "#223344", panel: "#2b3c4d", raised: "#344455", control: "#3d4c5b", accent: "#6699cc" }
    }
  });
  const { panel, host, previews } = mountPanel(facade, player);

  const scene = host.querySelector('[data-ap-action="scene"]');
  click(scene);
  await panel.save();
  assert.equal(panel.sceneOn, true);
  assert.equal(host.querySelector('[data-ap-action="scene"]').getAttribute("aria-pressed"), "true");
  assert.ok(host.querySelector('[data-ap-preset="builtin:dark"]').closest(".jn-ap-look").classList.contains("is-selected"));
  assert.ok(host.querySelector('[data-ap-preset="builtin:light"]').closest(".jn-ap-look").classList.contains("is-dimmed"));
  assert.equal(previews.at(-1).tokens.base, "#223344");

  const appliesBefore = facade.state.applies.length;
  click(host.querySelector('[data-ap-preset="builtin:light"]'));
  await panel.save();
  assert.equal(facade.state.applies.length, appliesBefore + 1, "one coherent update");
  const request = facade.state.applies.at(-1);
  assert.equal(request.patch.set.interface.live, null);
  assert.equal(request.patch.set.interface.mode, "light");
  assert.equal(panel.sceneOn, false);
  assert.equal(host.querySelector(".jn-ap-look.is-dimmed"), null);
});

test("scene fallback and loading states live behind the notices button", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player, scenario: { liveFallback: true } });
  const { panel, host } = mountPanel(facade, player);
  click(host.querySelector('[data-ap-action="scene"]'));
  await panel.save();

  const button = host.querySelector('[data-ap-action="notices"]');
  assert.ok(button);
  click(button);
  assert.equal(host.querySelector(".jn-ap-notices").textContent.includes(STRINGS["JN.Appearance.SceneFallback"]), true);
  click(host.querySelector('[data-ap-action="notices"]'));
  assert.equal(host.querySelector(".jn-ap-notices").hidden, true);

  facade.api.palettes = { status: () => ({ viewer: { status: "loading", hasPalette: false }, world: null }) };
  panel.toggleScene(true);
  await panel.save();
  const next = host.querySelector('[data-ap-action="notices"]');
  click(next);
  assert.match(host.querySelector(".jn-ap-notices").textContent, /Loading/);
});

test("rename works by double-click and by the explicit overflow action", async () => {
  const player = { id: "alex", isGM: false };
  const presets = [preset("user-alex:look-4", "Old name", PERSONAL_VALUES)];
  const facade = createFacade({ user: player, presets });
  const { panel, host } = mountPanel(facade, player);

  const row = host.querySelector('[data-ap-look-row="user-alex:look-4"]');
  dblclick(row.querySelector(".jn-ap-look-main"));
  const rename = host.querySelector("[data-ap-rename-input]");
  assert.ok(rename);
  rename.value = "New name";
  input(rename);
  keydown(rename, "Enter");
  await panel.save();

  assert.equal(facade.state.registers.at(-1).options.persist, true);
  assert.equal(facade.state.registers.at(-1).preset.label, "New name");
  assert.match(host.textContent, /New name/);

  click(host.querySelector('[data-ap-look-row="user-alex:look-4"] .jn-ap-look-more'));
  click(host.querySelector('[data-ap-action="preset-rename"]'));
  const second = host.querySelector("[data-ap-rename-input]");
  second.value = "Second name";
  input(second);
  click(host.querySelector('[data-ap-action="preset-rename-save"]'));
  await panel.save();
  assert.equal(facade.state.registers.at(-1).preset.label, "Second name");
});

test("delete uses a labelled overflow action with confirmation and never restyles surfaces", async () => {
  const player = { id: "alex", isGM: false };
  const presets = [preset("user-alex:look-2", "Remove me", PERSONAL_VALUES)];
  const facade = createFacade({ user: player, presets });
  const { panel, host, previews } = mountPanel(facade, player);
  const previewCount = previews.length;

  click(host.querySelector('[data-ap-look-row="user-alex:look-2"] .jn-ap-look-more'));
  click(host.querySelector('[data-ap-action="preset-delete"]'));
  const confirm = host.querySelector(".jn-ap-inline-confirm");
  assert.ok(confirm);
  assert.match(confirm.textContent, /Remove me/);
  assert.equal(facade.state.removed.length, 0, "nothing happens before confirmation");
  click(host.querySelector('[data-ap-action="preset-delete-confirm"]'));
  await panel.save();

  assert.deepEqual(facade.state.removed, ["user-alex:look-2"]);
  assert.equal(host.querySelector('[data-ap-preset="user-alex:look-2"]'), null);
  assert.equal(previews.length, previewCount, "removing a preset does not restyle the target");
});

test("built-in looks cannot be edited or deleted", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host } = mountPanel(facade, player);
  click(host.querySelector('[data-ap-preset="builtin:light"]'));
  await panel.save();

  assert.equal(panel.canEditSelected(), false);
  assert.equal(host.querySelector("[data-ap-swatch-role]"), null);
  assert.equal(host.querySelector('[data-ap-preset="builtin:light"]').closest(".jn-ap-look").querySelector(".jn-ap-look-more"), null);
  panel.applyColor("accent", "#010203");
  await panel.save();
  assert.equal(facade.state.applies.at(-1).patch.set.interface.roles.accent.value,
    hexOf(PERSONAL_VALUES.roles.accent));
  assert.equal(facade.state.registers.length, 0);
});

test("Escape closes the colour editor before the menu", () => {
  const player = { id: "alex", isGM: false };
  const presets = [preset("user-alex:look-3", "Saved", PERSONAL_VALUES)];
  const facade = createFacade({ user: player, presets });
  const { panel, host, closes } = mountPanel(facade, player);
  click(host.querySelector('[data-ap-swatch-preset="user-alex:look-3"][data-ap-swatch-role="accent"]'));
  assert.equal(panel.hasOpenPopover(), true);
  keydown(host.querySelector(".jn-ap-menu"), "Escape");
  assert.equal(panel.hasOpenPopover(), false);
  assert.equal(closes.length, 0);
});

test("rerender preserves focus, scroll and the open menu state", async () => {
  const player = { id: "alex", isGM: false };
  const presets = [preset("user-alex:look-6", "Saved", PERSONAL_VALUES)];
  const facade = createFacade({ user: player, presets });
  const { panel, host } = mountPanel(facade, player);
  click(host.querySelector('[data-ap-swatch-preset="user-alex:look-6"][data-ap-swatch-role="accent"]'));
  const field = host.querySelector("[data-ap-color-hex]");
  field.focus();
  host.querySelector(".jn-ap-content").scrollTop = 42;

  panel.render();
  const next = host.querySelector("[data-ap-color-hex]");
  assert.equal(document.activeElement, next);
  assert.equal(host.querySelector(".jn-ap-content").scrollTop, 42);
  assert.equal(host.querySelector(".jn-ap-color-editor").hidden, false);

  panel.destroy();
  assert.equal(host.querySelector(".jn-ap-menu"), null);
});

test("compatibility save/cancel/revert/reset do not crash or render footer controls", async () => {
  const player = { id: "alex", isGM: false };
  const facade = createFacade({ user: player });
  const { panel, host, closes } = mountPanel(facade, player);
  await panel.save();
  panel.revert();
  panel.resetDefaults();
  await panel.save();
  assert.equal(host.querySelector(".jn-ap-footer"), null);
  assert.equal(host.querySelector('[data-ap-action="save"]'), null);
  panel.cancel();
  assert.equal(closes.length, 1);
});

test("discarding a failed operation keeps the persisted personal look", async () => {
  const player = { id: "alex", isGM: false };
  const presets = [preset("user-alex:look-8", "Saved", PERSONAL_VALUES)];
  const facade = createFacade({ user: player, presets });
  const { panel, host, previews } = mountPanel(facade, player);
  click(host.querySelector('[data-ap-preset="user-alex:look-8"]'));
  await panel.save();
  facade.state.failNextApply = { code: "conflict", message: "denied" };
  panel.applyColor("accent", "#ff0000");
  await panel.save();
  assert.equal(panel.draft.values.roles.accent.value, hexOf(PERSONAL_VALUES.roles.accent));
  panel.discardActiveDraft();
  assert.equal(previews.at(-1).roles.accent, hexOf(PERSONAL_VALUES.roles.accent));
  assert.equal(host.querySelector(".jn-ap-error").hidden, true);
});
