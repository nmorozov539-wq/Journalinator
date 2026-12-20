import { themeNoteAppearance } from "../visual-style.mjs";
/**
 * Journal app appearance bridge.
 *
 * Owns every canonical appearance target/resolve/apply path used by the app chrome: note,
 * stamp, pin and link appearance, canonical note renderers, stored-appearance checks, personal
 * note presets, the pinned link-pen default, board background refresh and the appearance
 * dropdown/panel lifecycle. The controller works through the host's documented internal seams
 * (`_currentView`, `_sharedCanvas`, `_privateWorkspace`, `_noteFor`, `_noteRecord`,
 * `_noteLocked`, `_selectionNoteLocked`, `_sharedWritable`, `_warnIncompatible`, `_warnLocked`,
 * `_withShortLease`, `_refreshBoard`, `_creation`) and never touches another module's private
 * class fields.
 */
import { canvasHistoryGroup, registerCanvasHistoryRequest } from "../../canvas-history.mjs";
import { t } from "../../i18n.mjs";
import { requestEditReply, requestWrite } from "../../socket.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { privateStore } from "../../store/private-store.mjs";
import { getContainerIds } from "../../store/containers.mjs";
import { resolveLayoutPage } from "../../store/desk-binding.mjs";
import { isSafeObjectKey, own } from "../../board/keys.mjs";
import { readLinks } from "../../board/link-store.mjs";
import { planPatchLink } from "../../board/link-write.mjs";
import { readBoardPin } from "../../board/pin-merge.mjs";
import { getTheme } from "../../styles/themes.mjs";
import { resolveSkin } from "../../skins/registry.mjs";
import { threadLayerSpecs } from "../../link-thread.mjs";
import { DEFAULT_NEW_LINK_COLOR } from "../../link-colors.mjs";
import { pickImagePath } from "../../image-picker.mjs";
import { cloneJson, normalizeHex } from "../../appearance/schema.mjs";
import {
  nextEnvelopeFromPlan, planAppearancePatch
} from "../../appearance/storage.mjs";
import { personalPresetId } from "../../appearance/presets.mjs";
import { normalizeTemplateMeta } from "../../templates.mjs";
import { creationTypeForNote } from "../creation-registry.mjs";
import { AppearancePanel } from "../appearance-panel.mjs";
import { bindAppearanceRoot } from "../appearance-roots.mjs";
import {
  ensureLinkPenDefault, persistLinkPenDefault, waitForLinkPenDefault
} from "../../appearance/link-creation.mjs";
import { getLinkPen, onLinkPenChange } from "../../pen-store.mjs";
import { promptImageSource } from "../image-dialog.mjs";
import { creationRegistry } from "./creation.mjs";
import { appearanceFacade } from "./access.mjs";
import { directModeWritable } from "../../store/direct-permissions.mjs";
import { isDirectWriteMode } from "../../store/write-mode.mjs";

export {
  applyDirectSharedBackground, planDirectSharedBackground
} from "../../appearance/direct-background.mjs";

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

/** Current scene label for the scene-palette status line. */
function appearanceSceneName() {
  return globalThis.canvas?.scene?.name ?? game.scenes?.active?.name ?? "";
}

/** Foundry FilePicker bridge for Canvas texture/picture/frame and quick note-image assets. */
export function pickAppearanceImage() {
  return pickImagePath();
}

/**
 * Debounces `journalinatorThemeChanged`. The id catches ordinary theme switches; the object
 * reference catches a regenerated scene palette that keeps the synthetic "scene" id. Repeated
 * renders return the same cached scene theme object, so they stay silent.
 */
export function themeApplicationChanged(previous, next) {
  if (!next) return false;
  return !previous || previous.id !== next.id || previous.theme !== next;
}

/** Random id for one narrow appearance write (Foundry when available, Web Crypto otherwise). */
function appearanceRequestId() {
  return globalThis.foundry?.utils?.randomID?.() ?? globalThis.crypto.randomUUID();
}

/** Stored appearance envelope revision, or 0 for an absent/unreadable envelope. */
function storedAppearanceRevision(rawEnvelope) {
  return Number.isInteger(rawEnvelope?.revision) ? rawEnvelope.revision : 0;
}

/**
 * Plan one direct-mode note appearance write.
 *
 * Direct mode has no GM relay, but a note's canonical appearance lives under a single page key
 * (`system.appearance`). This helper validates the same target/patch/revision contract as the
 * relay handler and returns the exact next envelope without touching storage. It deliberately
 * accepts only a shared `note` target: world background/interface publication, links, pins and
 * sub-boards still require the GM path.
 */
