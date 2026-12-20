/**
 * Runtime assembly for the appearance API.
 *
 * All Foundry/global access lives here or in the adapters and the extracted runtime
 * modules: `runtime/environment.mjs` (identity, scene reads, image loading),
 * `runtime/context.mjs` (stored resolution inputs), `runtime/palette-service.mjs`,
 * `runtime/legacy-bridge.mjs`, `runtime/preload.mjs` (target inventory and cache warming)
 * and `runtime/hooks.mjs` (Foundry hook wiring). Pure registry, resolver and render modules
 * stay importable in bare Node. This file remains the composition root and lifecycle owner.
 */
import { createEventHub } from "./events.mjs";
import { createRegistry, definitionRegistry } from "./registry.mjs";
import { installGeneratedBuiltins } from "./builtins.mjs";
import { createAssetService } from "./assets.mjs";
import { createPreferencesAdapter } from "./adapters/preferences.mjs";
import { createSharedAdapter } from "./adapters/shared.mjs";
import { createPrivateAdapter } from "./adapters/private.mjs";
import { createSharedInterfaceAdapter } from "./adapters/shared-interface.mjs";
import { createPresets } from "./presets.mjs";
import { createSceneService, createWorldSnapshotPublisher, WORLD_STREAM } from "./scene-service.mjs";
import { createSharedInterfacePublisher, readPublishedInterface } from "./shared-interface.mjs";
import { createAppearanceApi } from "./api.mjs";
import { getTheme, listThemes } from "../styles/themes.mjs";
import { projectLegacyViewer } from "./legacy.mjs";
import { SETTINGS } from "./types.mjs";
import { getContainerIds } from "../store/containers.mjs";
import { resolveLayoutPage } from "../store/desk-binding.mjs";
import { privateStore, inspectWorkspace } from "../store/private-store.mjs";
import { notesStore } from "../store/notes-store.mjs";
import { directModeWritable } from "../store/direct-permissions.mjs";
import { isDirectWriteMode } from "../store/write-mode.mjs";
import { requestEditReply } from "../socket.mjs";
import { authorityEpoch } from "../edit-session.mjs";
import { findPrivateCoordinator } from "../private/private-session.mjs";
import {
  createSceneLoader, currentUserId, getRoute, hasActiveGM, isActiveGM, isGM, randomID, sceneReader
} from "./runtime/environment.mjs";
import {
  playerColorFor, privateWorkspaceSnapshot, sharedNotePage, targetPinPlayers
} from "./runtime/context.mjs";
import { createPaletteService } from "./runtime/palette-service.mjs";
import { createLegacyBridge } from "./runtime/legacy-bridge.mjs";
import { createPreloadController } from "./runtime/preload.mjs";
import { createHookBridge } from "./runtime/hooks.mjs";

const MODULE_ID = "fvtt-journalinator";

/**
 * Resolution diagnostics that mean the current shared-interface input is not a
 * trustworthy look. Publication must leave the last durable snapshot untouched
 * rather than replacing it with built-in defaults.
 */
const ALWAYS_PUBLISH_BLOCKING = new Set([
  "invalid-input", "incompatible", "unsupported-version", "missing-asset"
]);
/**
 * A missing swatch/palette ColorValue resolves to its stored per-reference
 * fallback and is still a valid look. Only a missing interface definition (the
 * `/definitionId` reference) makes the resolved interface untrustworthy.
 */
function isPublicationBlocker(diagnostic) {
  const code = diagnostic?.code;
  if (ALWAYS_PUBLISH_BLOCKING.has(code)) return true;
  return code === "missing-definition"
    && typeof diagnostic.path === "string"
    && diagnostic.path.endsWith("/definitionId");
}

/** Stable cache signature for follower diagnostics; full objects stay out of the key. */
function diagnosticsKey(diagnostics) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return null;
  const entries = [...new Set(diagnostics.map(diagnostic =>
    `${diagnostic?.code ?? ""}:${diagnostic?.path ?? ""}`))].sort();
  return entries.length ? entries.join("|") : null;
}

let runtime = null;

