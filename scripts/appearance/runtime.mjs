/**
 * Runtime assembly for the appearance API.
 *
 * All Foundry/global access lives here or in the adapters. Pure registry,
 * resolver and render modules stay importable in bare Node.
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
import { extractPalette, copyPalette } from "./palettes.mjs";
import { createSceneService, createWorldSnapshotPublisher, VIEWER_STREAM, WORLD_STREAM } from "./scene-service.mjs";
import { createSharedInterfacePublisher, readPublishedInterface } from "./shared-interface.mjs";
import { createAppearanceApi } from "./api.mjs";
import { getTheme, listThemes, savedThemes, BUILTIN_THEME_IDS } from "../styles/themes.mjs";
import { projectLegacyBackground, projectLegacyInterface, projectLegacyViewer } from "./legacy.mjs";
import { cloneJson, isDefinitionId, normalizeHex } from "./schema.mjs";
import { SETTINGS, LIMITS, PALETTE_VERSION } from "./types.mjs";
import { getContainerIds } from "../store/containers.mjs";
import { privateStore, inspectWorkspace } from "../store/private-store.mjs";
import { requestEditReply } from "../socket.mjs";
import { authorityEpoch } from "../edit-session.mjs";
import { findPrivateCoordinator } from "../private/private-session.mjs";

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

const isObject = value => !!value && typeof value === "object" && !Array.isArray(value);

let runtime = null;

function currentUserId() {
  return globalThis.game?.user?.id ?? "";
}

function isGM() {
  return globalThis.game?.user?.isGM === true;
}

function hasActiveGM() {
  return Boolean(globalThis.game?.users?.activeGM);
}

function isActiveGM() {
  return isGM() && globalThis.game?.users?.activeGM?.id === currentUserId();
}

function randomID() {
  return globalThis.foundry?.utils?.randomID?.() ?? Math.random().toString(36).slice(2);
}

function getRoute(src) {
  return globalThis.foundry?.utils?.getRoute?.(src) ?? src;
}

function sceneSource(source) {
  if (!source?.id && !source?.src && !source?.color) return null;
  return {
    id: source.id ?? null,
    src: source.src ?? "",
    color: source.color ?? null
  };
}

function sceneReader(stream) {
  const scene = stream === WORLD_STREAM
    ? globalThis.game?.scenes?.active ?? null
    : (globalThis.canvas?.scene ?? globalThis.game?.scenes?.active ?? null);
  if (!scene) return null;
  let level = null;
  try { level = scene.initialLevel ?? scene.firstLevel ?? null; } catch { /* no level yet */ }
  const legacyBackground = scene.background;
  const src = level?.background?.src
    ?? (typeof legacyBackground === "string" ? legacyBackground : legacyBackground?.src)
    ?? scene.img
    ?? "";
  const color = scene.backgroundColor
    ?? (typeof legacyBackground === "object" ? legacyBackground?.color : null)
    ?? null;
  if (!src && !color) return null;
  return sceneSource({ id: scene.id ?? null, src, color });
}

function createSceneLoader(createImage = null) {
  return async (source, { signal } = {}) => {
    const doc = globalThis.document;
    if (!doc) throw new Error("image loading is unavailable");
    const image = typeof createImage === "function"
      ? createImage()
      : (typeof globalThis.Image === "function" ? new globalThis.Image() : null);
    if (!image) throw new Error("image loading is unavailable");
    if (signal?.aborted) throw new Error("aborted");
    const url = getRoute(source.src);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("image load timed out")), 8000);
      signal?.addEventListener?.("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      }, { once: true });
      image.onload = () => { clearTimeout(timer); resolve(); };
      image.onerror = () => { clearTimeout(timer); reject(new Error("image failed")); };
      image.crossOrigin = "anonymous";
      image.src = url;
    });
    const canvas = doc.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext?.("2d", { willReadFrequently: true });
    if (!context) throw new Error("2d context unavailable");
    context.drawImage(image, 0, 0, 64, 64);
    return context.getImageData(0, 0, 64, 64).data;
  };
}

