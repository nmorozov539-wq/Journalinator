import { bindChatNoteLinks, enrichChatNoteTokens } from "./chat.mjs";
import { installChatPasteAdapter } from "./chat-input.mjs";
import NoteModel from "./data/note-model.mjs";
import LayoutModel from "./data/layout-model.mjs";
import ActivityModel from "./data/activity-model.mjs";
import HistoryModel from "./data/history-model.mjs";
import { registerContainerSettings, ensureContainers, registerSidebarHiding } from "./store/containers.mjs";
import {
  allowPlayersEditMainDesk, ensureFreshSharedEditingConsent, reconcileDirectPermissions,
  registerDirectPermissionSettings, revokeDirectPermissions
} from "./store/direct-permissions.mjs";
import { registerSocket } from "./socket.mjs";
import { invalidateDirectEditSessions, restoreDirectEditConnection } from "./socket/direct-editor.mjs";
import { registerHistoryHooks } from "./history.mjs";
import { applyVisualThemeSettingChange } from "./app/visual-style.mjs";
import { registerActivityHooks } from "./activity.mjs";
import {
  broadcastAuthorityReset, initializeAuthority, startEditExpiry, startEditResync
} from "./edit-session.mjs";
import {
  authorityLockName, hasWriteAuthority, startWriteAuthority, suspendWriteAuthority
} from "./socket/authority.mjs";
import JournalApp, { isRestoringSceneControl } from "./app/journal-app.mjs";
import { shouldOpenSceneControl } from "./app/scene-control.mjs";
import { privateStore, startPrivateTransferExpiry } from "./store/private-store.mjs";
import { t } from "./i18n.mjs";
import {
  BUILTIN_THEME_IDS, getTheme, isThemeId, listThemes, loadSavedThemes, registerTheme, savedThemes
} from "./styles/themes.mjs";
import {
  getAppearanceRuntime, installAppearanceRuntime, startAppearanceRuntime
} from "./appearance/runtime.mjs";

const MODULE_ID = "fvtt-journalinator";

/**
 * The one Journalinator window this client opened. It is cleared by the app's close hook so a
 * closed instance is never rendered again (Foundry keeps no usable closed instance for us).
 */
let journalApp = null;
let permissionMaintenanceTail = Promise.resolve();

/** Only the elected active GM tab with write authority may maintain shared ownership. */
function canMaintainSharedPermissions() {
  return !!globalThis.game?.user?.isGM
    && globalThis.game?.users?.activeGM?.id === globalThis.game.user.id
    && hasWriteAuthority();
}

/** Serialize consent-driven account/grant maintenance across startup, reconnect and hooks. */
function queueSharedPermissionMaintenance({ notify = true, forceRevoke = false } = {}) {
  const run = permissionMaintenanceTail.then(() => maintainSharedPermissions({ notify, forceRevoke }));
  permissionMaintenanceTail = run.catch(() => {});
  return run;
}

async function maintainSharedPermissions({ notify = true, forceRevoke = false } = {}) {
  if (!canMaintainSharedPermissions()) return null;
  const game = globalThis.game;
  const consent = !forceRevoke && allowPlayersEditMainDesk(game);
  if (!consent) {
    try {
      const result = await revokeDirectPermissions({ user: game.user, game });
      if (result?.ok === false) {
        console.error("Journalinator: restoring Main desk permissions failed",
          result.failures ?? result.reason);
        if (notify) ui.notifications?.error(t("JN.Direct.PermissionsFailed"));
      } else if (result?.restored && notify) {
        ui.notifications?.info(t("JN.Direct.PermissionsRestored"));
      }
      return result;
    } catch (error) {
      console.error("Journalinator: restoring Main desk permissions failed", error);
      if (notify) ui.notifications?.error(t("JN.Direct.PermissionsFailed"));
      return null;
    }
  }
  try {
    const result = await reconcileDirectPermissions({ user: game.user, game });
    if (result?.ok === false) {
      console.error("Journalinator: direct-mode permissions were only partly applied", result.failures);
      if (notify) ui.notifications?.error(t("JN.Direct.PermissionsFailed"));
    }
    return result;
  } catch (error) {
    console.error("Journalinator: direct-mode permissions were not applied", error);
    if (notify) ui.notifications?.error(t("JN.Direct.PermissionsFailed"));
    return null;
  }
}