export function planDirectNoteAppearance({
  page, target, patch, expectedRevision = 0, actorId = null, requestId = "plan"
} = {}) {
  if (!page || page.type !== "fvtt-journalinator.note"
      || target?.kind !== "note" || target?.board !== "shared"
      || target.noteId !== page.id) {
    return { ok: false, changed: false, reason: "invalid" };
  }
  if (page.system?.deleted != null) return { ok: false, changed: false, reason: "missing" };
  const plan = planAppearancePatch({
    target,
    rawEnvelope: page.system?.appearance ?? null,
    patch,
    expectedRevision: Number.isInteger(expectedRevision) ? expectedRevision : 0,
    leasePresent: true,
    actorId,
    aggregateKey: "note"
  });
  if (!plan.ok) {
    const code = plan.error?.code;
    return {
      ok: false,
      changed: false,
      reason: code === "staleRevision" ? "staleRevision"
        : code === "unsupported-version" ? "unsupported-version"
          : code === "forbidden" ? "forbidden"
            : code === "missing-target" ? "missing" : "invalid"
    };
  }
  if (!plan.changed) {
    return { ok: true, changed: false, revision: plan.revision, envelope: null };
  }
  return {
    ok: true,
    changed: true,
    revision: plan.revision + 1,
    envelope: nextEnvelopeFromPlan(plan, { requestId, actorId })
  };
}

function directAppearanceFailure(error) {
  const message = String(error?.message ?? error ?? "").toLowerCase();
  return /not authorized|permission|forbidden|access denied|lacks permission/.test(message)
    ? "forbidden" : "storage-failed";
}

/**
 * Apply one narrow direct-mode note appearance write and verify the stored envelope.
 *
 * Only `system.appearance` and `system.updatedAt` are written, on the single note page. A
 * successful `Document.update` that is immediately replaced by another writer is reported as
 * uncertain rather than as success. A stale local revision is retried once against the current
 * envelope so two quick controls on one client do not produce a false failure. Nothing is ever
 * rolled back to a snapshot, and no unrelated document is touched.
 */
export async function applyDirectNoteAppearance(page, {
  target, patch, expectedRevision = 0, actorId = null,
  requestId = appearanceRequestId(), retryStale = true
} = {}) {
  const planFor = revision => planDirectNoteAppearance({
    page, target, patch, expectedRevision: revision, actorId, requestId
  });
  let plan = planFor(expectedRevision);
  if (!plan.ok && plan.reason === "staleRevision" && retryStale) {
    plan = planFor(storedAppearanceRevision(page.system?.appearance));
  }
  if (!plan.ok || !plan.changed) return plan;
  const envelope = plan.envelope;
  const updatedAt = Date.now();
  try {
    await page.update({
      "system.appearance": envelope,
      "system.updatedAt": updatedAt
    });
  } catch (error) {
    console.error("Journalinator: direct note appearance write failed", error);
    return { ok: false, changed: false, reason: directAppearanceFailure(error) };
  }
  // A resolved update is not proof: confirm this request's envelope is what the page now holds.
  const stored = page.system?.appearance;
  if (!stored || stored.revision !== envelope.revision
      || stored.lastWrite?.requestId !== requestId) {
    return {
      ok: false,
      changed: false,
      revision: storedAppearanceRevision(stored),
      reason: "uncertain"
    };
  }
  return { ok: true, changed: true, revision: envelope.revision, updatedAt };
}

/** Target kinds whose shared appearance lives on one keyed note/layout path. */
const DIRECT_SHARED_APPEARANCE_KINDS = Object.freeze([
  "note-link", "pin-link", "anchor-pin", "board-pin"
]);

function directAppearancePlanReason(error) {
  const code = error?.code;
  return code === "staleRevision" ? "staleRevision"
    : code === "unsupported-version" ? "unsupported-version"
      : code === "forbidden" ? "forbidden"
        : code === "missing-target" ? "missing" : "invalid";
}

/** Link-store rejection mapped onto the planner's small reason vocabulary. */
function directLinkWriteReason(reason) {
  if (reason === "missing-link" || reason === "tombstoned") return "missing";
  if (reason === "unsupported-version" || reason === "unsupported-graph-version") {
    return "unsupported-version";
  }
  return "invalid";
}

/**
 * Validate one direct pin-link target against the live shared graph. Both endpoint references
 * must resolve to a live note anchor (with its main pin enabled when applicable) or a live board
 * pin; a deleted/trashed note, removed pin/anchor or removed pin-link is missing. The endpoint
 * note ids are returned so callers can refuse locked notes before writing.
 */
function directPinLinkSource(page, target) {
  if (!isSafeObjectKey(target.linkId)) return { ok: false, reason: "invalid" };
  const link = own(page.system?.pinLinks, target.linkId);
  if (!link || typeof link !== "object") return { ok: false, reason: "missing" };
  if (typeof link.source !== "string" || typeof link.target !== "string"
      || link.source === link.target) {
    return { ok: false, reason: "missing" };
  }
  // Resolve only the referenced endpoint notes on demand instead of scanning every note
  // for each pin-link control tick.
  const liveCache = new Map();
  const loadLive = noteId => {
    if (typeof noteId !== "string" || !noteId) return null;
    if (liveCache.has(noteId)) return liveCache.get(noteId);
    let note = null;
    try {
      const page = notesStore.getNote(noteId);
      note = page && page.system?.deleted == null ? page : null;
    } catch {
      note = null;
    }
    liveCache.set(noteId, note);
    return note;
  };
  const live = {
    has: noteId => Boolean(loadLive(noteId)),
    get: noteId => loadLive(noteId) ?? undefined
  };
  const layout = {
    pins: page.system?.pins && typeof page.system.pins === "object" ? page.system.pins : {},
    cards: page.system?.cards && typeof page.system.cards === "object" ? page.system.cards : {}
  };
  const source = readBoardPin(link.source, layout, live);
  const targetPin = readBoardPin(link.target, layout, live);
  if (!source || !targetPin) return { ok: false, reason: "missing" };
  return {
    ok: true,
    raw: link.appearance ?? null,
    link,
    noteIds: [...new Set([source.noteId, targetPin.noteId].filter(Boolean))]
  };
}