function createPaletteService({ library, sceneService, loadPixels, onChange = null }) {
  const userId = currentUserId();
  function personalId(id) {
    const namespace = `user-${userId.toLowerCase()}:`;
    if (id.startsWith(namespace)) return id;
    const local = String(id).slice(String(id).indexOf(":") + 1)
      .replace(/[^a-z0-9._-]/gi, "-").toLowerCase().slice(0, 60) || "palette";
    return `${namespace}${local}`;
  }

  return Object.freeze({
    revisionFor() {
      return library?.readLibrary?.()?.revision ?? 0;
    },
    /** Slim read-only scene-service state for the Appearance panel status line. */
    status() {
      const slim = state => state ? {
        status: state.status ?? "idle",
        hasPalette: Boolean(state.palette)
      } : null;
      return {
        viewer: slim(sceneService?.getViewerState?.()),
        world: slim(sceneService?.getWorldState?.())
      };
    },
    async extract({ source, signal } = {}) {
      if (source?.pixels) {
        return extractPalette(source.pixels, source);
      }
      if (typeof loadPixels === "function" && source) {
        try {
          const pixels = await loadPixels(source, { signal });
          return extractPalette(pixels, source);
        } catch (error) {
          return { palette: null, diagnostics: [{ code: "invalid-input", message: String(error?.message ?? error) }] };
        }
      }
      return { palette: null, diagnostics: [{ code: "invalid-input", message: "palette source is unavailable" }] };
    },
    async save({ id, label, palette }) {
      if (!library || typeof library.updateLibrary !== "function") {
        return { ok: false, error: { code: "unavailable", message: "appearance library is unavailable" } };
      }
      const savedId = personalId(isDefinitionId(id) ? id : `user-${userId.toLowerCase()}:palette-${Date.now()}`);
      const copy = copyPalette(palette);
      if (!copy || copy.swatches.length === 0 || copy.swatches.length > LIMITS.paletteSwatches) {
        return { ok: false, error: { code: "invalid", message: "palette must contain 1..12 swatches" } };
      }
      const entry = {
        id: savedId,
        label: typeof label === "string" ? label.slice(0, 120) : savedId,
        palette: { ...copy, version: PALETTE_VERSION }
      };
      const result = await library.updateLibrary(section => {
        const palettes = section.palettes.filter(item => item?.id !== savedId);
        palettes.push(entry);
        return { presets: section.presets, palettes };
      });
      if (result?.ok && result.changed !== false) onChange?.("palette");
      return result?.ok ? { ...result, palette: cloneJson(entry) } : result;
    },
    get(id) {
      const section = library?.readLibrary?.();
      if (!section?.ok) return null;
      return section.palettes.find(item => item?.id === id) ?? null;
    },
    list() {
      const section = library?.readLibrary?.();
      return section?.ok ? cloneJson(section.palettes) : [];
    },
    async remove(id) {
      if (!library?.updateLibrary) return { ok: false };
      const result = await library.updateLibrary(section => {
        const palettes = section.palettes.filter(item => item?.id !== id);
        if (palettes.length === section.palettes.length) return undefined;
        return { presets: section.presets, palettes };
      });
      if (result?.ok && result.changed !== false) onChange?.("palette");
      return result;
    },
    async refresh(options = {}) {
      if (!sceneService) return { ok: false };
      await sceneService.refresh({ ...options, force: options.force !== false });
      onChange?.("palette");
      return { ok: true, viewer: sceneService.getViewerState(), world: sceneService.getWorldState() };
    }
  });
}

function setupWorldPublisher(settings) {
  return createWorldSnapshotPublisher({
    readSnapshot: () => settings.get(SETTINGS.sceneSnapshot),
    writeSnapshot: value => settings.set(SETTINGS.sceneSnapshot, value),
    isActiveGM: () => isGM() && globalThis.game?.users?.activeGM?.id === currentUserId(),
    getPublisherId: currentUserId,
    getAuthorityEpoch: () => authorityEpoch?.() ?? null
  });
}