Hooks.on("journalinatorAppClosed", app => {
  if (journalApp === app) journalApp = null;
});

/** Existing rendered instance from our reference or Foundry's instance registry. */
function renderedJournalApp() {
  if (journalApp?.rendered) return journalApp;
  const existing = foundry.applications.instances.get(JournalApp.DEFAULT_OPTIONS.id) ?? null;
  if (existing?.rendered) {
    journalApp = existing;
    return existing;
  }
  return null;
}

function openJournalApp() {
  const existing = renderedJournalApp();
  if (existing) {
    existing.bringToFront?.();
    existing.render({ force: true });
    return existing;
  }
  journalApp = new JournalApp();
  journalApp.render({ force: true });
  return journalApp;
}

Hooks.on("renderChatMessageHTML", (message, html) => {
  enrichChatNoteTokens(html);
  bindChatNoteLinks(message, html, noteId => {
    const app = renderedJournalApp() ?? (journalApp = new JournalApp());
    return app.revealSharedNote(noteId);
  });
});

Hooks.once("init", () => {
  Object.assign(CONFIG.JournalEntryPage.dataModels, {
    [`${MODULE_ID}.note`]: NoteModel,
    [`${MODULE_ID}.layout`]: LayoutModel,
    [`${MODULE_ID}.activity`]: ActivityModel,
    [`${MODULE_ID}.history`]: HistoryModel
  });
  registerContainerSettings();
  // Foundry localizes the name and choice keys when rendering client settings.
  game.settings.register(MODULE_ID, "visualStyle", {
    name: "JN.VisualStyle.BoardNoteStyle",
    scope: "client", config: true, type: String, default: "fantasy",
    choices: {
      fantasy: "JN.VisualStyle.Fantasy",
      standard: "JN.VisualStyle.Standard"
    },
    onChange: value => {
      applyVisualThemeSettingChange(value, globalThis.document);
    }
  });
  game.settings.register(MODULE_ID, "canvasGrid", {
    scope: "client", config: false, type: Boolean, default: true
  });
  game.settings.register(MODULE_ID, "canvasColor", {
    scope: "client", config: false, type: String, default: "dark"
  });
  game.settings.register(MODULE_ID, "boardTheme", {
    scope: "client", config: false, type: String, default: "dark-wood"
  });
  // The viewer's one note-creation default, shared by the shared and private canvases.
  game.settings.register(MODULE_ID, "noteCreation", {
    scope: "client", config: false, type: Object, default: {}
  });
  // Experimental pin system. World-scoped so every client agrees about whether shared anchors may
  // be created; turning it off never removes stored pins, anchors or links.
  game.settings.register(MODULE_ID, "pinsEnabled", {
    name: t("JN.Settings.PinsEnabled"),
    hint: t("JN.Settings.PinsEnabledHint"),
    scope: "world", config: true, type: Boolean, default: true
  });
  registerDirectPermissionSettings({
    onConsentChange: value => {
      void queueSharedPermissionMaintenance({ forceRevoke: value === false });
    }
  });
  Hooks.on("updateSetting", setting => {
    const fullKey = `${MODULE_ID}.allowPlayersEditMainDesk`;
    const key = setting?.key;
    const matches = key === fullKey
      || key === "allowPlayersEditMainDesk"
      || setting?.id === fullKey;
    if (!matches) return;
    const value = setting?.value;
    if (value === false) {
      void queueSharedPermissionMaintenance({ forceRevoke: true });
    } else if (value === true) {
      void queueSharedPermissionMaintenance();
    }
  });
  // The link pen: the look new threads start with, plus the player's saved presets.
  game.settings.register(MODULE_ID, "linkPen", {
    scope: "client", config: false, type: Object, default: {}
  });
  // Versioned client-only keybinding overrides. No visible settings entry in 0.11.9.
  game.settings.register(MODULE_ID, "actionBindings", {
    scope: "client", config: false, type: Object, default: { version: 1, overrides: {} }
  });
  game.settings.register(MODULE_ID, "customThemes", {
    scope: "client", config: false, type: Object, default: {}
  });
  loadSavedThemes(game.settings.get(MODULE_ID, "customThemes"));
  exposeThemeApi();
  installAppearanceRuntime();
  const themeApi = game.journalinator?.themes;
  if (themeApi && typeof themeApi.register === "function") {
    const register = themeApi.register;
    themeApi.register = function registerAndBridge(...args) {
      const registered = register.apply(this, args);
      try { getAppearanceRuntime()?.bridgeTheme?.(registered); } catch (err) {
        console.error("Journalinator: appearance theme bridge failed", err);
      }
      return registered;
    };
  }
  registerSidebarHiding();
  installChatPasteAdapter({ document: globalThis.document });
});

