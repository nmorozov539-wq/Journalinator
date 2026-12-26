import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as writeMode from "../scripts/store/write-mode.mjs";
import {
  ALLOW_PLAYERS_EDIT_SETTING, DIRECT_BACKUP_SETTING, allowPlayersEditMainDesk,
  directModeSetupStatus, directModeWritable, ensureFreshSharedEditingConsent,
  offerFreshSharedEditingConsent, reconcileDirectPermissions, registerDirectPermissionSettings,
  revokeDirectPermissions
} from "../scripts/store/direct-permissions.mjs";
import { noGmBannerHTML } from "../scripts/app/notices.mjs";
import { Hooks, installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const MODULE_ID = "fvtt-journalinator";

function waitFor(check, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (check()) { resolve(true); return; }
      if (Date.now() - started > timeout) { reject(new Error("timed out waiting for setup")); return; }
      setTimeout(tick, 5);
    };
    tick();
  });
}

test("the retired write-mode setting, upgrade helpers and selector copy are gone", () => {
  for (const name of [
    "WRITE_MODE_SETTING", "WRITE_MODE_DIRECT", "WRITE_MODE_RELAY", "WRITE_MODES", "readWriteMode"
  ]) {
    assert.equal(name in writeMode, false, `${name} must not be exported`);
  }
  assert.equal(Object.hasOwn(writeMode, "isDirectWriteMode"), false,
    "independent editing is the only write model and needs no mode predicate");
  assert.equal(typeof writeMode.sharedPageOwnership, "function", "common ownership helpers stay");
  const en = JSON.parse(readFileSync(new URL("../lang/en.json", import.meta.url), "utf8"));
  const ru = JSON.parse(readFileSync(new URL("../lang/ru.json", import.meta.url), "utf8"));
  for (const key of [
    "JN.Settings.WriteMode", "JN.Settings.WriteModeHint",
    "JN.Settings.WriteModeDirect", "JN.Settings.WriteModeRelay", "JN.Direct.Upgrade"
  ]) {
    assert.equal(Object.hasOwn(en, key), false, `${key} must be removed from EN`);
    assert.equal(Object.hasOwn(ru, key), false, `${key} must be removed from RU`);
  }
  assert.match(en["JN.Settings.WriteModeWarning"], /Independent editing/);
  assert.doesNotMatch(en["JN.Settings.WriteModeWarning"], /direct writes|GM relay/i);
  assert.match(ru["JN.Settings.WriteModeWarning"], /независимом редактировании/i);
  assert.match(noGmBannerHTML(k => k, true), /SetupNeeded/);
});

test("setup warning describes independent editing only", () => {
  const gm = makeUser("SetupWarnGM00001", { isGM: true, name: "GM" });
  const alice = makeUser("SetupWarnAlice01", { name: "Alice" });
  const observer = makeUser("SetupWarnObs0001", { role: 0, name: "Observer" });
  const status = directModeSetupStatus({ users: [gm, alice, observer] });
  assert.deepEqual(status.playerIds, [alice.id]);
  assert.deepEqual(status.excludedUserIds, [observer.id]);
  assert.equal(status.playerCount, 1);
  assert.equal(status.text.en.warning,
    "Warning: with Independent editing, every participating player can edit or delete the ENTIRE Main desk, including notes they did not create. Keep a world backup you can restore.");
  assert.match(status.text.ru.warning, /независимом редактировании/i);
});

test("fresh GM setup grants independent owners, records a backup and revokes cleanly", async () => {
  const gm = makeUser("FreshSetupGM0001", { isGM: true, name: "GM" });
  const alice = makeUser("FreshSetupAlice1", { name: "Alice" });
  const bob = makeUser("FreshSetupBob001", { name: "Bob" });
  const env = installFoundry({ user: gm, users: [gm, alice, bob], worldId: "fresh-setup" });
  const containers = await makeContainers(env);
  containers.shared.ownership = { default: 0 };
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  layout.ownership = { default: 0 };

  await game.settings.set(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING, true);
  const granted = await reconcileDirectPermissions();
  assert.equal(granted.ok, true, JSON.stringify(granted));
  assert.equal("mode" in granted, false, "reconcile no longer reports a write mode");
  assert.equal(containers.shared.ownership[alice.id], 3);
  assert.equal(containers.shared.ownership[bob.id], 3);
  assert.equal(layout.ownership[alice.id], 3);
  assert.equal(game.settings.get(MODULE_ID, DIRECT_BACKUP_SETTING)?.status, "active");

  const revoked = await revokeDirectPermissions();
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.equal(revoked.restored, true);
  assert.equal(game.settings.get(MODULE_ID, DIRECT_BACKUP_SETTING), null);
  assert.equal(Object.hasOwn(containers.shared.ownership, alice.id), false);
  assert.equal(Object.hasOwn(layout.ownership, alice.id), false);
});