function createLegacyBridge(registry, { sha256 } = {}) {
  const provenance = new Map();
  async function bridge(theme) {
    if (!theme?.id || BUILTIN_THEME_IDS.includes(theme.id)) return;
    let suffix;
    try {
      const bytes = new TextEncoder().encode(String(theme.id));
      const digest = await sha256(bytes);
      suffix = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      suffix = Array.from(String(theme.id)).map(character => character.charCodeAt(0).toString(16)).join("").padEnd(64, "0").slice(0, 64);
    }
    const id = `journalinator:legacy-${suffix}`;
    provenance.set(id, theme.id);
    const background = projectLegacyBackground(theme);
    const iface = projectLegacyInterface(theme);
    background.definitionId = id;
    iface.definitionId = id;
    const board = theme.materials?.board ?? {};
    let textureId = background.texture?.definitionId ?? null;
    if (board.corkTile) {
      textureId = `journalinator:texture-legacy-${suffix}`;
      if (!registry.has("texture", textureId)) {
        try {
          registry.register({
            schemaVersion: 1, id: textureId, provider: "journalinator", kind: "texture",
            label: `${theme.id} texture`, labelKey: null, preview: null,
            defaults: {
              asset: { src: board.corkTile },
              tintable: false,
              tileSize: { width: board.size ?? 320, height: board.size ?? 320 },
              scale: 1,
              strength: 1
            }
          });
        } catch (err) {
          console.warn("Journalinator: legacy theme texture bridge failed", err);
        }
      }
    }
    background.texture = { ...(background.texture ?? {}), definitionId: textureId };
    for (const [kind, defaults, label] of [
      ["background", background, `${theme.id} background`],
      ["interface", iface, `${theme.id} interface`]
    ]) {
      if (registry.has(kind, id)) continue;
      try {
        registry.register({
          schemaVersion: 1, id, provider: "journalinator", kind, label,
          labelKey: null, preview: null, defaults
        });
      } catch (err) {
        console.warn("Journalinator: legacy theme appearance bridge failed", err);
      }
    }
  }
  return { bridge, provenance };
}

function fallbackSettings() {
  return {
    get: key => globalThis.game?.settings?.get?.(MODULE_ID, key),
    set: (key, value) => globalThis.game?.settings?.set?.(MODULE_ID, key, value)
  };
}

function sharedLayoutPage() {
  const ids = getContainerIds();
  return ids ? globalThis.game?.journal?.get(ids.shared)?.pages?.get(ids.layoutPage) ?? null : null;
}

function sharedNotePage(noteId) {
  const ids = getContainerIds();
  return ids ? globalThis.game?.journal?.get(ids.shared)?.pages?.get(noteId) ?? null : null;
}

function privateWorkspaceSnapshot(workspaceId) {
  if (!workspaceId) return null;
  const page = privateStore.findById(workspaceId);
  if (!page) return null;
  const flags = privateStore.flags?.(page) ?? {};
  if (flags.ownerUserId !== currentUserId()) return null;
  if ((flags.state ?? "orphaned") !== "active") return null;
  const status = inspectWorkspace(page);
  return status?.ok ? status.workspace : null;
}

/**
 * Explicit creator/author ids for a pin target. The pure resolver chooses the
 * first id in precedence; the runtime only supplies the stored identities.
 */