/**
 * Public theme API. A companion module (or a macro) can register a theme and have it appear
 * in every open picker:
 *
 *   game.journalinator.themes.register("moody", { board: { ... }, styles: { sticky: { ... } } });
 *
 * Registrations persist in the client setting by default; pass `{ persist: false }` for a
 * session-only theme. `journalinatorThemeRegistered` fires on registration and
 * `journalinatorThemeChanged` fires when the applied theme actually changes (not on every render).
 */
function exposeThemeApi() {
  game.journalinator = {
    themes: {
      register(id, theme, options = {}) {
        if (!isThemeId(id)) throw new Error(`Journalinator: invalid theme id "${id}"`);
        if (BUILTIN_THEME_IDS.includes(id)) throw new Error(`Journalinator: "${id}" is a built-in theme id`);
        const registered = registerTheme(id, theme, { persist: options.persist ?? true });
        if (options.persist ?? true) {
          game.settings.set(MODULE_ID, "customThemes", savedThemes())
            .catch(err => console.error("Journalinator: could not save theme", err));
        }
        Hooks.callAll("journalinatorThemeRegistered", registered.id, registered);
        return registered;
      },
      list: () => listThemes(),
      get: id => getTheme(id)
    }
  };
}

Hooks.once("ready", async () => {
  // Elect one GM tab per browser profile before any GM startup work. Two same-account tabs
  // otherwise both run orphan cleanup and both accept the same relayed socket commands.
  let authorityBootstrapped = false;
  const prepareAuthority = () => startWriteAuthority({
    isGM: game.user.isGM,
    lockName: authorityLockName(game.world?.id, game.user.id),
    onGain: () => {
      if (!authorityBootstrapped || game.users?.activeGM?.id !== game.user.id) return;
      initializeAuthority();
      broadcastAuthorityReset();
      void ensureContainers().then(async () => {
        await queueSharedPermissionMaintenance();
        await privateStore.initializePendingAssignments();
        await privateStore.orphanMissingUsers();
        const result = await privateStore.provisionEligible();
        if (result.failures.length) console.error("Journalinator: private provisioning needs repair", result.failures);
      }).catch(error =>
        console.error("Journalinator: authority could not prepare containers", error));
    }
  });
  const authority = prepareAuthority();
  if (game.user.isGM) {
    game.socket?.on("disconnect", suspendWriteAuthority);
    game.socket?.on("connect", prepareAuthority);
  }
  game.socket?.on("disconnect", () => {
    invalidateDirectEditSessions();
  });
  game.socket?.on("connect", restoreDirectEditConnection);
  await authority.ready;
  authorityBootstrapped = true;
  const canConfigure = () => game.user.isGM && game.users?.activeGM?.id === game.user.id && hasWriteAuthority();
  const containersBeforeSetup = game.settings?.get?.(MODULE_ID, "containerIds") ?? null;
  const freshWorld = !containersBeforeSetup?.shared;
  if (canConfigure()) {
    await ensureContainers();
  }
  if (freshWorld && canConfigure() && !allowPlayersEditMainDesk(game)) {
    await ensureFreshSharedEditingConsent({ game, isAuthorized: canConfigure });
  }
  if (canConfigure()) {
    const result = await queueSharedPermissionMaintenance();
    if (freshWorld && allowPlayersEditMainDesk(game) && result?.ok) {
      ui.notifications?.info(t("JN.Direct.DefaultSetup"));
    }
  }
  if (game.users?.activeGM?.id === game.user.id && hasWriteAuthority()) {
    try {
      await privateStore.initializePendingAssignments();
      await privateStore.orphanMissingUsers();
      const result = await privateStore.provisionEligible();
      if (result.failures.length) {
        console.error("Journalinator: private provisioning needs repair", result.failures);
        ui.notifications?.error(t("JN.Private.ProvisionPartial"));
      }
    } catch (error) {
      // Partial cleanup is retried by the next user removal or GM reload; never block module
      // startup on one undeliverable workspace.
      console.error("Journalinator: private workspace recovery was partial", error, error.failures);
    }
  }
  // User hooks are installed before the slower appearance/socket startup. A promotion or
  // demotion that arrives while the GM is still booting must not be missed until the next user
  // event; the catch-up reconcile at the end covers changes that raced the initial pass.
  Hooks.on("deleteUser", user => {
    if (game.users?.activeGM?.id !== game.user.id || !hasWriteAuthority()) return;
    privateStore.orphanUser(user.id).catch(err =>
      console.error("Journalinator: private workspace orphan failed", err, err?.failures));
  });
  // A user created, promoted or demoted while direct mode is active must not wait for a GM
  // reload to receive or lose the shared grants. Debounce the three user hooks; only the active
  // GM tab with write authority reconciles.
  let userReconcileTimer = null;
  const scheduleUserReconcile = () => {
    if (!game.user?.isGM) return;
    clearTimeout(userReconcileTimer);
    userReconcileTimer = setTimeout(() => {
      if (game.users?.activeGM?.id !== game.user.id || !hasWriteAuthority()) return;
      void (async () => {
        await queueSharedPermissionMaintenance();
        const provision = await privateStore.provisionEligible();
        if (provision.failures.length) {
          console.error("Journalinator: private provisioning needs repair", provision.failures);
          ui.notifications?.error(t("JN.Private.ProvisionPartial"));
        }
      })().catch(error =>
        console.error("Journalinator: direct-mode user reconcile failed", error));
    }, 400);
    userReconcileTimer?.unref?.();
  };
  Hooks.on("createUser", scheduleUserReconcile);
  Hooks.on("updateUser", scheduleUserReconcile);
  Hooks.on("deleteUser", scheduleUserReconcile);

  registerSocket();
  registerHistoryHooks();
  registerActivityHooks();
  startEditExpiry();
  startEditResync();
  startPrivateTransferExpiry();
  Hooks.callAll("journalinatorRegisterThemes", game.journalinator?.themes);
  await startAppearanceRuntime();
  // Catch changes that raced the first reconcile before the user listeners were installed.
  if (game.users?.activeGM?.id === game.user.id && hasWriteAuthority()) {
    try {
      await queueSharedPermissionMaintenance({ notify: false });
      const provision = await privateStore.provisionEligible();
      if (provision.failures.length) console.error("Journalinator: private provisioning needs repair", provision.failures);
    } catch (error) {
      console.error("Journalinator: direct-mode catch-up reconcile failed", error);
    }
  }
});

Hooks.on("getSceneControlButtons", controls => {
  controls.journalinator = {
    name: "journalinator",
    title: t("JN.Title"),
    icon: "fa-solid fa-note-sticky",
    order: Object.keys(controls).length,
    visible: true,
    activeTool: "open",
    tools: {
      open: {
        name: "open",
        order: 0,
        title: t("JN.Scene.Open"),
        icon: "fa-solid fa-note-sticky",
        button: true,
        onChange: (_event, active) => {
          // Closing the app activates tokens, which deactivates this control: ignore that
          // deactivating onChange and never reopen during the close-time control restore.
          if (isRestoringSceneControl()) return;
          if (!shouldOpenSceneControl(active)) return;
          openJournalApp();
        }
      }
    }
  };
});