/**
 * Locate the stored appearance envelope for one direct shared graph target.
 *
 * Links are read through `readLinks`, so a legacy page and a keyed page resolve the same link
 * and its appearance. Pin links have their own explicit layout branch and never fall through to
 * board pins. Anchors and board pins are owned by the shared layout card/pin maps.
 * A mismatch between the target and the supplied page is an invalid target, never a write
 * against another page or object.
 */
function directSharedTargetSource(page, target) {
  if (!page || target?.board !== "shared") return { ok: false, reason: "invalid" };
  if (target.kind === "note-link") {
    if (page.type !== "fvtt-journalinator.note" || target.noteId !== page.id) {
      return { ok: false, reason: "invalid" };
    }
    if (!isSafeObjectKey(target.linkId)) return { ok: false, reason: "invalid" };
    if (page.system?.deleted != null) return { ok: false, reason: "missing" };
    const link = readLinks(page).find(entry => entry?.id === target.linkId) ?? null;
    if (!link || typeof link !== "object") return { ok: false, reason: "missing" };
    const noteIds = [
      target.noteId,
      link.targetId,
      ...(Array.isArray(link.routeAnchors)
        ? link.routeAnchors.map(anchor => anchor?.noteId) : [])
    ].filter(noteId => typeof noteId === "string" && noteId);
    return { ok: true, raw: link.appearance ?? null, link, noteIds: [...new Set(noteIds)] };
  }
  if (target.kind === "pin-link") {
    if (page.type !== "fvtt-journalinator.layout") return { ok: false, reason: "invalid" };
    return directPinLinkSource(page, target);
  }
  if (page.type !== "fvtt-journalinator.layout") return { ok: false, reason: "invalid" };
  if (target.kind === "anchor-pin") {
    if (!isSafeObjectKey(target.noteId) || !isSafeObjectKey(target.anchorId)) {
      return { ok: false, reason: "invalid" };
    }
    const anchor = own(own(page.system?.cards, target.noteId)?.anchors, target.anchorId);
    if (!anchor || typeof anchor !== "object") return { ok: false, reason: "missing" };
    return { ok: true, raw: anchor.appearance ?? null, anchor, noteIds: [target.noteId] };
  }
  if (target.kind === "board-pin") {
    if (!isSafeObjectKey(target.pinId)) return { ok: false, reason: "invalid" };
    const pin = own(page.system?.pins, target.pinId);
    if (!pin || typeof pin !== "object") return { ok: false, reason: "missing" };
    return {
      ok: true,
      raw: pin.appearance ?? null,
      pin,
      noteIds: typeof pin.noteId === "string" && pin.noteId ? [pin.noteId] : []
    };
  }
  return { ok: false, reason: "invalid" };
}

/**
 * Plan one direct-mode shared link/anchor/pin appearance write.
 *
 * The envelope contract is the relay's: `planAppearancePatch` validates the target, patch and
 * revision, and `nextEnvelopeFromPlan` produces the exact stored envelope. Storage is always a
 * single keyed path:
 *
 * - note-link: migration-aware `planPatchLink` changes, i.e. `system.linkMap.<linkId>.appearance`.
 *   A legacy page migrates in the same update; the legacy `system.links` array is never written.
 * - pin-link: `system.pinLinks.<linkId>.appearance`.
 * - anchor-pin: `system.cards.<noteId>.anchors.<anchorId>.appearance`.
 * - board-pin: `system.pins.<pinId>.appearance`.
 *
 * No whole `links`, `linkMap`, `cards`, `pins` or `pinLinks` map is ever assigned.
 */
export function planDirectSharedAppearance({
  page, target, patch, expectedRevision = 0, actorId = null, requestId = "plan",
  at = Date.now()
} = {}) {
  if (!DIRECT_SHARED_APPEARANCE_KINDS.includes(target?.kind)) {
    return { ok: false, changed: false, reason: "invalid" };
  }
  const source = directSharedTargetSource(page, target);
  if (!source.ok) return { ok: false, changed: false, reason: source.reason };
  const plan = planAppearancePatch({
    target,
    rawEnvelope: source.raw,
    patch,
    expectedRevision: Number.isInteger(expectedRevision) ? expectedRevision : 0,
    leasePresent: true,
    actorId,
    aggregateKey: target.kind
  });
  if (!plan.ok) {
    return { ok: false, changed: false, reason: directAppearancePlanReason(plan.error) };
  }
  if (!plan.changed) {
    return { ok: true, changed: false, revision: plan.revision, envelope: null, changes: {} };
  }
  const envelope = nextEnvelopeFromPlan(plan, { requestId, actorId });
  if (target.kind === "note-link") {
    const linkPlan = planPatchLink(
      page,
      target.linkId,
      { appearance: envelope },
      { at, by: actorId ?? "" }
    );
    if (!linkPlan.ok) {
      return { ok: false, changed: false, reason: directLinkWriteReason(linkPlan.reason) };
    }
    return {
      ok: true, changed: true, revision: envelope.revision, envelope, changes: linkPlan.changes
    };
  }
  const path = target.kind === "pin-link"
    ? `system.pinLinks.${target.linkId}.appearance`
    : target.kind === "anchor-pin"
      ? `system.cards.${target.noteId}.anchors.${target.anchorId}.appearance`
      : target.kind === "board-pin" ? `system.pins.${target.pinId}.appearance` : null;
  if (!path) return { ok: false, changed: false, reason: "invalid" };
  return {
    ok: true, changed: true, revision: envelope.revision, envelope, changes: { [path]: envelope }
  };
}