function targetPinPlayers(target) {
  if (!target || (target.kind !== "anchor-pin" && target.kind !== "board-pin")) return {};
  if (target.board === "private") {
    const workspace = privateWorkspaceSnapshot(target.workspaceId);
    if (!workspace) return {};
    if (target.kind === "anchor-pin") {
      const anchor = workspace.layout?.cards?.[target.noteId]?.anchors?.[target.anchorId];
      return {
        creatorPlayerId: anchor?.createdBy ?? null,
        noteAuthorId: workspace.notes?.[target.noteId]?.authorId ?? null
      };
    }
    const pin = workspace.layout?.pins?.[target.pinId];
    return {
      creatorPlayerId: pin?.createdBy ?? null,
      noteAuthorId: pin?.noteId ? workspace.notes?.[pin.noteId]?.authorId ?? null : null
    };
  }
  const layout = sharedLayoutPage();
  if (target.kind === "anchor-pin") {
    const anchor = layout?.system?.cards?.[target.noteId]?.anchors?.[target.anchorId];
    return {
      creatorPlayerId: anchor?.createdBy ?? null,
      noteAuthorId: sharedNotePage(target.noteId)?.system?.authorId ?? null
    };
  }
  const pin = layout?.system?.pins?.[target.pinId];
  return {
    creatorPlayerId: pin?.createdBy ?? null,
    noteAuthorId: pin?.noteId ? sharedNotePage(pin.noteId)?.system?.authorId ?? null : null
  };
}

