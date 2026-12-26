/**
 * Non-DOM customization operations for the journal app.
 *
 * Owns target resolution, canonical appearance reads/writes, renderer selection,
 * personal note-preset snapshots, direct shared note/graph writes and creation
 * defaults. It never mounts controls or owns panel/dropdown lifecycle; the app
 * appearance bridge supplies the host seams and keeps UI wiring.
 *
 * The controller works through the host's documented internal seams
 * (`_currentView`, `_sharedCanvas`, `_privateWorkspace`, `_noteFor`, `_noteRecord`,
 * `_noteLocked`, `_selectionNoteLocked`, `_sharedWritable`, `_warnIncompatible`,
 * `_warnLocked`, `_withShortLease`, `_sharedEditor`, `_creation`) and never touches
 * another module's private class fields.
 */
import { themeNoteAppearance } from "../visual-style.mjs";
import {
  canvasHistoryGroup, registerCanvasHistoryRequest, withCanvasHistoryGroupId
} from "../../canvas-history.mjs";
import { historyGroupId } from "../../direct-history-appearance.mjs";
import { requestEditReply, requestWrite } from "../../socket.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { privateStore } from "../../store/private-store.mjs";
import { getContainerIds } from "../../store/containers.mjs";
import { resolveLayoutPage } from "../../store/desk-binding.mjs";
import { getTheme } from "../../styles/themes.mjs";
import { resolveSkin } from "../../skins/registry.mjs";
import { threadLayerSpecs } from "../../link-thread.mjs";
import { DEFAULT_NEW_LINK_COLOR } from "../../link-colors.mjs";
import { resolveAuthorColor, gameUserColor } from "../../author-colors.mjs";
import { cloneJson, normalizeHex } from "../../appearance/schema.mjs";
import {
  applyDirectNoteAppearance,
  applyDirectSharedAppearance as applyDirectSharedTargetAppearance,
  planDirectNoteAppearance,
  planDirectSharedAppearance as planDirectSharedTargetAppearance
} from "../../appearance/direct-shared.mjs";
import { personalPresetId } from "../../appearance/presets.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { creationTypeForNote } from "../creation-registry.mjs";
import { creationRegistry } from "./creation.mjs";
import {
  anchorPinTarget, boardPinTarget, noteLinkTarget, noteTarget as buildNoteTarget,
  pinLinkTarget, viewerTarget
} from "../../appearance/target-builders.mjs";
import {
  ensureLinkPenDefault, waitForLinkPenDefault
} from "../../appearance/link-creation.mjs";
import { getLinkPen } from "../../pen-store.mjs";
import { directModeWritable } from "../../store/direct-permissions.mjs";
import { appearanceFacade } from "./access.mjs";

export { applyDirectNoteAppearance, planDirectNoteAppearance };

/** Current pen theme used by link previews and creation defaults. */
export function penTheme() {
  return getTheme(game.settings.get("fvtt-journalinator", "boardTheme") ?? "stylized");
}

/**
 * Build and persist one personal note preset from the canonical STORED note appearance.
 * Exported for focused tests; production always enters through the selected-note column.
 */
