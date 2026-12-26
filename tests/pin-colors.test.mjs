/**
 * Creator-or-hex pin colours, legacy player resolution, conversion on edit and
 * the per-user saved-colour shortcuts.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { builtinDefinitions } from "../scripts/appearance/builtins.mjs";
import { resolvePin } from "../scripts/appearance/resolve/pin.mjs";
import { validateCategoryValues } from "../scripts/appearance/schema/values.mjs";
import { createAppearanceBridge } from "../scripts/app/journal-app/appearance-bridge.mjs";
import {
  addSavedPinColor, getSavedPinColors, MAX_SAVED_PIN_COLORS, removeSavedPinColor,
  resetSavedPinColors, updateSavedPinColor
} from "../scripts/app/pin-colors.mjs";

const definitions = builtinDefinitions();
const registry = {
  get(kind, id) {
    return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
  }
};
const colors = new Map([
  ["creator1", "#3366cc"],
  ["creator2", "#cc3366"]
]);
const resolveValue = (raw, creatorPlayerId = null) => resolvePin(raw, {
  registry,
  playerColorFor: id => colors.get(id),
  creatorPlayerId
}).value;

function fakeUser(id, flags = new Map()) {
  return {
    id,
    getFlag: (module, key) => flags.get(`${module}.${key}`),
    setFlag: (module, key, value) => {
      flags.set(`${module}.${key}`, structuredClone(value));
      return Promise.resolve(value);
    }
  };
}

beforeEach(() => resetSavedPinColors());
afterEach(() => {
  resetSavedPinColors();
  delete globalThis.game;
});

test("creator mode resolves the creator's current colour; stored overrides stay readable but ignored", () => {
  const creator = resolveValue({ definitionId: "journalinator:pin-enamel", playerId: null, color: null }, "creator1");
  assert.equal(creator.playerId, "creator1");
  assert.equal(creator.playerColor, "#3366cc");
  assert.equal(creator.color, null);

  colors.set("creator1", "#abcdef");
  assert.equal(resolveValue({ playerId: null, color: null }, "creator1").playerColor, "#abcdef",
    "creator mode is dynamic");

  const explicit = resolveValue({
    definitionId: "journalinator:pin-enamel", playerId: null, color: "#123456"
  }, "creator1");
  assert.equal(explicit.playerId, null);
  assert.equal(explicit.color, "#123456", "the stored explicit colour remains readable data");
  assert.equal(explicit.playerColor, "#abcdef", "drawing ignores the stored explicit colour");
  assert.equal(explicit.authorId, "creator1");
  colors.set("creator1", "#3366cc");
});

test("legacy explicit player colours are ignored for paint; source-note author and neutral fallbacks apply", () => {
  const legacy = resolveValue({ definitionId: "journalinator:pin-enamel", playerId: "creator2" }, null);
  assert.equal(legacy.playerId, "creator2");
  assert.equal(legacy.playerColor, "#8d8d97", "legacy playerId override does not drive paint");
  assert.equal(legacy.color, null);

  const byNote = resolvePin({ definitionId: "journalinator:pin-enamel" }, {
    registry, noteAuthorId: "creator2", playerColorFor: id => colors.get(id)
  }).value;
  assert.equal(byNote.playerColor, "#cc3366", "no recorded creator falls back to the source note author");
  assert.equal(byNote.authorId, "creator2");

  const missing = resolvePin({ definitionId: "journalinator:pin-enamel", playerId: "deleted-user" }, {
    registry, creatorPlayerId: "deleted-user", playerColorFor: id => colors.get(id)
  }).value;
  assert.equal(missing.playerColor, "#8d8d97", "a missing creator user uses the neutral fallback");
});

test("the pin schema accepts a nullable hex colour and rejects malformed values", () => {
  assert.equal(validateCategoryValues("pin", {
    definitionId: "journalinator:pin-enamel", playerId: null, color: "#123abc"
  }).ok, true);
  assert.equal(validateCategoryValues("pin", {
    definitionId: "journalinator:pin-enamel", color: null
  }).ok, true);
  assert.equal(validateCategoryValues("pin", {
    definitionId: "journalinator:pin-enamel", color: "red"
  }).ok, false);
});

async function directPinFixture(storedPin = {
  definitionId: "journalinator:pin-enamel", playerId: "creator2"
}) {
  const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
  const gm = makeUser("gm1", { isGM: true, name: "GM" });
  const creator = makeUser("creator2", { name: "Creator" });
  creator.color = "#cc3366";
  const env = installFoundry({ user: gm, users: [gm, creator] });
  const containers = await makeContainers(env);
  await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  layout.system.pins = {
    free1: {
      noteId: "", x: 40, y: 50, isDefault: false,
      ...(storedPin ? {
        appearance: {
          version: 1, revision: 3,
          values: { pin: structuredClone(storedPin) },
          lastWrite: { requestId: "PriorPinWrite001", actorId: gm.id }
        }
      } : {})
    }
  };
  game.journalinator = { appearance: {
    apiVersion: 1,
    settings: {
      read(target) {
        const raw = target?.kind === "board-pin"
          ? layout.system.pins?.[target.pinId]?.appearance ?? null : null;
        return {
          stored: raw?.values ?? null,
          effectiveInput: raw?.values ?? {},
          revision: Number.isInteger(raw?.revision) ? raw.revision : 0,
          diagnostics: []
        };
      }
    }
  } };
  return { gm, layout };
}

test("an authorised edit converts a legacy player reference to the resolved hex", async () => {
  const { gm, layout } = await directPinFixture();
  const bridge = createAppearanceBridge({
    _currentView: () => "shared",
    _sharedCanvas: () => ({
      isNoteLocked: () => false,
      rightInspector: { update() {}, ensureVisible() {} }
    }),
    _privateWorkspace: () => null,
    _noteRecord: () => null,
    _noteFor: () => null,
    _noteLocked: () => false
  });
  const result = await bridge.updatePinAppearance(
    { attached: false, pinId: "free1" },
    { definitionId: "journalinator:pin-brass" }
  );
  assert.equal(result, true);
  const pin = layout.system.pins.free1.appearance.values.pin;
  assert.deepEqual({
    definitionId: pin.definitionId, playerId: pin.playerId, color: pin.color
  }, {
    definitionId: "journalinator:pin-brass",
    playerId: null,
    color: "#cc3366"
  });
});

test("creator and explicit writes do not get converted back to a player reference", async () => {
  const { layout } = await directPinFixture();
  const bridge = createAppearanceBridge({
    _currentView: () => "shared",
    _sharedCanvas: () => ({
      isNoteLocked: () => false,
      rightInspector: { update() {}, ensureVisible() {} }
    }),
    _privateWorkspace: () => null,
    _noteRecord: () => null,
    _noteFor: () => null,
    _noteLocked: () => false
  });
  assert.equal(await bridge.updatePinAppearance(
    { attached: false, pinId: "free1" }, { playerId: null, color: null }
  ), true);
  let pin = layout.system.pins.free1.appearance.values.pin;
  assert.deepEqual({ playerId: pin.playerId, color: pin.color },
    { playerId: null, color: null });
  assert.equal(await bridge.updatePinAppearance(
    { attached: false, pinId: "free1" }, { playerId: null, color: "#123456" }
  ), true);
  pin = layout.system.pins.free1.appearance.values.pin;
  assert.deepEqual({ playerId: pin.playerId, color: pin.color },
    { playerId: null, color: "#123456" });
});

test("saved colours have stable ids, allow duplicates, and obey the fourteen-entry cap", () => {
  const user = fakeUser("saved-user");
  const first = addSavedPinColor("#9b2335", user);
  const second = addSavedPinColor("#9b2335", user);
  assert.ok(first?.id && second?.id);
  assert.notEqual(first.id, second.id, "duplicate colours stay independently addressable");
  assert.deepEqual(getSavedPinColors(user).map(entry => entry.hex), ["#9b2335", "#9b2335"]);

  assert.equal(updateSavedPinColor(first.id, "#3e5c76", user), true);
  assert.deepEqual(getSavedPinColors(user), [
    { id: first.id, hex: "#3e5c76" },
    { id: second.id, hex: "#9b2335" }
  ]);
  assert.equal(removeSavedPinColor(second.id, user), true);
  assert.deepEqual(getSavedPinColors(user), [{ id: first.id, hex: "#3e5c76" }]);

  resetSavedPinColors(user);
  for (let index = 1; index < MAX_SAVED_PIN_COLORS; index += 1) {
    assert.ok(addSavedPinColor(`#${index.toString(16).padStart(6, "0")}`, user));
  }
  assert.equal(getSavedPinColors(user).length, MAX_SAVED_PIN_COLORS);
  assert.equal(addSavedPinColor("#ffffff", user), null, "the fifteenth colour is refused");
});

test("editing or deleting a saved shortcut never mutates a placed pin", () => {
  const user = fakeUser("independent-user");
  const entry = addSavedPinColor("#9b2335", user);
  const placedPin = { definitionId: "journalinator:pin-enamel", playerId: null, color: entry.hex };
  updateSavedPinColor(entry.id, "#00ff00", user);
  assert.equal(placedPin.color, "#9b2335", "the pin stores its own hex");
  removeSavedPinColor(entry.id, user);
  assert.equal(placedPin.color, "#9b2335");
});