/**
 * Apply one direct-mode shared link/anchor/pin appearance write and verify the stored envelope.
 *
 * A stale local revision is retried exactly once against the current envelope so two quick
 * controls on one client merge instead of failing. A write that resolves but is replaced before
 * verification is `uncertain`, never success. Nothing is rolled back and no other key is written.
 */
export async function applyDirectSharedAppearance(page, {
  target, patch, expectedRevision = 0, actorId = null,
  requestId = appearanceRequestId(), retryStale = true, at = Date.now(),
  isNoteLocked = null
} = {}) {
  const initialSource = directSharedTargetSource(page, target);
  if (!initialSource.ok) {
    return { ok: false, changed: false, reason: initialSource.reason };
  }
  if (typeof isNoteLocked === "function"
      && (initialSource.noteIds ?? []).some(noteId => isNoteLocked(noteId) === true)) {
    return { ok: false, changed: false, reason: "locked" };
  }
  const planFor = revision => planDirectSharedAppearance({
    page, target, patch, expectedRevision: revision, actorId, requestId, at
  });
  let plan = planFor(expectedRevision);
  if (!plan.ok && plan.reason === "staleRevision" && retryStale) {
    const current = directSharedTargetSource(page, target);
    if (current.ok) plan = planFor(storedAppearanceRevision(current.raw));
  }
  if (!plan.ok || !plan.changed) return plan;
  const updatedAt = Date.now();
  const changes = { ...plan.changes };
  if (target.kind === "note-link") changes["system.updatedAt"] = updatedAt;
  try {
    await page.update(changes);
  } catch (error) {
    console.error("Journalinator: direct shared appearance write failed", error);
    return { ok: false, changed: false, reason: directAppearanceFailure(error) };
  }
  // Confirm this request's envelope survived; a resolved update alone is not proof.
  const stored = directSharedTargetSource(page, target);
  const envelope = stored.ok ? stored.raw : null;
  if (!stored.ok || !envelope || envelope.revision !== plan.revision
      || envelope.lastWrite?.requestId !== requestId) {
    return {
      ok: false,
      changed: false,
      revision: storedAppearanceRevision(envelope),
      reason: "uncertain"
    };
  }
  return { ok: true, changed: true, revision: envelope.revision, updatedAt };
}

