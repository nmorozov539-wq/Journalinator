/**
 * Characterization for the personal-preset overflow submenu shared by the legacy pen preset
 * list and the canonical link preset popover. Both paths render the same
 * `.jn-link-preset-actions` menu mechanics: one open menu per host, aria-expanded sync,
 * prevented/stopped clicks, and rename/delete dispatch by preset id.
 */
import test, { afterEach } from "node:test";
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

let promptValue = null;
let confirmValue = true;
let promptCalls = 0;
let confirmCalls = 0;
globalThis.foundry = {
  utils: {
    escapeHTML: value => String(value ?? "").replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`)
  },
  applications: {
    api: {
      DialogV2: {
        prompt: async () => { promptCalls += 1; return promptValue; },
        confirm: async () => { confirmCalls += 1; return confirmValue; }
      }
    }
  }
};
globalThis.game = { user: { id: "u1" } };

const { normalizePenStyle } = await import("../scripts/link-pen.mjs");
const { renderPresetList, bindPresetList } = await import("../scripts/app/pen-presets-ui.mjs");
const { createInspectorController } = await import("../scripts/app/canvas/inspector.mjs");

const click = target => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  const dispatched = target.dispatchEvent(event);
  return { event, dispatched };
};
const flush = async () => {
  for (let index = 0; index < 16; index += 1) await Promise.resolve();
};

afterEach(() => {
  document.body.replaceChildren();
  promptValue = null;
  confirmValue = true;
  promptCalls = 0;
  confirmCalls = 0;
});

function penHost() {
  const pen = {
    current: normalizePenStyle({}),
    presets: [
      {
        id: "mine-a",
        name: "Mine A",
        style: normalizePenStyle({
          material: "double", thickness: 3.4, slack: 0.16, pattern: "interrupted", ends: "loose"
        })
      },
      {
        id: "mine-b",
        name: "Mine B",
        style: normalizePenStyle({ material: "linen", thickness: 7, slack: 0.09 })
      }
    ]
  };
  const host = document.createElement("div");
  host.innerHTML = renderPresetList({
    pen,
    current: pen.current,
    builtInLabel: id => id,
    t: key => key,
    esc: value => value,
    saveReason: "Select one link"
  });
  document.body.append(host);
  return host;
}

const DEFAULT_LINK_VALUES = {
  materialId: "journalinator:link-linen",
  thickness: 2.6,
  hang: 0.09,
  color: { type: "literal", value: "#b85d4d" },
  secondaryColor: { type: "literal", value: "#c7a45e" },
  pattern: "continuous",
  ends: "standard"
};

function personalPreset(id, label, accent) {
  return {
    version: 1,
    id,
    label,
    values: {
      link: {
        ...DEFAULT_LINK_VALUES,
        color: { type: "literal", value: accent }
      }
    },
    unset: []
  };
}

function canonicalHarness({ registerError = null } = {}) {
  const presets = [
    personalPreset("user-u1:link-a", "Mine A", "#aa3333"),
    personalPreset("user-u1:link-b", "Mine B", "#3333aa")
  ];
  const calls = { register: [], remove: [] };
  const service = {
    list: () => presets.map(preset => structuredClone(preset)),
    register: async (preset, options = {}) => {
      if (registerError) throw registerError;
      calls.register.push({ preset: structuredClone(preset), options });
      const index = presets.findIndex(entry => entry.id === preset.id);
      if (index >= 0) presets[index] = structuredClone(preset);
      else presets.push(structuredClone(preset));
      return structuredClone(preset);
    },
    remove: async id => {
      calls.remove.push(id);
      const index = presets.findIndex(entry => entry.id === id);
      if (index < 0) return false;
      presets.splice(index, 1);
      return true;
    }
  };
  const container = document.createElement("div");
  const host = {
    root: container,
    callbacks: {},
    appearance: {
      presets: service,
      definitions: { list: () => [] },
      renderers: {}
    },
    selectedLinkId: null,
    linksById: new Map(),
    notes: []
  };
  const target = {
    kind: "link",
    link: { id: "link-a", appearance: { values: { link: { ...DEFAULT_LINK_VALUES } } } },
    canonical: true,
    values: {
      materialId: "journalinator:link-linen",
      thickness: 2.6,
      hang: 0.09,
      color: "#b85d4d",
      secondaryColor: "#c7a45e",
      pattern: "continuous",
      ends: "standard"
    },
    update() {}
  };
  const inspector = createInspectorController(host);
  const payload = inspector.linkPopover("presets", target);
  assert.ok(payload, "canonical presets popover is available");
  container.innerHTML = payload.html;
  payload.bind(container);
  document.body.append(container);
  return {
    container,
    calls,
    presets,
    row: id => container.querySelector(`.jn-link-preset-row[data-preset-id="${id}"]`)
  };
}

test("legacy pen preset overflow menus toggle, close siblings and dispatch callbacks by id", () => {
  const host = penHost();
  const calls = { rename: [], remove: [] };
  bindPresetList(host, {
    apply() {},
    rename: id => calls.rename.push(id),
    remove: id => calls.remove.push(id)
  });

  const rowA = host.querySelector('.jn-link-preset-row[data-preset-id="mine-a"]');
  const rowB = host.querySelector('.jn-link-preset-row[data-preset-id="mine-b"]');
  const moreA = rowA.querySelector("[data-preset-more]");
  const moreB = rowB.querySelector("[data-preset-more]");
  const actionsA = rowA.querySelector(".jn-link-preset-actions");
  const actionsB = rowB.querySelector(".jn-link-preset-actions");
  assert.equal(actionsA.hidden, true);
  assert.equal(actionsB.hidden, true);
  assert.equal(moreA.getAttribute("aria-expanded"), "false");

  let bubbled = 0;
  host.addEventListener("click", () => { bubbled += 1; });
  const first = click(moreA);
  assert.equal(first.event.defaultPrevented, true, "menu trigger prevents the native click");
  assert.equal(first.dispatched, false, "menu trigger cancels the click event");
  assert.equal(bubbled, 0, "menu trigger does not bubble");
  assert.equal(actionsA.hidden, false);
  assert.equal(moreA.getAttribute("aria-expanded"), "true");

  const second = click(moreB);
  assert.equal(second.event.defaultPrevented, true);
  assert.equal(bubbled, 0);
  assert.equal(actionsA.hidden, true, "opening another row closes the first menu");
  assert.equal(moreA.getAttribute("aria-expanded"), "false");
  assert.equal(actionsB.hidden, false);
  assert.equal(moreB.getAttribute("aria-expanded"), "true");

  click(moreB);
  assert.equal(actionsB.hidden, true, "clicking the open trigger closes its menu");
  assert.equal(moreB.getAttribute("aria-expanded"), "false");

  click(rowA.querySelector("[data-preset-rename]"));
  click(rowA.querySelector("[data-preset-delete]"));
  assert.deepEqual(calls.rename, ["mine-a"]);
  assert.deepEqual(calls.remove, ["mine-a"]);
  assert.equal(bubbled, 0, "submenu actions do not bubble");

  bindPresetList(host, {
    apply() {},
    rename: id => calls.rename.push(id),
    remove: id => calls.remove.push(id)
  });
  click(rowA.querySelector("[data-preset-rename]"));
  click(rowA.querySelector("[data-preset-delete]"));
  assert.deepEqual(calls.rename, ["mine-a", "mine-a"], "rebinding replaces, not duplicates, menu handlers");
  assert.deepEqual(calls.remove, ["mine-a", "mine-a"], "rebinding replaces, not duplicates, menu handlers");
});

test("legacy pen preset overflow tolerates missing callbacks and menu containers", () => {
  const host = penHost();
  bindPresetList(host, { apply() {} });
  const row = host.querySelector('.jn-link-preset-row[data-preset-id="mine-a"]');
  assert.doesNotThrow(() => click(row.querySelector("[data-preset-rename]")));
  assert.doesNotThrow(() => click(row.querySelector("[data-preset-delete]")));

  const actions = row.querySelector(".jn-link-preset-actions");
  actions.remove();
  const more = row.querySelector("[data-preset-more]");
  const result = click(more);
  assert.equal(result.event.defaultPrevented, true);
  assert.equal(result.dispatched, false);
  assert.equal(more.getAttribute("aria-expanded"), "false", "a malformed row leaves trigger state alone");
});

test("canonical link preset overflow menus toggle, close siblings and run async actions", async () => {
  promptValue = "Renamed A";
  const harness = canonicalHarness();
  const rowA = harness.row("user-u1:link-a");
  const rowB = harness.row("user-u1:link-b");
  assert.ok(rowA && rowB);
  const moreA = rowA.querySelector("[data-preset-more]");
  const moreB = rowB.querySelector("[data-preset-more]");
  const actionsA = rowA.querySelector(".jn-link-preset-actions");
  const actionsB = rowB.querySelector(".jn-link-preset-actions");
  assert.equal(actionsA.hidden, true);
  assert.equal(actionsB.hidden, true);

  let bubbled = 0;
  harness.container.addEventListener("click", () => { bubbled += 1; });
  const first = click(moreA);
  assert.equal(first.event.defaultPrevented, true);
  assert.equal(first.dispatched, false);
  assert.equal(bubbled, 0);
  assert.equal(actionsA.hidden, false);
  assert.equal(moreA.getAttribute("aria-expanded"), "true");

  click(moreB);
  assert.equal(actionsA.hidden, true);
  assert.equal(moreA.getAttribute("aria-expanded"), "false");
  assert.equal(actionsB.hidden, false);
  assert.equal(moreB.getAttribute("aria-expanded"), "true");
  assert.equal(bubbled, 0);

  click(rowA.querySelector("[data-preset-rename]"));
  await flush();
  assert.equal(promptCalls, 1);
  assert.equal(harness.calls.register.length, 1);
  assert.equal(harness.calls.register[0].preset.id, "user-u1:link-a");
  assert.equal(harness.calls.register[0].preset.label, "Renamed A");
  assert.deepEqual(harness.calls.register[0].options, { persist: true });
  const redrawnA = harness.row("user-u1:link-a");
  assert.equal(redrawnA.querySelector(".jn-link-preset-actions").hidden, true,
    "redraw after rename resets menu state");
  assert.equal(redrawnA.querySelector("[data-preset-more]").getAttribute("aria-expanded"), "false");

  confirmValue = true;
  click(harness.row("user-u1:link-b").querySelector("[data-preset-delete]"));
  await flush();
  assert.equal(confirmCalls, 1);
  assert.deepEqual(harness.calls.remove, ["user-u1:link-b"]);
  assert.equal(harness.row("user-u1:link-b"), null, "deleted preset is removed on redraw");
  assert.equal(confirmCalls, 1);
});

test("canonical link preset overflow contains malformed rows, stale ids and failed writes", async () => {
  const harness = canonicalHarness();
  const brokenRow = harness.row("user-u1:link-b");
  brokenRow.querySelector(".jn-link-preset-actions").remove();
  const more = brokenRow.querySelector("[data-preset-more]");
  const malformed = click(more);
  assert.equal(malformed.event.defaultPrevented, true);
  assert.equal(malformed.dispatched, false);
  assert.equal(more.getAttribute("aria-expanded"), "false");

  const row = harness.row("user-u1:link-a");
  const staleDelete = row.querySelector("[data-preset-delete]");
  staleDelete.dataset.presetDelete = "missing";
  click(staleDelete);
  await flush();
  assert.equal(confirmCalls, 0, "unknown preset ids never reach confirmation");
  assert.deepEqual(harness.calls.remove, []);
  const status = harness.container.querySelector(".jn-link-preset-status");
  assert.ok(status, "delete failure renders a status line");
  assert.equal(status.dataset.error, "true");
  assert.equal(status.textContent, "JN.Link.PresetDeleteFailed");

  const freshRow = harness.row("user-u1:link-a");
  const staleRename = freshRow.querySelector("[data-preset-rename]");
  staleRename.dataset.presetRename = "missing";
  click(staleRename);
  await flush();
  assert.equal(promptCalls, 0, "unknown preset ids never prompt");
  assert.deepEqual(harness.calls.register, []);

  const failing = canonicalHarness({ registerError: new Error("denied") });
  promptValue = "Will Fail";
  click(failing.row("user-u1:link-a").querySelector("[data-preset-rename]"));
  await flush();
  const failure = failing.container.querySelector(".jn-link-preset-status");
  assert.ok(failure, "failed rename renders a status line");
  assert.equal(failure.dataset.error, "true");
  assert.equal(failure.textContent, "JN.Link.PresetRenameFailed");
});