test("consent setting is GM-visible, world-scoped, default off and warns about ownership", () => {
  const gm = makeUser("ConsentRegGM00001", { isGM: true, name: "GM" });
  installFoundry({ user: gm, users: [gm] });
  const registrations = new Map();
  game.settings.register = (moduleId, key, config) => {
    registrations.set(`${moduleId}.${key}`, config);
  };
  let changed = null;
  registerDirectPermissionSettings({ onConsentChange: value => { changed = value; } });
  const consent = registrations.get(`${MODULE_ID}.${ALLOW_PLAYERS_EDIT_SETTING}`);
  assert.ok(consent);
  assert.equal(consent.scope, "world");
  assert.equal(consent.config, true);
  assert.equal(consent.type, Boolean);
  assert.equal(consent.default, false);
  assert.equal(consent.name, "JN.Settings.AllowPlayersEditMainDesk");
  assert.equal(consent.hint, "JN.Settings.AllowPlayersEditMainDeskHint");
  assert.equal(typeof consent.onChange, "function");
  consent.onChange(false);
  assert.equal(changed, false);
  const backup = registrations.get(`${MODULE_ID}.${DIRECT_BACKUP_SETTING}`);
  assert.equal(backup.scope, "world");
  assert.equal(backup.config, false);
  assert.equal(backup.default, null);
  const en = JSON.parse(readFileSync(new URL("../lang/en.json", import.meta.url), "utf8"));
  const ru = JSON.parse(readFileSync(new URL("../lang/ru.json", import.meta.url), "utf8"));
  assert.match(en["JN.Settings.AllowPlayersEditMainDeskHint"], /all Main desk notes/);
  assert.match(en["JN.Settings.AllowPlayersEditMainDeskHint"], /Disabling this setting restores/i);
  assert.match(ru["JN.Settings.AllowPlayersEditMainDeskHint"], /все заметки общего стола/);
  assert.match(ru["JN.Settings.AllowPlayersEditMainDeskHint"], /Отключение восстанавливает/);
});

test("fresh setup confirmation only proceeds on explicit accept and never grants on decline or dismiss", async () => {
  const gm = makeUser("ConsentFlowGM0001", { isGM: true, name: "GM" });
  const alice = makeUser("ConsentFlowAlice1", { role: 1, name: "Alice" });
  const observer = makeUser("ConsentFlowObs001", { role: 0, name: "Observer" });
  const env = installFoundry({ user: gm, users: [gm, alice, observer], worldId: "consent-flow" });
  const containers = await makeContainers(env);
  containers.shared.ownership = { default: 0, [gm.id]: 3 };
  containers.shared.pages.get(containers.ids.layoutPage).ownership = { default: 0, [gm.id]: 3 };
  const initialOwnership = structuredClone({
    shared: containers.shared.ownership,
    layout: containers.shared.pages.get(containers.ids.layoutPage).ownership
  });

  const calls = [];
  const outcomes = [false, null, undefined, "yes"];
  globalThis.foundry.applications = {
    api: {
      DialogV2: {
        confirm: async options => {
          calls.push(options);
          return outcomes.shift();
        }
      }
    }
  };

  for (let index = 0; index < 4; index += 1) {
    const accepted = await ensureFreshSharedEditingConsent({ game: globalThis.game });
    assert.equal(accepted, false, "only a literal true resolves consent as accepted");
    assert.equal(allowPlayersEditMainDesk(game), false);
    assert.equal(game.settings.get(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING), null);
    assert.deepEqual({
      shared: containers.shared.ownership,
      layout: containers.shared.pages.get(containers.ids.layoutPage).ownership
    }, initialOwnership, "declining or dismissing never grants ownership");
    const refused = await reconcileDirectPermissions();
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "consentRequired");
  }
  assert.equal(calls.length, 4);
  for (const options of calls) {
    assert.equal(options.window.title, "Allow players to edit the Main desk?");
    assert.match(options.content, /ENTIRE Main desk/);
    assert.match(options.content, /Disabling this setting restores/i);
    assert.match(options.content, /Included: players with role Player or higher \(1\)\./);
  }

  // A thrown confirmation is also a closed refusal.
  globalThis.foundry.applications.api.DialogV2.confirm = async () => {
    throw new Error("confirmation closed");
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal(await ensureFreshSharedEditingConsent({ game: globalThis.game }), false);
  } finally {
    console.error = originalError;
  }
  assert.equal(allowPlayersEditMainDesk(game), false);

  // An explicit accept stores consent only; the following reconcile performs the grant.
  globalThis.foundry.applications.api.DialogV2.confirm = async () => true;
  assert.equal(await ensureFreshSharedEditingConsent({ game: globalThis.game }), true);
  assert.equal(allowPlayersEditMainDesk(game), true);
  assert.deepEqual({
    shared: containers.shared.ownership,
    layout: containers.shared.pages.get(containers.ids.layoutPage).ownership
  }, initialOwnership, "accepting the setting stores consent before any ownership write");
  const granted = await reconcileDirectPermissions();
  assert.equal(granted.ok, true, JSON.stringify(granted));
  assert.equal(containers.shared.ownership[alice.id], 3);
  assert.equal(containers.shared.pages.get(containers.ids.layoutPage).ownership[alice.id], 3);
  assert.equal(Object.hasOwn(containers.shared.ownership, observer.id), false);
});