function setupWorldPublisher(settings) {
  return createWorldSnapshotPublisher({
    readSnapshot: () => settings.get(SETTINGS.sceneSnapshot),
    writeSnapshot: value => settings.set(SETTINGS.sceneSnapshot, value),
    isActiveGM: () => isGM() && globalThis.game?.users?.activeGM?.id === currentUserId(),
    getPublisherId: currentUserId,
    getAuthorityEpoch: () => authorityEpoch?.() ?? null
  });
}

function fallbackSettings() {
  return {
    get: key => globalThis.game?.settings?.get?.(MODULE_ID, key),
    set: (key, value) => globalThis.game?.settings?.set?.(MODULE_ID, key, value)
  };
}

export function createAppearanceRuntime({
  registry = definitionRegistry,
  settings = fallbackSettings(),
  sha256 = bytes => globalThis.crypto.subtle.digest("SHA-256", bytes),
  now = () => Date.now(),
  createImage = null
} = {}) {
  installGeneratedBuiltins(registry);
  let paletteRevision = 0;
  let ready = false;
  let sourcesReady = false;
  let disposed = false;
  const eventHub = createEventHub({
    getRegistryRevision: () => registry.revision,
    getPaletteRevision: () => paletteRevision
  });
  eventHub.subscribe({}, event => {
    if (event.types?.includes("palette")) paletteRevision += 1;
    const republish = event.types?.includes("palette")
      || event.types?.includes("definition")
      || event.types?.includes("asset");
    if (republish && ready && sourcesReady && !disposed) void publishSharedInterface();
    try {
      if (event.types?.includes("definition")) {
        globalThis.Hooks?.callAll?.("journalinatorAppearanceDefinitionChanged", event);
      } else {
        globalThis.Hooks?.callAll?.("journalinatorAppearanceChanged", event);
      }
    } catch (err) {
      console.error("Journalinator: appearance change hook failed", err);
    }
  });
  const assetService = createAssetService({
    getRoute,
    ...(typeof createImage === "function" ? { createImage } : {}),
    onInvalidate: () => eventHub.emit("asset", [])
  });
  const preferences = createPreferencesAdapter({
    getSetting: key => settings.get(key),
    setSetting: (key, value) => settings.set(key, value),
    currentUserId,
    randomID,
    legacy: () => {
      const themeId = globalThis.game?.settings?.get?.(MODULE_ID, "boardTheme") ?? "stylized";
      return projectLegacyViewer(getTheme(themeId), themeId);
    }
  });
  const resolvedLayoutPage = () => {
    const ids = getContainerIds();
    return ids ? resolveLayoutPage(null, { ids }) : null;
  };
  const isBoundLayoutPage = page => {
    if (!page || page.type !== "fvtt-journalinator.layout") return false;
    const ids = getContainerIds();
    if (!ids?.layoutPage || page.id !== ids.layoutPage) return false;
    return resolvedLayoutPage() === page;
  };
  const shared = createSharedAdapter({
    getLayoutPage: resolvedLayoutPage,
    getNotePage: id => {
      const ids = getContainerIds();
      return ids ? globalThis.game?.journal?.get(ids.shared)?.pages?.get(id) ?? null : null;
    },
    getTheme: () => getTheme(globalThis.game?.settings?.get?.(MODULE_ID, "boardTheme") ?? "stylized"),
    legacyThemeId: () => globalThis.game?.settings?.get?.(MODULE_ID, "boardTheme") ?? "stylized",
    requestEditReply,
    currentUserId,
    isGM,
    hasActiveGM,
    randomID,
    isDirectWriteMode,
    directModeWritable,
    isSharedSchemaCurrent: () => notesStore.getSchemaStatus().current,
    isBoundLayoutPage
  });
  const privateAdapter = createPrivateAdapter({
    getWorkspacePage: workspaceId => privateStore.findById(workspaceId) ?? null,
    getWorkspace: workspaceId => {
      const page = privateStore.findById(workspaceId) ?? null;
      if (!page) return null;
      const status = inspectWorkspace(page);
      return status.ok ? { workspace: status.workspace, page } : null;
    },
    currentUserId,
    isGM,
    randomID,
    privateStore,
    getTheme: () => getTheme(globalThis.game?.settings?.get?.(MODULE_ID, "boardTheme") ?? "stylized"),
    coordinator: (workspaceId, noteId) => findPrivateCoordinator(workspaceId, noteId)
  });

  const interfacePublisher = createSharedInterfacePublisher({
    isActiveGM,
    getPublisherId: currentUserId,
    getAuthorityEpoch: () => authorityEpoch?.() ?? null,
    readSnapshot: () => settings.get(SETTINGS.interfaceSnapshot),
    writeSnapshot: value => settings.set(SETTINGS.interfaceSnapshot, value)
  });
  const sharedInterface = createSharedInterfaceAdapter({
    readEnvelope: () => settings.get(SETTINGS.sharedInterface),
    writeEnvelope: envelope => settings.set(SETTINGS.sharedInterface, envelope),
    currentUserId,
    isGM,
    hasActiveGM,
    isActiveGM,
    randomID,
    onChanged: () => { void publishSharedInterface(); }
  });

  const publisher = setupWorldPublisher(settings);
  const sceneService = createSceneService({
    sourceReader: stream => sceneReader(stream, WORLD_STREAM),
    loader: createSceneLoader(createImage),
    snapshotPublisher: publisher
  });

  const palettesService = createPaletteService({
    library: preferences,
    sceneService,
    loadPixels: createSceneLoader(createImage),
    onChange: () => eventHub.emit("palette", [])
  });

  let facade = null;
  const presetsService = createPresets({
    currentUserId,
    randomID,
    library: preferences,
    transport: {
      plan: request => facade.settings.plan(request),
      apply: request => facade.settings.apply(request),
      applyGroup: async (group, { requestId } = {}) => {
        const writes = Array.isArray(group?.writes) ? group.writes : [];
        if (!writes.length) return { ok: false, error: { code: "invalid", message: "empty preset group" } };
        if (group.aggregate === "private-workspace"
            && typeof privateAdapter.applyGroup === "function") {
          return privateAdapter.applyGroup(group, { requestId });
        }
        const viewerGroup = writes.every(write => write.target?.kind === "viewer");
        if (viewerGroup && typeof preferences.applyGroup === "function") {
          return preferences.applyGroup(group, { requestId });
        }
        const first = writes[0];
        const sameTarget = writes.every(write =>
          JSON.stringify(write.target) === JSON.stringify(first.target));
        if (sameTarget) {
          const set = {};
          const unset = [];
          for (const write of writes) {
            for (const [key, value] of Object.entries(write.patch?.set ?? {})) set[key] = value;
            unset.push(...(write.patch?.unset ?? []));
          }
          return facade.settings.apply({
            target: first.target,
            expectedRevision: first.expectedRevision,
            expectedWorkspaceRevision: first.expectedWorkspaceRevision,
            lease: first.lease,
            patch: { set, unset },
            requestId
          });
        }
        // Multiple document targets in one aggregate cannot be one Foundry write.
        // Apply sequentially and report the last revision; presets.apply records group status.
        let changed = false;
        let revision = null;
        for (const write of writes) {
          const result = await facade.settings.apply({ ...write, requestId });
          if (!result?.ok) return result;
          changed ||= result.changed === true;
          revision = result.revision ?? revision;
        }
        return { ok: true, changed, revision };
      }
    },
    builtins: []
  });

  facade = createAppearanceApi({
    registry,
    assets: assetService,
    palettesService,
    presetsService,
    events: eventHub,
    adapters: { shared, private: privateAdapter, preferences, sharedInterface },
    currentUserId,
    randomID,
    isReady: () => runtime?.ready === true,
    getContext: target => {
      const values = {};
      const viewerPalette = sceneService.getViewerState().palette;
      const worldPalette = sceneService.getWorldState().palette;
      if (target?.kind === "viewer") {
        const sharedRead = shared.read({ kind: "shared-background" });
        values.sharedBackground = sharedRead?.effectiveInput?.background ?? {};
        // Followers paint from the durable published snapshot, never from the
        // shared interface envelope (which may hold unpublished GM edits).
        let published = null;
        let snapshotDiagnostics = [];
        try {
          published = readPublishedInterface(settings.get(SETTINGS.interfaceSnapshot));
          snapshotDiagnostics = published?.diagnostics ?? [];
        } catch {
          // A settings read failure must degrade to the normal live fallback,
          // never break viewer resolution.
          snapshotDiagnostics = [{
            code: "invalid-input",
            path: "/interface",
            message: "shared interface snapshot could not be read"
          }];
        }
        const usable = published?.status === "ready" ? published : null;
        values.sharedInterface = usable?.value ?? null;
        // Revision and (valid) key describe the snapshot even when its value is
        // unusable; they help the resolver key distinguish fallback states.
        values.sharedInterfaceRevision = published?.revision ?? null;
        values.sharedInterfaceKey = published?.key ?? null;
        // Fallback/malformed snapshots still carry a diagnostic explaining why
        // the resolver had to use built-in defaults.
        values.sharedInterfaceDiagnostics = snapshotDiagnostics;
        values.sharedInterfaceDiagnosticsKey = diagnosticsKey(snapshotDiagnostics);
        values.livePalettes = { viewer: viewerPalette, world: worldPalette };
      } else if (target?.kind === "shared-interface") {
        // The active GM publishes the shared interface; it must resolve from
        // the world palette, never the palette that GM happens to view locally.
        values.livePalettes = { viewer: worldPalette, world: worldPalette };
      } else {
        values.livePalettes = { viewer: viewerPalette, world: worldPalette };
      }
      values.legacyThemeId = globalThis.game?.settings?.get?.(MODULE_ID, "boardTheme") ?? "stylized";
      values.playerColorFor = playerColorFor;
      values.playerColors = Object.fromEntries(
        [...(globalThis.game?.users ?? [])].map(user => [user.id, user.color ?? null])
      );
      Object.assign(values, targetPinPlayers(target));
      if (target?.noteId) {
        const note = target.board === "private"
          ? privateWorkspaceSnapshot(target.workspaceId)?.notes?.[target.noteId] ?? null
          : sharedNotePage(target.noteId);
        values.legacySelectedLayout = note?.system?.layout ?? note?.layout ?? "plain";
      }
      return values;
    }
  });

  const api = facade;
  const bridge = createLegacyBridge(registry, { sha256 });
  const preload = createPreloadController({
    getApi: () => api,
    assets: assetService,
    isReady: () => ready,
    isDisposed: () => disposed,
    moduleId: MODULE_ID
  });
  const hooks = createHookBridge({
    moduleId: MODULE_ID,
    events: eventHub,
    refreshSources,
    publishSharedInterface,
    schedulePreload: preload.schedule
  });

  async function refreshSources() {
    if (!ready || disposed) return;
    // Every client owns a world stream: a GM publishes, followers consume the
    // durable snapshot. Players must never skip this and get stuck on idle.
    await sceneService.refresh({ viewer: true, world: true });
    if (disposed) return;
    sourcesReady = true;
    eventHub.emit("palette", []);
    await publishSharedInterface();
  }

  /**
   * Resolves the shared interface against the world palette and publishes it as
   * the active GM. Never throws: a failed publication leaves the last durable
   * snapshot authoritative and runtime startup intact.
   */
  async function publishSharedInterface() {
    if (!ready || !sourcesReady || disposed) return null;
    if (!interfacePublisher.isActiveGM()) return null;
    let resolved;
    try {
      const worldPalette = sceneService.getWorldState().palette;
      resolved = api.resolve({
        target: { kind: "shared-interface" },
        context: { livePalettes: { viewer: worldPalette, world: worldPalette } }
      });
    } catch (error) {
      console.warn("Journalinator: shared interface resolution failed", error);
      return null;
    }
    if (disposed || !interfacePublisher.isActiveGM()) return null;
    const diagnostics = Array.isArray(resolved?.diagnostics) ? resolved.diagnostics : [];
    const blocking = diagnostics.filter(isPublicationBlocker);
    if (blocking.length) {
      // An unreadable or incomplete shared-interface state must not overwrite
      // the last good snapshot with built-in defaults.
      console.warn(
        "Journalinator: shared interface publication skipped",
        blocking.map(diagnostic => diagnostic.code)
      );
      return null;
    }
    if (resolved?.value === null || resolved?.value === undefined) {
      console.warn("Journalinator: shared interface publication skipped: no resolved interface");
      return null;
    }
    const previous = interfacePublisher.readSnapshot();
    try {
      const snapshot = await interfacePublisher.publish({
        interface: resolved?.value,
        interfaceKey: resolved?.key,
        verify: () => !disposed && interfacePublisher.isActiveGM()
      });
      if (snapshot && snapshot.revision !== previous?.revision) {
        // Broadcast: viewer-target subscribers must re-resolve too.
        eventHub.emit("settings", []);
      }
      return snapshot;
    } catch (error) {
      console.warn("Journalinator: shared interface publication failed", error);
      return null;
    }
  }

  const instance = {
    api,
    registry,
    assets: assetService,
    events: eventHub,
    sceneService,
    presets: presetsService,
    palettes: palettesService,
    adapters: { shared, private: privateAdapter, preferences, sharedInterface },
    publisher,
    get ready() { return ready; },
    async begin() {
      if (ready || disposed) return api;
      ready = true;
      installGeneratedBuiltins(registry);
      hooks.connect();
      await Promise.all(listThemes().map(theme => bridge.bridge(theme).catch(() => null)));
      if (disposed) return api;
      try {
        globalThis.Hooks?.callAll?.("journalinatorRegisterAppearance", api);
      } catch (err) {
        console.error("Journalinator: appearance registration hook failed", err);
      }
      await sceneService.refresh({ viewer: true, world: true });
      if (disposed) return api;
      sourcesReady = true;
      await publishSharedInterface();
      if (disposed) return api;
      preload.preloadNow();
      return api;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      ready = false;
      hooks.dispose();
      assetService.dispose();
      sceneService.dispose();
      eventHub.dispose();
      if (globalThis.game?.journalinator?.appearance === api) {
        delete globalThis.game.journalinator.appearance;
      }
    },
    bridgeTheme(theme) {
      if (!ready || disposed) return null;
      return bridge.bridge(theme);
    },
    provenance: bridge.provenance
  };
  return Object.freeze(instance);
}