function playerColorFor(userId) {
  if (!userId) return null;
  return normalizeHex(globalThis.game?.users?.get?.(userId)?.color) ?? null;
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
  const shared = createSharedAdapter({
    getLayoutPage: () => {
      const ids = getContainerIds();
      return ids ? globalThis.game?.journal?.get(ids.shared)?.pages?.get(ids.layoutPage) ?? null : null;
    },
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
    randomID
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
    sourceReader: stream => sceneReader(stream),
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

  /** Preload assets referenced by resolved targets without blocking resolution. */
  function preloadResolved(targets = []) {
    const refs = [];
    for (const target of targets) {
      try {
        const resolved = api.resolve({ target });
        for (const entry of resolved?.dependencies?.assets ?? []) {
          if (entry?.src) refs.push({ src: entry.src });
        }
      } catch {
        // Authorization failures and invalid targets simply have nothing to preload.
      }
    }
    const unique = [...new Map(refs.map(ref => [ref.src, ref])).values()];
    if (unique.length && typeof assetService.preload === "function") void assetService.preload(unique);
  }

  /** Every authorized persisted appearance target whose assets should be warm. */
  function persistedAppearanceTargets() {
    const targets = [{ kind: "shared-background" }];
    if (currentUserId()) targets.push({ kind: "viewer", userId: currentUserId() });
    const ids = getContainerIds();
    const shared = ids ? globalThis.game?.journal?.get(ids.shared) ?? null : null;
    const layout = ids ? shared?.pages?.get(ids.layoutPage) ?? null : null;
    for (const page of shared?.pages ?? []) {
      if (page?.type !== `${MODULE_ID}.note` || page.system?.deleted) continue;
      if (isObject(page.system?.appearance)) {
        targets.push({ kind: "note", board: "shared", noteId: page.id });
      }
      for (const link of page.system?.links ?? []) {
        if (isObject(link?.appearance) && link?.id) {
          targets.push({ kind: "note-link", board: "shared", noteId: page.id, linkId: link.id });
        }
      }
    }
    for (const [noteId, card] of Object.entries(layout?.system?.cards ?? {})) {
      for (const [anchorId, anchor] of Object.entries(card?.anchors ?? {})) {
        if (isObject(anchor?.appearance)) {
          targets.push({ kind: "anchor-pin", board: "shared", noteId, anchorId });
        }
      }
    }
    for (const [pinId, pin] of Object.entries(layout?.system?.pins ?? {})) {
      if (isObject(pin?.appearance)) targets.push({ kind: "board-pin", board: "shared", pinId });
    }
    for (const [linkId, link] of Object.entries(layout?.system?.pinLinks ?? {})) {
      if (isObject(link?.appearance)) targets.push({ kind: "pin-link", board: "shared", linkId });
    }
    for (const page of privateStore.pages?.() ?? []) {
      const flags = privateStore.flags?.(page) ?? {};
      if (flags.ownerUserId !== currentUserId() || (flags.state ?? "orphaned") !== "active") continue;
      const status = inspectWorkspace(page);
      if (!status?.ok) continue;
      if (isObject(status.workspace.layout?.appearance)) {
        targets.push({ kind: "private-background", workspaceId: page.id });
      }
      for (const [noteId, note] of Object.entries(status.workspace.notes ?? {})) {
        if (note?.deleted) continue;
        if (isObject(note?.appearance)) {
          targets.push({ kind: "note", board: "private", workspaceId: page.id, noteId });
        }
        for (const link of note?.links ?? []) {
          if (isObject(link?.appearance) && link?.id) {
            targets.push({
              kind: "note-link", board: "private", workspaceId: page.id, noteId, linkId: link.id
            });
          }
        }
      }
      for (const [noteId, card] of Object.entries(status.workspace.layout?.cards ?? {})) {
        for (const [anchorId, anchor] of Object.entries(card?.anchors ?? {})) {
          if (isObject(anchor?.appearance)) {
            targets.push({ kind: "anchor-pin", board: "private", workspaceId: page.id, noteId, anchorId });
          }
        }
      }
      for (const [pinId, pin] of Object.entries(status.workspace.layout?.pins ?? {})) {
        if (isObject(pin?.appearance)) {
          targets.push({ kind: "board-pin", board: "private", workspaceId: page.id, pinId });
        }
      }
      for (const [linkId, link] of Object.entries(status.workspace.layout?.pinLinks ?? {})) {
        if (isObject(link?.appearance)) {
          targets.push({ kind: "pin-link", board: "private", workspaceId: page.id, linkId });
        }
      }
    }
    return targets;
  }

  let preloadScheduled = false;
  function schedulePreload() {
    if (preloadScheduled || disposed || !ready) return;
    preloadScheduled = true;
    queueMicrotask(() => {
      preloadScheduled = false;
      if (!disposed && ready) preloadResolved(persistedAppearanceTargets());
    });
  }
  const hookIds = [];

  function addHook(name, fn) {
    if (typeof globalThis.Hooks?.on !== "function") return;
    const id = globalThis.Hooks.on(name, fn);
    hookIds.push([name, id]);
  }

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
      addHook("canvasReady", refreshSources);
      addHook("updateScene", refreshSources);
      addHook("createUser", refreshSources);
      addHook("deleteUser", refreshSources);
      addHook("userConnected", refreshSources);
      addHook("updateSetting", detail => {
        const key = typeof detail?.key === "string" ? detail.key : "";
        const matches = name => key === name || key.endsWith(`.${name}`);
        // Scene images and palettes are expensive; an unrelated module setting must not reload.
        const ownKeys = [...Object.values(SETTINGS), "boardTheme"];
        const ours = key.startsWith(`${MODULE_ID}.`) || ownKeys.includes(key);
        if (!ours) return;
        refreshSources();
        if (key.includes("appearance") || key === "boardTheme") {
          eventHub.emit("settings", []);
        }
        if (matches(SETTINGS.sharedInterface)) void publishSharedInterface();
        if (matches(SETTINGS.interfaceSnapshot)) eventHub.emit("settings", []);
        schedulePreload();
      });
      addHook("updateJournalEntryPage", () => {
        eventHub.emit("settings", []);
        schedulePreload();
      });
      addHook("deleteJournalEntryPage", () => {
        eventHub.emit("settings", []);
        schedulePreload();
      });
      addHook("updateUser", user => {
        refreshSources();
        if (user?.id) eventHub.emit("settings", []);
        schedulePreload();
      });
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
      preloadResolved(persistedAppearanceTargets());
      return api;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      ready = false;
      for (const [name, id] of hookIds) globalThis.Hooks?.off?.(name, id);
      hookIds.length = 0;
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