test("fresh consent stays closed for a non-GM, non-active GM, or follower tab", async () => {
  const gm = makeUser("ConsentGateGM00001", { isGM: true, name: "GM" });
  const otherGm = makeUser("ConsentGateGM00002", { isGM: true, name: "Other GM" });
  const alice = makeUser("ConsentGateAlice01", { role: 1, name: "Alice" });
  installFoundry({ user: gm, users: [gm, otherGm, alice], worldId: "consent-gate" });
  let prompts = 0;
  globalThis.foundry.applications = {
    api: { DialogV2: { confirm: async () => { prompts += 1; return true; } } }
  };

  game.user = alice;
  assert.equal(await ensureFreshSharedEditingConsent(), false);
  otherGm.active = false;
  gm.active = false;
  game.user = gm;
  assert.equal(await ensureFreshSharedEditingConsent(), false);
  assert.equal(prompts, 0, "unauthorized clients never reach the confirmation");
  assert.equal(await offerFreshSharedEditingConsent({ game: globalThis.game }), true,
    "the helper itself is harmless; callers gate it before storing consent");

  // A follower tab with an active GM still cannot accept setup.
  gm.active = true;
  const { startWriteAuthority, resetWriteAuthorityForTests } =
    await import("../scripts/socket/authority.mjs");
  startWriteAuthority({
    isGM: true,
    lockName: "consent-gate-follower",
    locks: {
      request: (_name, options, callback) => {
        if (options?.ifAvailable) return Promise.resolve(callback?.(null));
        return new Promise(() => {});
      }
    }
  });
  try {
    assert.equal(await ensureFreshSharedEditingConsent(), false);
    assert.equal(allowPlayersEditMainDesk(game), false);
  } finally {
    resetWriteAuthorityForTests();
  }
});

test("turning consent off revokes recorded grants and subsequent reconciles stay refused", async () => {
  const gm = makeUser("OptOutGM000000001", { isGM: true, name: "GM" });
  const alice = makeUser("OptOutAlice00001", { role: 1, name: "Alice" });
  const env = installFoundry({ user: gm, users: [gm, alice], worldId: "consent-optout" });
  const containers = await makeContainers(env);
  containers.shared.ownership = { default: 0, [gm.id]: 3 };
  containers.shared.pages.get(containers.ids.layoutPage).ownership = { default: 0, [gm.id]: 3 };

  await game.settings.set(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING, true);
  const granted = await reconcileDirectPermissions();
  assert.equal(granted.ok, true, JSON.stringify(granted));
  assert.equal(containers.shared.ownership[alice.id], 3);
  assert.equal(directModeWritable(alice), true);

  await game.settings.set(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING, false);
  const revoked = await revokeDirectPermissions();
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  assert.equal(revoked.restored, true);
  assert.equal(game.settings.get(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING), false,
    "explicit opt-out stays off");
  assert.equal(Object.hasOwn(containers.shared.ownership, alice.id), false);
  assert.equal(Object.hasOwn(containers.shared.pages.get(containers.ids.layoutPage).ownership,
    alice.id), false);
  assert.equal(game.settings.get(MODULE_ID, DIRECT_BACKUP_SETTING), null);
  assert.equal(directModeWritable(alice), false);

  const refused = await reconcileDirectPermissions();
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "consentRequired");
  assert.equal(Object.hasOwn(containers.shared.ownership, alice.id), false);
  assert.equal(game.settings.get(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING), false);
});