export async function persistNoteAppearancePreset({
  appearance, target, note, label, userId, includeContent = false, localId = notePresetLocalId()
} = {}) {
  const name = typeof label === "string" ? label.trim() : "";
  if (!appearance || !target || !note || !userId || !name) return { ok: false };
  let stored = null;
  try {
    stored = appearance.settings.read(target)?.stored?.note ?? null;
  } catch {
    return { ok: false };
  }
  if (!stored || typeof stored !== "object") return { ok: false };
  const preset = {
    version: 1,
    id: personalPresetId(userId, localId),
    label: name,
    values: { note: cloneJson(stored) },
    creationTypeId: creationTypeForNote(note),
    ...(includeContent ? { content: String(note.system?.body ?? note.body ?? "") } : {}),
    unset: []
  };
  try {
    const saved = await appearance.presets.register(preset, { persist: true });
    return saved ? { ok: true, preset: saved } : { ok: false };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Unique personal preset local id (the personal namespace is added by the preset API). */
function notePresetLocalId() {
  let random = "";
  try {
    if (globalThis.crypto?.getRandomValues) {
      const buffer = new Uint32Array(1);
      globalThis.crypto.getRandomValues(buffer);
      random = buffer[0].toString(36);
    }
  } catch { /* fall through to Math.random */ }
  if (!random) random = Math.floor(Math.random() * 0xffffffff).toString(36);
  return `note-${Date.now().toString(36)}-${random}`.toLowerCase().slice(0, 80);
}

/** Resolve one referenced shared note through the live store without a full-board scan. */
function directNotePage(noteId) {
  try {
    return notesStore.getNote(noteId);
  } catch {
    return null;
  }
}

export function planDirectSharedAppearance(options = {}) {
  return planDirectSharedTargetAppearance({
    ...options,
    getNotePage: options.getNotePage ?? directNotePage
  });
}

export async function applyDirectSharedAppearance(page, options = {}) {
  return applyDirectSharedTargetAppearance(page, {
    ...options,
    getNotePage: options.getNotePage ?? directNotePage
  });
}

/**
 * @param {Object} host
 * @param {{ getAppearance?: ()=>Object|null, getDocument?: ()=>Object|null }} options
 */
export function createAppearanceEngine(host, {
  getAppearance = appearanceFacade,
  getDocument = () => null
} = {}) {
  function withAppearanceLease(noteId, action) {
    const editor = host._sharedEditor?.();
    if (editor?.noteId === noteId && editor.appearanceLease) return action(editor.appearanceLease);
    return host._withShortLease(noteId, action);
  }

  function refreshInspectors() {
    for (const canvas of [host._sharedCanvas(), host._privateWorkspace()?.canvas]) {
      canvas?.rightInspector?.update();
      canvas?.rightInspector?.ensureVisible();
    }
  }

  async function applyWithHistory(appearance, request, group = null) {
    const requestId = globalThis.foundry?.utils?.randomID?.() ?? globalThis.crypto.randomUUID();
    const groupId = canvasHistoryGroup(group);
    registerCanvasHistoryRequest(requestId, groupId);
    const result = await appearance.settings.apply({ ...request, requestId, canvasHistoryGroup: groupId });
    refreshInspectors();
    return result;
  }

  /** The shared layout page (the owner of cards/pins), or null when it is unavailable. */
  function sharedLayoutPage() {
    try {
      const ids = getContainerIds();
      if (!ids?.shared) return null;
      return resolveLayoutPage(null, { ids });
    } catch {
      return null;
    }
  }

  /** Document that owns one direct graph appearance target. */
  function directGraphPage(target) {
    if (target?.kind === "note-link") return notesStore.getNote(target.noteId);
    return sharedLayoutPage();
  }

  /**
   * Direct-mode shared link/anchor/pin appearance write. The target read is the permission and
   * revision preflight; the authoritative envelope checks happen against the live page. A
   * private target, world publication, stamp or sub-board never enters this branch.
   */
  async function applyDirectGraphAppearance(target, patch, read, { historyGroup = null } = {}) {
    if (!directModeWritable() || !notesStore.getSchemaStatus().current) {
      return { ok: false, changed: false, reason: "forbidden" };
    }
    const diagnostics = read?.diagnostics ?? [];
    if (diagnostics.some(diagnostic => diagnostic.code === "missing-target")) {
      return { ok: false, changed: false, reason: "missing" };
    }
    if (diagnostics.some(diagnostic => [
      "forbidden", "unavailable", "invalid-input", "incompatible", "unsupported-version"
    ].includes(diagnostic.code))) {
      return { ok: false, changed: false, reason: "forbidden" };
    }
    const page = directGraphPage(target);
    if (!page) return { ok: false, changed: false, reason: "missing" };
    const result = await applyDirectSharedAppearance(page, {
      target,
      patch,
      expectedRevision: Number.isInteger(read?.revision) ? read.revision : 0,
      actorId: globalThis.game?.user?.id ?? null,
      isNoteLocked: noteId => host._sharedCanvas?.()?.isNoteLocked?.(noteId) === true
        || host._noteLocked?.(noteId) === true,
      historyGroup
    });
    if (result.ok === true) refreshInspectors();
    return result;
  }

  function linkAppearanceTarget({ noteId = null, linkId = null, boardPin = false } = {}) {
    if (!linkId) return null;
    if (host._currentView() === "private") {
      const page = host._privateWorkspace().page;
      if (!page?.id) return null;
      return boardPin
        ? pinLinkTarget({ board: "private", workspaceId: page.id, linkId })
        : noteLinkTarget({ board: "private", workspaceId: page.id, noteId, linkId });
    }
    return boardPin
      ? pinLinkTarget({ board: "shared", linkId })
      : noteLinkTarget({ board: "shared", noteId, linkId });
  }

  function resolveLinkAppearance(context = {}) {
    const appearance = getAppearance();
    const target = linkAppearanceTarget(context);
    if (!appearance || !target) return null;
    try {
      const resolved = appearance.resolve({ target });
      const value = resolved?.value ?? null;
      return value?.link ?? value ?? null;
    } catch {
      return null;
    }
  }

  /** Canonical preview appearance for the legacy pen style. */
  function resolvePenAppearance(style = {}) {
    const appearance = getAppearance();
    if (!appearance || !style) return null;
    const theme = penTheme();
    const palette = theme?.links?.colors ?? {};
    // Match projectLegacyLink: an empty slot resolves to link1/link2, not the
    // material dye/accent. A new link without an envelope must look like the preview.
    const primarySlot = style.color || "link1";
    const secondarySlot = style.secondaryColor || "link2";
    const primary = style.color ? palette[primarySlot] ?? theme?.materials?.threads?.dyes?.[0] ?? DEFAULT_NEW_LINK_COLOR : DEFAULT_NEW_LINK_COLOR;
    const secondary = palette[secondarySlot] ?? theme?.materials?.threads?.dyes?.[1] ?? "#c7a45e";
    const values = {
      materialId: style.material === "double"
        ? "journalinator:link-double" : "journalinator:link-linen",
      thickness: Number(style.thickness) || 7,
      hang: Number.isFinite(Number(style.slack)) ? Number(style.slack) : 0.09,
      color: { type: "literal", value: primary },
      secondaryColor: { type: "literal", value: secondary },
      pattern: style.pattern,
      ends: style.ends
    };
    try {
      const resolved = appearance.resolve({
        target: viewerTarget(game.user.id),
        draft: { set: { placement: { link: values } } }
      });
      return resolved?.value?.placement?.link ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Canonical appearance used only by the toolbar's miniature link previews. The
   * live facade is preferred; without it, the same theme palette and layer recipe
   * still paint a readable preview.
   */
  function resolvePenPreviewAppearance(style = {}) {
    const canonical = resolvePenAppearance(style);
    if (canonical?.material?.layers?.length) return canonical;
    const theme = penTheme();
    const palette = theme?.links?.colors ?? {};
    const primarySlot = style.color || "link1";
    const secondarySlot = style.secondaryColor || "link2";
    const primary = style.color ? palette[primarySlot] ?? theme?.materials?.threads?.dyes?.[0] ?? DEFAULT_NEW_LINK_COLOR : DEFAULT_NEW_LINK_COLOR;
    const secondary = palette[secondarySlot] ?? theme?.materials?.threads?.dyes?.[1] ?? "#c7a45e";
    const spec = threadLayerSpecs(style.material, style.thickness);
    return {
      materialId: style.material === "double"
        ? "journalinator:link-double" : "journalinator:link-linen",
      material: { base: spec.base, layers: spec.layers },
      thickness: spec.thickness,
      color: primary,
      secondaryColor: secondary,
      threadColor: resolveAuthorColor({
        creatorId: game.user?.id ?? "",
        colorFor: gameUserColor,
        muted: true
      }).color,
      pattern: style.pattern,
      ends: style.ends,
      hang: Number.isFinite(Number(style.slack)) ? Number(style.slack) : 0.09
    };
  }

  function resolveStampDefault() {
    const appearance = getAppearance();
    if (!appearance) return null;
    try {
      const resolved = appearance.resolve({ target: viewerTarget(game.user.id) });
      return resolved?.value?.placement?.stamp ?? null;
    } catch {
      return null;
    }
  }

  function noteTarget(noteId) {
    if (!noteId) return null;
    if (host._currentView() === "private") {
      const page = host._privateWorkspace().page;
      if (!page?.id) return null;
      return buildNoteTarget(noteId, { board: "private", workspaceId: page.id });
    }
    return buildNoteTarget(noteId, { board: "shared" });
  }

  function resolveNoteAppearance(noteId) {
    const appearance = getAppearance();
    const target = noteTarget(noteId);
    if (!appearance || !target) return null;
    try {
      const resolved = appearance.resolve({ target });
      const note = resolved?.value?.note ?? null;
      if (!note) return null;
      const requested = resolved.requestedIds ?? {};
      const requestedRenderer = requested["/note/rendererId"] ?? requested["/rendererId"] ?? null;
      const requestedMaterial = requested["/note/material/definitionId"]
        ?? requested["/material/definitionId"] ?? null;
      return themeNoteAppearance({
        ...note,
        ...(requestedRenderer ? { rendererId: requestedRenderer } : {}),
        ...(requestedMaterial
          ? { material: { ...note.material, definitionId: requestedMaterial } }
          : {}),
        key: resolved.key ?? null,
        requestedIds: requested,
        diagnostics: resolved.diagnostics ?? []
      }, host._noteRecord(noteId)?.system);
    } catch {
      return null;
    }
  }

  async function applyNoteCanonical(noteId, patch, {
    private: isPrivate = false, lease = null, workspaceRevision = null, historyGroup = null
  } = {}) {
    const appearance = getAppearance();
    const target = noteTarget(noteId);
    if (!appearance || !target) return false;
    const read = appearance.settings.read(target);
    const request = {
      target,
      expectedRevision: Number.isInteger(read?.revision) ? read.revision : 0,
      lease,
      // The note controls pass a category patch (`{note:{...}}`); the public
      // mutation boundary accepts only `{set,unset}`.
      patch: patch && (Object.hasOwn(patch, "set") || Object.hasOwn(patch, "unset"))
        ? patch : { set: patch ?? {}, unset: [] }
    };
    if (isPrivate) request.expectedWorkspaceRevision = workspaceRevision;
    // A note target is one page key, so the canonical envelope contract is written locally
    // under the short lease this caller already acquired. World background/interface, links,
    // pins and sub-boards use the appearance API adapters.
    if (!isPrivate && target.board === "shared") {
      if (!directModeWritable() || !notesStore.getSchemaStatus().current) return false;
      if ((read?.diagnostics ?? []).some(diagnostic => [
        "forbidden", "unavailable", "invalid-input", "incompatible", "unsupported-version"
      ].includes(diagnostic.code))) {
        return false;
      }
      // `getNote` enforces the per-page schema guard; the helper still rejects a trashed page.
      const page = notesStore.getNote(noteId);
      if (!page) return false;
      const result = await applyDirectNoteAppearance(page, {
        target,
        patch: request.patch,
        expectedRevision: request.expectedRevision,
        actorId: globalThis.game?.user?.id ?? null,
        historyGroup
      });
      if (result.ok === true) refreshInspectors();
      return result.ok === true;
    }
    try {
      const result = await applyWithHistory(appearance, request, historyGroup);
      return result?.ok === true;
    } catch {
      return false;
    }
  }

  async function updateNoteAppearance(ids, patch, context = {}) {
    const noteIds = Array.isArray(ids) ? ids : [];
    if (!noteIds.length) return false;
    context = { ...context, historyGroup: context.historyGroup ?? {} };
    let ok = true;
    for (const noteId of noteIds) {
      if (host._currentView() === "private") {
        ok = await host._privateWorkspace().applyNoteAppearance(noteId, patch, context) && ok;
      } else {
        const result = await withAppearanceLease(noteId, lease =>
          applyNoteCanonical(noteId, patch, { ...context, lease }));
        ok = (result === true) && ok;
      }
    }
    return ok;
  }

  function resolveStampAppearance(noteId) {
    const appearance = getAppearance();
    const target = noteTarget(noteId);
    if (!appearance || !target) return null;
    try {
      const read = appearance.settings.read(target);
      const resolved = appearance.resolve({ target });
      const stamp = resolved?.value?.stamp ?? null;
      const stored = read?.stored?.stamp ?? null;
      if (stamp) {
        // A saved-but-missing definition keeps its stored ID so the picker can
        // retain and diagnose it; the renderer will not paint a substitute.
        const requested = stored?.definitionId;
        return requested && requested !== stamp.definitionId
          ? { ...stamp, definitionId: requested, missing: true }
          : stamp;
      }
      if (stored?.enabled === true && stored.definitionId) {
        return {
          enabled: true,
          definitionId: stored.definitionId,
          ink: stored.ink ?? { type: "literal", value: "#b85347" },
          size: stored.size ?? 108,
          missing: true
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  async function applyStampCanonical(noteId, fields, {
    private: isPrivate = false, lease = null, workspaceRevision = null, historyGroup = null
  } = {}) {
    const appearance = getAppearance();
    const target = noteTarget(noteId);
    if (!appearance || !target) return false;
    // A stamp shares the note's single `system.appearance` envelope, so reuse the leased direct
    // note writer instead of the rejected generic appearance message.
    if (!isPrivate && target.board === "shared") {
      return (await applyNoteCanonical(noteId, { stamp: fields }, { lease, historyGroup })) === true;
    }
    const read = appearance.settings.read(target);
    const request = {
      target,
      expectedRevision: Number.isInteger(read?.revision) ? read.revision : 0,
      lease,
      patch: { set: { stamp: fields }, unset: [] }
    };
    if (isPrivate) request.expectedWorkspaceRevision = workspaceRevision;
    try {
      const result = await applyWithHistory(appearance, request, historyGroup);
      return result?.ok === true;
    } catch {
      return false;
    }
  }

  async function updateStampAppearance(noteId, fields, context = {}) {
    // Capture the board with the write: a view switch during the async apply must
    // not redirect legacy-label cleanup to another board.
    const isPrivate = host._currentView() === "private";
    const sharedGroup = isPrivate
      ? null : (context?.historyGroup ?? (context?.legacyLabelId ? {} : null));
    let result = false;
    if (isPrivate) {
      result = await host._privateWorkspace().applyStampAppearance(noteId, fields, context);
    } else {
      result = await withAppearanceLease(noteId, lease =>
        applyStampCanonical(noteId, fields, {
          lease, historyGroup: sharedGroup
        })) === true;
    }
    if (result && context?.legacyLabelId) {
      const labelId = context.legacyLabelId;
      if (isPrivate) await host._privateWorkspace().removeLabel(labelId);
      else {
        const groupId = historyGroupId(sharedGroup);
        const remove = () => requestWrite({ type: "removeLabel", labelId });
        await (groupId
          ? withCanvasHistoryGroupId(groupId, remove)
          : remove());
      }
    }
    return result;
  }

  function pinAppearanceTarget({ noteId = null, anchorId = null, pinId = null, attached = false } = {}) {
    if (attached ? !noteId : !pinId) return null;
    if (host._currentView() === "private") {
      const page = host._privateWorkspace().page;
      if (!page?.id) return null;
      return attached
        ? anchorPinTarget({ noteId, anchorId, board: "private", workspaceId: page.id })
        : boardPinTarget({ pinId, board: "private", workspaceId: page.id });
    }
    return attached
      ? anchorPinTarget({ noteId, anchorId, board: "shared" })
      : boardPinTarget({ pinId, board: "shared" });
  }

  function resolvePinAppearance(context = {}) {
    const appearance = getAppearance();
    const target = pinAppearanceTarget(context);
    if (!appearance || !target) return null;
    try {
      const stored = appearance.settings.read(target)?.stored?.pin ?? null;
      const resolved = appearance.resolve({ target });
      const value = resolved?.value ?? null;
      if (!value) return null;
      // A saved-but-missing definition keeps its stored ID for diagnostics and
      // subsequent complete writes; the renderer already falls back to enamel.
      const definitionId = stored?.definitionId ?? value.definitionId;
      // `playerId:null` means "follow creator". `color` is an explicit hex
      // (new pins); a legacy non-null `playerId` still resolves to that player's
      // live colour until the next authorised edit converts it.
      const playerId = Object.hasOwn(stored ?? {}, "playerId") ? stored.playerId : null;
      const color = Object.hasOwn(stored ?? {}, "color") ? stored.color : null;
      return { ...value, definitionId, playerId, color };
    } catch {
      return null;
    }
  }

  function resolvePinStored(context = {}) {
    const appearance = getAppearance();
    const target = pinAppearanceTarget(context);
    if (!appearance || !target) return null;
    try {
      const stored = appearance.settings.read(target)?.stored?.pin ?? null;
      return stored && typeof stored === "object" ? stored : null;
    } catch {
      return null;
    }
  }

  function resolvePinDefaultStored() {
    const appearance = getAppearance();
    if (!appearance) return null;
    try {
      const stored = appearance.settings.read(
        viewerTarget(game.user.id)
      )?.stored?.placement?.pin ?? null;
      return stored && typeof stored === "object" ? stored : null;
    } catch {
      return null;
    }
  }

  /**
   * Convert a legacy explicit-player colour into the hex it currently resolves to
   * when that pin is written through an authorised edit. Creator mode (an explicit
   * null player) and explicit colours pass through untouched. Reads never write.
   */
  function pinWriteFields(storedPin, fields) {
    const next = { ...(fields && typeof fields === "object" ? fields : {}) };
    const legacyId = typeof storedPin?.playerId === "string" && storedPin.playerId
      ? storedPin.playerId : null;
    const alreadyColour = Object.hasOwn(next, "color");
    const creator = Object.hasOwn(next, "playerId") && next.playerId === null;
    if (!legacyId || alreadyColour || creator) return next;
    const color = normalizeHex(globalThis.game?.users?.get?.(legacyId)?.color);
    if (!color) return next;
    next.color = color;
    next.playerId = null;
    return next;
  }

  /** Batch pin appearance: preflight every target, then apply with each expected revision. */
  async function updatePinAppearanceBatch(contexts = [], fields = {}) {
    const appearance = getAppearance();
    if (!appearance || !Array.isArray(contexts) || !contexts.length) return false;
    const blocked = new Set([
      "missing-target", "forbidden", "locked", "invalid-input", "no-active-gm",
      "incompatible", "unsupported-version", "leaseLost", "unavailable"
    ]);
    const writes = [];
    const seen = new Set();
    for (const context of contexts) {
      const target = pinAppearanceTarget(context);
      if (!target) return false;
      const key = JSON.stringify(target);
      if (seen.has(key)) continue;
      seen.add(key);
      const lockCanvas = target.board === "private"
        ? host._privateWorkspace().canvas : host._sharedCanvas();
      if (context?.noteId && lockCanvas?.isNoteLocked?.(context.noteId)) return false;
      const read = appearance.settings.read(target);
      if (!read || (read.diagnostics ?? []).some(entry => blocked.has(entry.code))) return false;
      const write = {
        target,
        expectedRevision: Number.isInteger(read.revision) ? read.revision : 0,
        patch: { set: { pin: pinWriteFields(read.stored?.pin, fields) }, unset: [] }
      };
      if (target.board === "private") {
        const page = host._privateWorkspace().page;
        const status = page && page.id === target.workspaceId
          ? privateStore.inspectWorkspace(page) : null;
        if (!status?.ok) return false;
        write.expectedWorkspaceRevision = status.rev;
      }
      writes.push(write);
    }
    if (!writes.length) return false;
    // One batch gesture is one Undo step for its shared targets. Private writes keep their
    // existing workspace-local path.
    const historyGroup = {};
    // The appearance API has no cross-page transaction for ordinary multi-target patches.
    // Preflight is all-or-nothing; storage is applied sequentially and the first rejected
    // write makes the whole command report failure. Private writes share one workspace
    // revision, so each application refreshes that revision against the same workspace.
    for (const write of writes) {
      if (write.target.board === "private") {
        const page = host._privateWorkspace().page;
        const status = page && page.id === write.target.workspaceId
          ? privateStore.inspectWorkspace(page) : null;
        if (!status?.ok) return false;
        write.expectedWorkspaceRevision = status.rev;
      }
      try {
        const result = write.target.board === "shared"
          ? await applyDirectGraphAppearance(write.target, write.patch, {
            revision: write.expectedRevision, diagnostics: []
          }, { historyGroup })
          : await appearance.settings.apply(write);
        if (result?.ok !== true) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  async function updatePinAppearance(context = {}, fields = {}) {
    const appearance = getAppearance();
    const target = pinAppearanceTarget(context);
    if (!appearance || !target) return false;
    const read = appearance.settings.read(target);
    const request = {
      target,
      expectedRevision: Number.isInteger(read?.revision) ? read.revision : 0,
      patch: { set: { pin: pinWriteFields(read?.stored?.pin, fields) }, unset: [] }
    };
    if (target.board === "shared") {
      const result = await applyDirectGraphAppearance(target, request.patch, read, {
        historyGroup: context?.historyGroup ?? null
      });
      return result?.ok === true;
    }
    if (target.board === "private") {
      const page = host._privateWorkspace().page;
      const status = page ? privateStore.inspectWorkspace(page) : null;
      if (!status?.ok) return false;
      request.expectedWorkspaceRevision = status.rev;
    }
    try {
      const result = await appearance.settings.apply(request);
      return result?.ok === true;
    } catch {
      return false;
    }
  }

  function resolvePinDefault() {
    const appearance = getAppearance();
    if (!appearance) return null;
    const target = viewerTarget(game.user.id);
    try {
      const stored = appearance.settings.read(target)?.stored?.placement?.pin ?? null;
      const resolved = appearance.resolve({ target });
      const value = resolved?.value?.placement?.pin ?? null;
      if (!value) return null;
      return {
        ...value,
        definitionId: stored?.definitionId ?? value.definitionId,
        playerId: Object.hasOwn(stored ?? {}, "playerId") ? stored.playerId : null,
        color: Object.hasOwn(stored ?? {}, "color") ? stored.color : null
      };
    } catch {
      return null;
    }
  }

  async function updatePinDefault(fields = {}) {
    const appearance = getAppearance();
    if (!appearance) return false;
    const target = viewerTarget(game.user.id);
    const read = appearance.settings.read(target);
    try {
      const result = await appearance.settings.apply({
        target,
        expectedRevision: Number.isInteger(read?.revision) ? read.revision : 0,
        patch: { set: { placement: { pin: fields } }, unset: [] }
      });
      return result?.ok === true;
    } catch {
      return false;
    }
  }

  async function updateLinkAppearance(context = {}, fields = {}) {
    const appearance = getAppearance();
    const target = linkAppearanceTarget(context);
    if (!appearance || !target) return { ok: false };
    const read = appearance.settings.read(target);
    const request = {
      target,
      expectedRevision: Number.isInteger(read?.revision) ? read.revision : 0,
      patch: { set: { link: fields }, unset: [] }
    };
    if (target.board === "shared") {
      const result = await applyDirectGraphAppearance(target, request.patch, read, {
        historyGroup: context?.historyGroup ?? null
      });
      if (result?.ok === true) {
        return { ok: true, changed: result.changed !== false, revision: result.revision };
      }
      return {
        ok: false,
        changed: false,
        error: {
          code: result?.reason ?? "storage-failed",
          message: result?.reason ?? "appearance write failed"
        }
      };
    }
    if (target.board === "private") {
      const page = host._privateWorkspace().page;
      const status = page ? privateStore.inspectWorkspace(page) : null;
      if (!status?.ok) return { ok: false };
      request.expectedWorkspaceRevision = status.rev;
    }
    try {
      return await applyWithHistory(appearance, request, context.historyGroup);
    } catch (error) {
      return { ok: false, error: { code: "storage-failed", message: error?.message ?? String(error) } };
    }
  }

  async function linkCreationAppearance() {
    const appearance = getAppearance();
    if (!appearance) return null;
    const theme = penTheme();
    await ensureLinkPenDefault(appearance, game.user.id, getLinkPen(),
      theme?.links?.colors, theme?.materials?.threads?.dyes);
    await waitForLinkPenDefault(game.user.id);
    return host._creation.appearance("link");
  }

  function appearanceSkinPatch(patch) {
    const clean = {};
    for (const key of ["paper", "font", "torn", "backgroundImage"]) {
      if (Object.hasOwn(patch ?? {}, key)) clean[key] = patch[key];
    }
    return clean;
  }

  /** Short-lease appearance/layout write; body text and revision are untouched. */
  async function applyAppearance(ids, patch = {}) {
    if (!Array.isArray(ids) || !ids.length) return false;
    if (!notesStore.getSchemaStatus().current) {
      host._warnIncompatible();
      return false;
    }
    if (host._sharedCanvas().readOnly) return false;
    if (ids.some(id => host._noteLocked(id))) {
      host._warnLocked();
      return false;
    }
    let applied = false;
    const groupId = canvasHistoryGroup({});
    for (const noteId of ids) {
      const note = host._noteFor(noteId);
      if (!note) continue;
      const layout = patch.layout === "profile" || patch.layout === "plain"
        ? patch.layout
        : (note.system.layout === "profile" ? "profile" : "plain");
      const skin = resolveSkin({ ...resolveSkin(note), ...appearanceSkinPatch(patch) });
      const reply = await host._withShortLease(noteId, lease =>
        withCanvasHistoryGroupId(groupId, () => requestEditReply({
          type: "saveNoteAppearance", noteId, lease, layout, skin
        })));
      if (reply?.type === "noteAppearanceAck") applied = true;
    }
    if (applied) {
      if (host._currentView() === "shared" && host._sharedCanvas().root.isConnected) {
        host._sharedCanvas().update(notesStore.getAllNotes(), notesStore.getLayout());
      }
    }
    return applied;
  }

  /**
   * The renderer a note currently shows. Explicit stored renderers are returned as stored
   * (an incomplete Profile or missing custom renderer keeps its selection and readable
   * fallback); Auto is evaluated through the canonical renderer, never inferred from a title.
   */
  function resolveEffectiveRendererId(noteId) {
    const resolved = resolveNoteAppearance(noteId);
    if (!resolved) return null;
    const requested = resolved.rendererId ?? "journalinator:auto";
    if (requested !== "journalinator:auto") return requested;
    const appearance = getAppearance();
    const render = appearance?.renderers?.renderNote;
    if (typeof render !== "function") return null;
    const note = host._noteRecord(noteId);
    const editor = host._currentView() === "private"
      ? host._privateWorkspace()?.editor?.editor : host._sharedEditor?.();
    const body = editor?.noteId === noteId && typeof editor.draftBody === "string"
      ? editor.draftBody : (typeof note?.system?.body === "string" ? note.system.body : "");
    const template = normalizeTemplateMeta(note?.system?.template);
    const document = (typeof getDocument === "function" ? getDocument() : null)
      ?? host._sharedCanvas()?.root?.ownerDocument ?? null;
    let rendered = null;
    try {
      rendered = render({
        appearance: resolved,
        body,
        noteId,
        readOnly: true,
        template,
        legacySelectedLayout: note?.system?.layout === "profile" ? "profile" : "plain",
        document
      });
      const effective = typeof rendered?.effectiveRendererId === "string"
        ? rendered.effectiveRendererId : null;
      if (!effective) return null;
      return effective;
    } catch {
      return null;
    } finally {
      try { rendered?.dispose?.(); } catch { /* dispose is best effort */ }
    }
  }

  /**
   * Per-note renderer batch for freezing Auto. Every target is preflighted for write
   * permission and readability before the first lease; a locked or unreadable note rejects
   * the whole batch without styling an unlocked subset.
   */
  async function setNoteRenderers(entries) {
    const list = (Array.isArray(entries) ? entries : [])
      .filter(entry => entry && typeof entry.noteId === "string" && typeof entry.rendererId === "string");
    if (!list.length) return false;
    const appearance = getAppearance();
    if (!appearance) return false;
    const canvas = host._currentView() === "private"
      ? host._privateWorkspace()?.canvas : host._sharedCanvas();
    if (!canvas || canvas.readOnly) return false;
    if (host._currentView() !== "private" && !host._sharedWritable()) return false;
    if (list.some(entry => host._selectionNoteLocked(entry.noteId))) {
      host._warnLocked();
      return false;
    }
    for (const entry of list) {
      const target = noteTarget(entry.noteId);
      const note = host._noteRecord(entry.noteId);
      if (!target || !note) return false;
      let read = null;
      try { read = appearance.settings.read(target); } catch { return false; }
      if (!read || (read.diagnostics ?? []).some(diagnostic => [
        "forbidden", "unavailable", "invalid-input", "incompatible", "unsupported-version"
      ].includes(diagnostic.code))) {
        return false;
      }
    }
    let ok = true;
    const historyGroup = {};
    for (const entry of list) {
      const patch = { note: { rendererId: entry.rendererId } };
      if (host._currentView() === "private") {
        ok = await host._privateWorkspace().applyNoteAppearance(entry.noteId, patch, { historyGroup }) && ok;
      } else {
        const result = await withAppearanceLease(entry.noteId, lease =>
          applyNoteCanonical(entry.noteId, patch, { lease, historyGroup }));
        ok = (result === true) && ok;
      }
      if (!ok) break;
    }
    return ok;
  }

  /** True only when the canonical note target has a stored note appearance to copy. */
  function hasStoredNoteAppearance(noteId) {
    const appearance = getAppearance();
    const target = noteTarget(noteId);
    if (!appearance || !target) return false;
    try {
      const stored = appearance.settings.read(target)?.stored?.note;
      return stored !== null && stored !== undefined && typeof stored === "object";
    } catch {
      return false;
    }
  }

  /**
   * Persist the selected note's STORED appearance as a personal preset. Resolved fallback
   * colours, geometry and content are deliberately never copied. The note stays selected.
   */
  async function saveNotePreset(ids, label, includeContent = false) {
    const noteId = Array.isArray(ids) ? ids[0] : null;
    if (!noteId || ids.length !== 1) return { ok: false };
    const appearance = getAppearance();
    const target = noteTarget(noteId);
    const note = host._noteRecord(noteId);
    if (!appearance || !target || !note) return { ok: false };
    const user = game.user;
    if (!user?.id) return { ok: false };
    // A new preset may only name a creation type that currently resolves. An older saved
    // preset with a vanished provider stays readable, but saving a new one must not create
    // another dangling association.
    const creationTypeId = creationTypeForNote(note);
    if (!creationRegistry().has(creationTypeId)) return { ok: false, reason: "unregistered-creation-type" };
    return persistNoteAppearancePreset({
      appearance, target, note, label, userId: user.id, includeContent
    });
  }

  return {
    resolveLinkAppearance,
    resolvePenAppearance,
    resolvePenPreviewAppearance,
    resolveStampDefault,
    resolveNoteAppearance,
    applyNoteCanonical,
    updateNoteAppearance,
    resolveStampAppearance,
    applyStampCanonical,
    updateStampAppearance,
    resolvePinAppearance,
    resolvePinStored,
    resolvePinDefaultStored,
    updatePinAppearanceBatch,
    updatePinAppearance,
    resolvePinDefault,
    updatePinDefault,
    updateLinkAppearance,
    linkCreationAppearance,
    appearanceSkinPatch,
    applyAppearance,
    resolveEffectiveRendererId,
    setNoteRenderers,
    hasStoredNoteAppearance,
    saveNotePreset
  };
}