export function createAppearanceBridge(host) {
  function withAppearanceLease(noteId, action) {
    const editor = host._sharedEditor?.();
    if (editor?.noteId === noteId && editor.appearanceLease) return action(editor.appearanceLease);
    return host._withShortLease(noteId, action);
  }
  async function applyWithHistory(appearance, request, group = null) {
    const requestId = globalThis.foundry?.utils?.randomID?.() ?? globalThis.crypto.randomUUID();
    const groupId = canvasHistoryGroup(group);
    registerCanvasHistoryRequest(requestId, groupId);
    const result = await appearance.settings.apply({ ...request, requestId, canvasHistoryGroup: groupId });
    for (const canvas of [host._sharedCanvas(), host._privateWorkspace()?.canvas]) {
      canvas?.rightInspector?.update();
      canvas?.rightInspector?.ensureVisible();
    }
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
  async function applyDirectGraphAppearance(target, patch, read) {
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
        || host._noteLocked?.(noteId) === true
    });
    if (result.ok === true) {
      for (const canvas of [host._sharedCanvas(), host._privateWorkspace()?.canvas]) {
        canvas?.rightInspector?.update();
        canvas?.rightInspector?.ensureVisible();
      }
    }
    return result;
  }

  let appearancePanel = null;
  let appearanceBinding = null;
  let appearanceOpen = false;
  let appearanceContext = null;
  let appearanceChangeUnsubscribe = null;
  let linkPenDefaultUnsubscribe = null;
  let lastAppliedTheme = null;
  let onToolbarPointerDown = null;
  let toolbarPointerTarget = null;

  function penTheme() {
    return getTheme(game.settings.get("fvtt-journalinator", "boardTheme") ?? "stylized");
  }

  function linkAppearanceTarget({ noteId = null, linkId = null, boardPin = false } = {}) {
    if (!linkId) return null;
    if (host._currentView() === "private") {
      const page = host._privateWorkspace().page;
      if (!page?.id) return null;
      return {
        kind: boardPin ? "pin-link" : "note-link",
        board: "private",
        workspaceId: page.id,
        ...(boardPin ? {} : { noteId }),
        linkId
      };
    }
    return {
      kind: boardPin ? "pin-link" : "note-link",
      board: "shared",
      ...(boardPin ? {} : { noteId }),
      linkId
    };
  }

  function resolveLinkAppearance(context = {}) {
    const appearance = appearanceFacade();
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
    const appearance = appearanceFacade();
    if (!appearance || !style) return null;
    const theme = getTheme(game.settings.get("fvtt-journalinator", "boardTheme") ?? "stylized");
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
        target: { kind: "viewer", userId: game.user.id },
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
      pattern: style.pattern,
      ends: style.ends,
      hang: Number.isFinite(Number(style.slack)) ? Number(style.slack) : 0.09
    };
  }

  function resolveStampDefault() {
    const appearance = appearanceFacade();
    if (!appearance) return null;
    try {
      const resolved = appearance.resolve({ target: { kind: "viewer", userId: game.user.id } });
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
      return { kind: "note", board: "private", workspaceId: page.id, noteId };
    }
    return { kind: "note", board: "shared", noteId };
  }

  function resolveNoteAppearance(noteId) {
    const appearance = appearanceFacade();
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
    const appearance = appearanceFacade();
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
    // Direct mode has no GM-side applyAppearance handler. A note target is one page key, so the
    // same canonical envelope contract is written locally under the short lease this caller
    // already acquired. World background/interface, links, pins and sub-boards never take this
    // branch; they stay on the GM-only path.
    if (!isPrivate && isDirectWriteMode() && target.board === "shared") {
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
        actorId: globalThis.game?.user?.id ?? null
      });
      if (result.ok === true) {
        for (const canvas of [host._sharedCanvas(), host._privateWorkspace()?.canvas]) {
          canvas?.rightInspector?.update();
          canvas?.rightInspector?.ensureVisible();
        }
      }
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

  function stampTarget(noteId) {
    if (!noteId) return null;
    if (host._currentView() === "private") {
      const page = host._privateWorkspace().page;
      if (!page?.id) return null;
      return { kind: "note", board: "private", workspaceId: page.id, noteId };
    }
    return { kind: "note", board: "shared", noteId };
  }

  function resolveStampAppearance(noteId) {
    const appearance = appearanceFacade();
    const target = stampTarget(noteId);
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
    const appearance = appearanceFacade();
    const target = stampTarget(noteId);
    if (!appearance || !target) return false;
    // Shared direct mode has no GM-side applyAppearance handler. A stamp shares the note's
    // single `system.appearance` envelope, so reuse the leased direct note writer instead of
    // routing through the rejected generic relay message. Private and relay paths stay intact.
    if (!isPrivate && isDirectWriteMode() && target.board === "shared") {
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
    let result = false;
    if (isPrivate) {
      result = await host._privateWorkspace().applyStampAppearance(noteId, fields, context);
    } else {
      result = await withAppearanceLease(noteId, lease =>
        applyStampCanonical(noteId, fields, {
          lease, historyGroup: context?.historyGroup ?? null
        })) === true;
    }
    if (result && context?.legacyLabelId) {
      const labelId = context.legacyLabelId;
      if (isPrivate) await host._privateWorkspace().removeLabel(labelId);
      else await requestWrite({ type: "removeLabel", labelId });
    }
    return result;
  }

  function pinAppearanceTarget({ noteId = null, anchorId = null, pinId = null, attached = false } = {}) {
    const target = attached
      ? { kind: "anchor-pin", noteId, anchorId }
      : { kind: "board-pin", pinId };
    if (!target.noteId && !target.pinId) return null;
    if (host._currentView() === "private") {
      const page = host._privateWorkspace().page;
      if (!page?.id) return null;
      return { ...target, board: "private", workspaceId: page.id };
    }
    return { ...target, board: "shared" };
  }

  function resolvePinAppearance(context = {}) {
    const appearance = appearanceFacade();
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
    const appearance = appearanceFacade();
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
    const appearance = appearanceFacade();
    if (!appearance) return null;
    try {
      const stored = appearance.settings.read({
        kind: "viewer", userId: game.user.id
      })?.stored?.placement?.pin ?? null;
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
    const appearance = appearanceFacade();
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
        const result = write.target.board === "shared" && isDirectWriteMode()
          ? await applyDirectGraphAppearance(write.target, write.patch, {
            revision: write.expectedRevision, diagnostics: []
          })
          : await appearance.settings.apply(write);
        if (result?.ok !== true) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  async function updatePinAppearance(context = {}, fields = {}) {
    const appearance = appearanceFacade();
    const target = pinAppearanceTarget(context);
    if (!appearance || !target) return false;
    const read = appearance.settings.read(target);
    const request = {
      target,
      expectedRevision: Number.isInteger(read?.revision) ? read.revision : 0,
      patch: { set: { pin: pinWriteFields(read?.stored?.pin, fields) }, unset: [] }
    };
    if (target.board === "shared" && isDirectWriteMode()) {
      const result = await applyDirectGraphAppearance(target, request.patch, read);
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
    const appearance = appearanceFacade();
    if (!appearance) return null;
    const target = { kind: "viewer", userId: game.user.id };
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
    const appearance = appearanceFacade();
    if (!appearance) return false;
    const target = { kind: "viewer", userId: game.user.id };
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
    const appearance = appearanceFacade();
    const target = linkAppearanceTarget(context);
    if (!appearance || !target) return { ok: false };
    const read = appearance.settings.read(target);
    const request = {
      target,
      expectedRevision: Number.isInteger(read?.revision) ? read.revision : 0,
      patch: { set: { link: fields }, unset: [] }
    };
    if (target.board === "shared" && isDirectWriteMode()) {
      const result = await applyDirectGraphAppearance(target, request.patch, read);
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
    const appearance = appearanceFacade();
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
    for (const noteId of ids) {
      const note = host._noteFor(noteId);
      if (!note) continue;
      const layout = patch.layout === "profile" || patch.layout === "plain"
        ? patch.layout
        : (note.system.layout === "profile" ? "profile" : "plain");
      const skin = resolveSkin({ ...resolveSkin(note), ...appearanceSkinPatch(patch) });
      const reply = await host._withShortLease(noteId, lease => requestEditReply({
        type: "saveNoteAppearance", noteId, lease, layout, skin
      }));
      if (reply?.type === "noteAppearanceAck") applied = true;
    }
    if (applied) {
      if (host._currentView() === "shared" && host._sharedCanvas().root.isConnected) {
        host._sharedCanvas().update(notesStore.getAllNotes(), notesStore.getLayout());
      }
    }
    return applied;
  }

  async function chooseBackground(ids) {
    if (!Array.isArray(ids) || !ids.length) return false;
    const note = host._noteFor(ids[0]);
    const current = resolveSkin(note).backgroundImage ?? "";
    const src = await promptImageSource(
      t("JN.Skin.BackgroundImage"),
      current,
      t("JN.Skin.BackgroundHint")
    );
    if (src === null || src === undefined) return false;
    return applyAppearance(ids, { backgroundImage: src.trim() || null });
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
    const appearance = appearanceFacade();
    const render = appearance?.renderers?.renderNote;
    if (typeof render !== "function") return null;
    const note = host._noteRecord(noteId);
    const editor = host._currentView() === "private"
      ? host._privateWorkspace()?.editor?.editor : host._sharedEditor?.();
    const body = editor?.noteId === noteId && typeof editor.draftBody === "string"
      ? editor.draftBody : (typeof note?.system?.body === "string" ? note.system.body : "");
    const template = normalizeTemplateMeta(note?.system?.template);
    const document = host._sharedCanvas()?.root?.ownerDocument ?? globalThis.document;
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
    const appearance = appearanceFacade();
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
    const appearance = appearanceFacade();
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
    const appearance = appearanceFacade();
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

  function wireNoteControls() {
    const callbacks = {
      resolveEffectiveRendererId: noteId => resolveEffectiveRendererId(noteId),
      onSetNoteRenderers: entries => setNoteRenderers(entries),
      onSaveNotePreset: (ids, label, includeContent) => saveNotePreset(ids, label, includeContent),
      hasStoredNoteAppearance: noteId => hasStoredNoteAppearance(noteId)
    };
    for (const canvas of [host._sharedCanvas(), host._privateWorkspace()?.canvas]) {
      canvas?.selectionBar?.configure?.(callbacks);
    }
    return true;
  }

  /** Repaint the live board when an appearance change arrives during in-place editing. */
  function refreshBackground() {
    const appearance = appearanceFacade();
    const target = appearanceContext?.backgroundTarget;
    if (!appearance || !target) return;
    try {
      const resolved = appearance.resolve({ target });
      const value = resolved?.value ?? null;
      const background = value?.background ?? value ?? null;
      const canvas = host._currentView() === "private"
        ? host._privateWorkspace().canvas : host._sharedCanvas();
      canvas?.setAppearance?.(appearance, background);
    } catch {
      // A transiently unavailable background keeps the previous paint.
    }
  }

  /** Bind the live appearance root and record the render's appearance context. */
  function bindRoot(root, context) {
    const appearanceAvailable = Boolean(context.appearanceAvailable);
    appearanceBinding?.dispose();
    appearanceBinding = appearanceAvailable
      ? bindAppearanceRoot(appearanceFacade(), root, context.appearanceInterface)
      : null;
    appearanceContext = {
      boardOptions: context.themeList,
      selectedBoard: context.themeChoice,
      backgroundTarget: context.appearanceBackgroundTarget,
      backgroundRoot: context.appearanceBackgroundRoot,
      backgroundModePersonal: context.appearanceModePersonal
    };
    // Announce only real changes: a re-render of the same theme (including the cached scene
    // theme) must not spam the hook, but a scene palette regeneration must.
    if (themeApplicationChanged(lastAppliedTheme, context.themeObj)) {
      lastAppliedTheme = { id: context.themeObj.id, theme: context.themeObj };
      Hooks.callAll("journalinatorThemeChanged", context.themeObj.id, context.themeObj);
    }
  }

  function disposeLinkPenDefault() {
    linkPenDefaultUnsubscribe?.();
    linkPenDefaultUnsubscribe = null;
  }

  /** Persist the viewer's chosen pen style as the appearance default. */
  function bindLinkPenDefault() {
    disposeLinkPenDefault();
    linkPenDefaultUnsubscribe = onLinkPenChange(pen => {
      const appearance = appearanceFacade();
      if (!appearance) return;
      const theme = penTheme();
      persistLinkPenDefault(appearance, game.user.id, pen,
        theme?.links?.colors, theme?.materials?.threads?.dyes).catch(() => {
          ui.notifications?.warn(t("JN.Appearance.SaveFailed"));
        });
    });
  }

  /** Subscribe to canonical appearance invalidation for in-place board refreshes. */
  function subscribeChanges() {
    const appearance = appearanceFacade();
    if (typeof appearance?.subscribe === "function") {
      appearanceChangeUnsubscribe = appearance.subscribe({}, event => {
        const types = Array.isArray(event?.types) ? event.types : [];
        const targets = Array.isArray(event?.targets) ? event.targets : [];
        const global = !targets.length || types.some(type =>
          type === "definition" || type === "palette" || type === "settings" || type === "asset");
        if (global) {
          host._refreshBoard();
          return;
        }
        const view = host._currentView();
        const canvas = view === "private" ? host._privateWorkspace()?.canvas : host._sharedCanvas();
        const notes = new Set();
        let needsBoard = false;
        for (const target of targets) {
          const board = target?.board === "private" ? "private" : "shared";
          if (target?.kind === "note" && typeof target.noteId === "string" && board === view) {
            notes.add(target.noteId);
          } else {
            needsBoard = true;
          }
        }
        if (needsBoard || !canvas) {
          host._refreshBoard();
          return;
        }
        for (const noteId of notes) canvas.refreshNote?.(noteId);
        host._syncSelectionControls();
      });
    }
  }

  /** Forward every shared/private canvas appearance callback to this bridge. */
  function applyCanvasCallbacks() {
    const linkAppearanceCallbacks = {
      resolveLinkAppearance: context => resolveLinkAppearance(context),
      onUpdateLinkAppearance: (context, fields) => updateLinkAppearance(context, fields),
      resolvePenAppearance: style => resolvePenAppearance(style)
    };
    const stampAppearanceCallbacks = {
      resolveStampAppearance: noteId => resolveStampAppearance(noteId),
      onUpdateStampAppearance: (noteId, fields, context) =>
        updateStampAppearance(noteId, fields, context),
      resolveStampDefault: () => resolveStampDefault()
    };
    const pinAppearanceCallbacks = {
      resolvePinAppearance: context => resolvePinAppearance(context),
      resolvePinStored: context => resolvePinStored(context),
      onUpdatePinAppearance: (context, fields) => updatePinAppearance(context, fields),
      onUpdatePinAppearanceBatch: (contexts, fields) =>
        updatePinAppearanceBatch(contexts, fields),
      resolvePinDefault: () => resolvePinDefault(),
      resolvePinDefaultStored: () => resolvePinDefaultStored(),
      onUpdatePinDefault: fields => updatePinDefault(fields),
      onPinPopoverClosed: () => {
        for (const details of host.element?.querySelectorAll?.(
          ".journalinator-pin-defaults, .journalinator-private-pin-defaults") ?? []) {
          if (details.open) details.open = false;
        }
        for (const button of host.element?.querySelectorAll?.(
          ".journalinator-add-pin-menu, .journalinator-private-add-pin-menu") ?? []) {
          button.setAttribute("aria-expanded", "false");
        }
      }
    };
    for (const callbacks of [
      host._sharedCanvas().callbacks, host._privateWorkspace().canvas.callbacks
    ]) {
      Object.assign(callbacks, linkAppearanceCallbacks, pinAppearanceCallbacks, stampAppearanceCallbacks);
    }
  }

  /** Close the appearance panel as part of a view switch. */
  function resetPanel() {
    appearancePanel?.destroy();
    appearancePanel = null;
    appearanceOpen = false;
  }

  function dispose() {
    disposeLinkPenDefault();
    appearancePanel?.destroy();
    appearancePanel = null;
    appearanceBinding?.dispose();
    appearanceBinding = null;
    appearanceOpen = false;
    if (typeof appearanceChangeUnsubscribe === "function") appearanceChangeUnsubscribe();
    appearanceChangeUnsubscribe = null;
  }

  function ensureAppearancePanel(hostElement, details) {
    if (!hostElement) return null;
    const appearance = appearanceFacade();
    if (!appearance) return null;
    if (!appearancePanel) {
      appearancePanel = new AppearancePanel({
        appearance,
        user: game.user,
        t,
        escape: foundry.utils.escapeHTML,
        selectedBoard: appearanceContext?.selectedBoard ?? null,
        backgroundTarget: appearanceContext?.backgroundTarget ?? null,
        backgroundRoot: appearanceContext?.backgroundRoot ?? "background",
        backgroundModePersonal: Boolean(appearanceContext?.backgroundModePersonal),
        pickImage: pickAppearanceImage,
        onPreview: value => appearanceBinding?.update(value),
        onPreviewBackground: value => {
          const canvas = host._currentView() === "private"
            ? host._privateWorkspace().canvas : host._sharedCanvas();
          canvas.setAppearance(appearanceFacade(), value);
        },
        onCanvasAfterSave: () => {
          const current = host.element?.querySelector?.(".journalinator-appearance") ?? details;
          appearanceOpen = false;
          if (current) current.open = false;
          appearancePanel?.destroy();
          appearancePanel = null;
          host.render();
        },
        onAfterSave: () => {
          const current = host.element?.querySelector?.(".journalinator-appearance") ?? details;
          appearanceOpen = false;
          if (current) current.open = false;
          appearancePanel?.destroy();
          appearancePanel = null;
          host.render();
        },
        onRequestClose: () => {
          const current = host.element?.querySelector?.(".journalinator-appearance") ?? details;
          appearanceOpen = false;
          if (current) current.open = false;
          appearancePanel?.destroy();
          appearancePanel = null;
        },
        getSceneName: appearanceSceneName
      });
      appearancePanel.mount(hostElement);
      return appearancePanel;
    }
    const context = appearanceContext ?? {};
    // A private workspace removal/acceptance changes the Canvas target while
    // the dropdown may still be open. Retarget only the Canvas child so an
    // unrelated dirty Interface draft survives.
    appearancePanel.setBackgroundContext({
      target: context.backgroundTarget ?? null,
      root: context.backgroundRoot ?? "background",
      modePersonal: Boolean(context.backgroundModePersonal)
    });
    appearancePanel.boardOptions = context.boardOptions ?? appearancePanel.boardOptions;
    appearancePanel.selectedBoard = context.selectedBoard
      ?? appearancePanel.selectedBoard;
    if (appearancePanel.panel && appearancePanel.panel.parentElement !== hostElement) {
      hostElement.append(appearancePanel.panel);
    }
    appearancePanel.refreshIfStale();
    // A re-render creates a new app root and binding; repaint the draft preview.
    appearancePanel.preview();
    return appearancePanel;
  }

  /** Install the once-per-window dropdown dismissal and per-render appearance panel hooks. */
  function bindPanel(root) {
    // The window element survives re-renders, so install the delegated listener only once. It
    // queries live dropdown nodes instead of closing over the ones from a particular render.
    if (!onToolbarPointerDown) {
      onToolbarPointerDown = ev => {
        for (const dropdown of toolbarPointerTarget?.querySelectorAll(".jn-toolbar-dropdown") ?? []) {
          if (dropdown.contains(ev.target)) continue;
          if (dropdown.classList.contains("journalinator-appearance") && appearancePanel?.isDirty()) {
            // A dirty Appearance draft blocks outside-click dismissal; the panel
            // shows its own Discard / Keep editing confirmation instead.
            appearancePanel.requestClose();
            continue;
          }
          dropdown.open = false;
        }
      };
      toolbarPointerTarget = root;
      root.addEventListener("pointerdown", onToolbarPointerDown);
    }
    const dropdowns = [...root.querySelectorAll(".jn-toolbar-dropdown")];
    for (const dropdown of dropdowns) {
      dropdown.addEventListener("keydown", event => {
        if (event.key !== "Escape" || !dropdown.open) return;
        if (dropdown.classList.contains("journalinator-appearance") && appearancePanel) {
          event.stopPropagation();
          appearancePanel.requestClose();
          if (!appearancePanel.isDirty()) {
            dropdown.open = false;
            dropdown.querySelector("summary").focus();
          }
          return;
        }
        event.stopPropagation();
        dropdown.open = false;
        dropdown.querySelector("summary").focus();
      });
    }
    const appearanceDetails = root.querySelector(".journalinator-appearance");
    if (appearanceDetails) {
      appearanceDetails.addEventListener("toggle", () => {
        appearanceOpen = appearanceDetails.open;
        if (appearanceDetails.open) {
          ensureAppearancePanel(appearanceDetails.querySelector(".jn-ap-host"), appearanceDetails);
        } else if (appearancePanel?.isDirty()) {
          // Native details toggling cannot discard a draft: reopen and ask.
          appearanceDetails.open = true;
          appearanceOpen = true;
          appearancePanel.requestClose();
        } else if (appearancePanel) {
          appearancePanel.requestClose({ force: true });
        }
      });
      if (appearanceOpen) {
        appearanceDetails.open = true;
        ensureAppearancePanel(appearanceDetails.querySelector(".jn-ap-host"), appearanceDetails);
      }
    } else {
      appearancePanel?.destroy();
      appearancePanel = null;
      appearanceOpen = false;
    }
  }

  function disposeDropdownDismissal() {
    if (onToolbarPointerDown && toolbarPointerTarget) {
      toolbarPointerTarget.removeEventListener("pointerdown", onToolbarPointerDown);
    }
    onToolbarPointerDown = null;
    toolbarPointerTarget = null;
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
    chooseBackground,
    resolveEffectiveRendererId,
    setNoteRenderers,
    hasStoredNoteAppearance,
    saveNotePreset,
    wireNoteControls,
    refreshBackground,
    bindRoot,
    bindLinkPenDefault,
    subscribeChanges,
    applyCanvasCallbacks,
    resetPanel,
    dispose,
    bindPanel,
    disposeDropdownDismissal
  };
}