test("user and role changes only alter shared grants while consent is on", async () => {
  const gm = makeUser("RoleChangeGM00001", { isGM: true, name: "GM" });
  const alice = makeUser("RoleChangeAlice1", { role: 1, name: "Alice" });
  const bob = makeUser("RoleChangeBob001", { role: 0, name: "Bob" });
  const zed = makeUser("RoleChangeZed001", { role: 1, name: "Zed" });
  const env = installFoundry({ user: gm, users: [gm, alice, bob], worldId: "role-change" });
  const containers = await makeContainers(env);
  containers.shared.ownership = { default: 0, [gm.id]: 3 };
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  layout.ownership = { default: 0, [gm.id]: 3 };
  const setUsers = list => {
    const map = new Map(list.map(user => [user.id, user]));
    game.users = {
      get: id => map.get(id),
      get activeGM() { return list.find(user => user.isGM && user.active) ?? null; },
      [Symbol.iterator]: () => map.values()
    };
  };

  await game.settings.set(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING, true);
  assert.equal((await reconcileDirectPermissions()).ok, true);
  assert.equal(containers.shared.ownership[alice.id], 3);
  assert.equal(Object.hasOwn(containers.shared.ownership, bob.id), false,
    "role 0 is excluded");

  bob.role = 1;
  setUsers([gm, alice, bob]);
  assert.equal((await reconcileDirectPermissions()).ok, true);
  assert.equal(containers.shared.ownership[bob.id], 3, "promoted player gets shared owner");
  assert.equal(layout.ownership[bob.id], 3);

  setUsers([gm, alice, bob, zed]);
  assert.equal((await reconcileDirectPermissions()).ok, true);
  assert.equal(containers.shared.ownership[zed.id], 3, "new participating user is granted");
  assert.equal(layout.ownership[zed.id], 3);

  alice.role = 0;
  assert.equal((await reconcileDirectPermissions()).ok, true);
  assert.equal(Object.hasOwn(containers.shared.ownership, alice.id), false,
    "demoted player loses shared write grant");
  assert.equal(Object.hasOwn(layout.ownership, alice.id), false);

  // While consent is off, user/role changes cannot re-grant ownership.
  await game.settings.set(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING, false);
  assert.equal((await revokeDirectPermissions()).ok, true);
  alice.role = 1;
  setUsers([gm, alice, bob, zed]);
  const refused = await reconcileDirectPermissions();
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "consentRequired");
  assert.equal(Object.hasOwn(containers.shared.ownership, alice.id), false);
  assert.equal(containers.shared.ownership[bob.id] ?? 0, 0);

  // Explicit re-opt-in lets the next authorized reconcile restore the grants.
  await game.settings.set(MODULE_ID, ALLOW_PLAYERS_EDIT_SETTING, true);
  const regranted = await reconcileDirectPermissions();
  assert.equal(regranted.ok, true, JSON.stringify(regranted));
  assert.equal(containers.shared.ownership[alice.id], 3);
  assert.equal(layout.ownership[zed.id], 3);
});

test("init registers no write-mode setting or upgrade prompt", async () => {
  const gm = makeUser("InitModeGM00001", { isGM: true, name: "Mode GM" });
  const alice = makeUser("InitModeAlice001", { name: "Mode Alice" });
  const env = installFoundry({ user: gm, users: [gm, alice] });
  const registrations = new Map();
  game.settings.register = (mod, key, config) => { registrations.set(key, config); };
  globalThis.CONFIG = { JournalEntryPage: { dataModels: {} } };
  const Field = class {};
  globalThis.foundry.abstract = { TypeDataModel: class {} };
  globalThis.foundry.data = {
    fields: {
      StringField: Field, DocumentIdField: Field, NumberField: Field,
      BooleanField: Field, ObjectField: Field, SchemaField: Field,
      ArrayField: Field, TypedObjectField: Field
    }
  };
  let confirmCalls = 0;
  globalThis.foundry.applications = {
    api: {
      ApplicationV2: class {},
      DialogV2: {
        confirm: async () => { confirmCalls += 1; return true; },
        prompt: async () => null,
        wait: async () => null
      }
    }
  };
  await import("../scripts/init.mjs");
  Hooks.callAll("init");
  assert.equal(registrations.has("sharedWriteMode"), false,
    "fresh install declares no mode selector setting");
  assert.equal([...registrations.values()].some(config => /WriteMode/.test(String(config?.name ?? ""))),
    false, "no configurable write-mode choice is registered");
  assert.equal(confirmCalls, 0, "init never opens an upgrade choice");
  assert.equal(env.notifications.some(([, message]) => /write mode|choose GM relay/i.test(message)),
    false);
});