let settingsRegistered = false;

export function installAppearanceRuntime(options = {}) {
  if (runtime) return runtime;
  const game = globalThis.game;
  const settings = options.settings ?? fallbackSettings();
  if (game?.settings?.register && !settingsRegistered) {
    settingsRegistered = true;
    game.settings.register(MODULE_ID, SETTINGS.preferences, {
      scope: "client", config: false, type: Object,
      default: { version: 1, users: {} }
    });
    game.settings.register(MODULE_ID, SETTINGS.library, {
      scope: "client", config: false, type: Object,
      default: { version: 1, users: {} }
    });
    game.settings.register(MODULE_ID, SETTINGS.sceneSnapshot, {
      scope: "world", config: false, type: Object, default: null
    });
    game.settings.register(MODULE_ID, SETTINGS.sharedInterface, {
      scope: "world", config: false, type: Object, default: null
    });
    game.settings.register(MODULE_ID, SETTINGS.interfaceSnapshot, {
      scope: "world", config: false, type: Object, default: null
    });
  }
  runtime = createAppearanceRuntime({ ...options, settings });
  // Augment, never replace, the existing themes API object.
  if (game) {
    game.journalinator = game.journalinator ?? {};
    game.journalinator.appearance = runtime.api;
  }
  return runtime;
}

export async function startAppearanceRuntime(options = {}) {
  if (!runtime) runtime = installAppearanceRuntime(options);
  return runtime.begin();
}

export function getAppearanceRuntime() {
  return runtime;
}

export function disposeAppearanceRuntime() {
  runtime?.dispose();
  runtime = null;
}
