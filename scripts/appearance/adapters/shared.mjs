/**
 * Shared-board appearance adapter.
 *
 * Supported shared writes are applied locally with narrow keyed document writes. This adapter
 * reads local document snapshots for planning only; the direct writers revalidate identity,
 * ownership, leases, locks and revisions before mutating.
 */
import { planAppearancePatch, readSettingsSnapshot } from "../storage.mjs";
import { cloneJson, readEnvelope, validateTarget } from "../schema.mjs";
import { mutationError } from "../types.mjs";
import { own } from "../../board/keys.mjs";
import { readLinks } from "../../board/link-store.mjs";
import { projectLegacyBackground, projectLegacyLink, projectLegacyNote, projectLegacyPin, projectLegacyStamp } from "../legacy.mjs";
import { applyDirectSharedBackground } from "../direct-background.mjs";
import {
  applyDirectNoteAppearance, applyDirectSharedAppearance,
  planDirectNoteAppearance, planDirectSharedAppearance
} from "../direct-shared.mjs";
import { getNoteEditor, isNoteLocked as editSessionNoteLocked } from "../../edit-session.mjs";
import { directLeaseState } from "../../socket/direct-editor.mjs";

function ok(value) { return { ok: true, ...value }; }
function fail(error) { return { ok: false, error }; }

function rawAppearance(source) {
  return source?.appearance ?? null;
}

function noteLink(page, linkId) {
  return readLinks(page).find(link => link?.id === linkId) ?? null;
}

/**
 * @param {{
 *   getLayoutPage: ()=>Object|null,
 *   getNotePage: (id:string)=>Object|null,
 *   getTheme: ()=>Object,
 *   legacyThemeId: ()=>string,
 *   requestEditReply: (message:Object)=>Promise<Object>,
 *   currentUserId: ()=>string,
 *   isGM: ()=>boolean,
 *   hasActiveGM: ()=>boolean,
 *   randomID: ()=>string
 * }} deps
 */
export function createSharedAdapter(deps) {
  const {
    getLayoutPage, getNotePage, getTheme, legacyThemeId,
    currentUserId, isGM, hasActiveGM, randomID,
    directModeWritable, isSharedSchemaCurrent, isBoundLayoutPage,
    isNoteLocked
  } = deps;
  let queue = Promise.resolve();

  function serialize(task) {
    const run = queue.then(task, task);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  function liveNote(noteId) {
    const page = getNotePage?.(noteId) ?? null;
    if (!page || page.type !== "fvtt-journalinator.note") return null;
    if (page.system?.deleted) return null;
    return page;
  }

  function pinRefResolves(layout, ref) {
    if (typeof ref !== "string") return false;
    if (ref.startsWith("p:")) {
      const pin = own(layout?.system?.pins, ref.slice(2));
      if (!pin) return false;
      return pin.noteId ? !!liveNote(pin.noteId) : true;
    }
    if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      if (split <= 0) return false;
      const noteId = ref.slice(2, split);
      const anchorId = ref.slice(split + 1);
      const card = own(layout?.system?.cards, noteId);
      return !!liveNote(noteId) && !!own(card?.anchors, anchorId);
    }
    return false;
  }

  function sourceFor(target) {
    if (target.kind === "shared-background") {
      const page = getLayoutPage();
      return { found: !!page, raw: rawAppearance(page?.system), page };
    }
    if (target.kind === "note") {
      const page = liveNote(target.noteId);
      return { found: !!page, raw: rawAppearance(page?.system), page };
    }
    if (target.kind === "note-link") {
      const page = liveNote(target.noteId);
      const link = noteLink(page, target.linkId);
      const targetPage = link ? liveNote(link.targetId) : null;
      return {
        found: !!(page && link && targetPage),
        raw: link?.appearance ?? null, page, link, targetPage
      };
    }
    if (target.kind === "pin-link") {
      const layout = getLayoutPage();
      const link = own(layout?.system?.pinLinks, target.linkId);
      const endpointsResolve = !!link
        && pinRefResolves(layout, link.source)
        && pinRefResolves(layout, link.target);
      return {
        found: !!(layout && link && endpointsResolve),
        raw: link?.appearance ?? null, page: layout, link
      };
    }
    if (target.kind === "anchor-pin") {
      const layout = getLayoutPage();
      const anchor = own(own(layout?.system?.cards, target.noteId)?.anchors, target.anchorId);
      const note = liveNote(target.noteId);
      return {
        found: !!(layout && anchor && note), raw: anchor?.appearance ?? null, page: layout, anchor,
        pinStyle: note?.system?.attachment?.pinStyle ?? null
      };
    }
    if (target.kind === "board-pin") {
      const layout = getLayoutPage();
      const pin = own(layout?.system?.pins, target.pinId);
      const attached = !pin?.noteId || !!liveNote(pin.noteId);
      return { found: !!(layout && pin && attached), raw: pin?.appearance ?? null, page: layout, pin };
    }
    return { found: false, raw: null, page: null };
  }

  function legacyFor(target, source) {
    const theme = typeof getTheme === "function" ? getTheme() : null;
    if (target.kind === "shared-background" || target.kind === "private-background") {
      return { background: projectLegacyBackground(theme) };
    }
    if (target.kind === "note") {
      const page = source.page;
      const system = page?.system ?? {};
      const labels = getLayoutPage()?.system?.labels ?? {};
      const stamp = projectLegacyStamp(labels, target.noteId, theme);
      return {
        note: projectLegacyNote(system),
        ...(stamp ? { stamp: { ...stamp, enabled: true } } : {})
      };
    }
    if (target.kind === "note-link" || target.kind === "pin-link") {
      return { link: projectLegacyLink(source.link ?? {}, theme, { boardPin: target.kind === "pin-link" }) };
    }
    if (target.kind === "anchor-pin") {
      return { pin: projectLegacyPin({ pinStyle: source.pinStyle ?? undefined }) };
    }
    if (target.kind === "board-pin") {
      // Board pins have no note-level attachment style; their legacy hardcoded
      // look is enamel.
      return { pin: projectLegacyPin({}) };
    }
    return null;
  }

  const OBSERVER = 2;
  const DIRECT_SHARED_TARGETS = new Set([
    "note", "note-link", "pin-link", "anchor-pin", "board-pin"
  ]);

  function pageLevel(page, userId) {
    const pageOwn = page?.ownership;
    const ownLevel = pageOwn && typeof pageOwn === "object" && Object.hasOwn(pageOwn, userId)
      ? pageOwn[userId] : undefined;
    const pageDefault = pageOwn && typeof pageOwn === "object" && Object.hasOwn(pageOwn, "default")
      ? pageOwn.default : undefined;
    // Foundry's INHERIT (-1) defers to the parent entry; it is not a denial level.
    if (Number.isFinite(ownLevel) && ownLevel !== -1) return ownLevel;
    if (Number.isFinite(pageDefault) && pageDefault !== -1) return pageDefault;
    const entryOwn = page?.parent?.ownership;
    const entryLevel = entryOwn && typeof entryOwn === "object" && Object.hasOwn(entryOwn, userId)
      ? entryOwn[userId] : undefined;
    const entryDefault = entryOwn && typeof entryOwn === "object" && Object.hasOwn(entryOwn, "default")
      ? entryOwn.default : undefined;
    if (Number.isFinite(entryLevel) && entryLevel !== -1) return entryLevel;
    if (Number.isFinite(entryDefault) && entryDefault !== -1) return entryDefault;
    // Foundry pages created in the shared container inherit OBSERVER; absence of any explicit
    // ownership record means the normal shared visibility, not a GM-only document.
    return OBSERVER;
  }

  function canObservePage(page, userId) {
    if (!page) return false;
    if (isGM?.()) return true;
    const user = globalThis.game?.users?.get?.(userId) ?? { id: userId, isGM: false };
    if (typeof page.testUserPermission === "function") {
      try {
        return page.testUserPermission(user, "OBSERVER") === true;
      } catch {
        // Fall back to the ownership record below.
      }
    }
    if (typeof page.getUserLevel === "function") {
      try {
        return page.getUserLevel(user) >= OBSERVER;
      } catch {
        // Fall back to the ownership record below.
      }
    }
    return Number.isFinite(pageLevel(page, userId)) && pageLevel(page, userId) >= OBSERVER;
  }

  function pinRefNoteIds(layout, ref) {
    if (typeof ref !== "string") return [];
    if (ref.startsWith("p:")) {
      const pin = own(layout?.system?.pins, ref.slice(2));
      return pin?.noteId ? [pin.noteId] : [];
    }
    if (ref.startsWith("n:")) {
      const split = ref.indexOf(":", 2);
      return split > 0 ? [ref.slice(2, split)] : [];
    }
    return [];
  }

  /** Documents whose visibility/permission governs one appearance target. */
  function targetPages(target, source) {
    const pages = [];
    const add = page => {
      if (page && !pages.includes(page)) pages.push(page);
    };
    const layout = getLayoutPage();
    if (target.kind === "shared-background") add(layout);
    if (["note", "note-link", "anchor-pin"].includes(target.kind)) {
      add(liveNote(target.noteId));
    }
    if (target.kind === "note-link") add(source.targetPage ?? liveNote(source.link?.targetId));
    if (["pin-link", "board-pin"].includes(target.kind)) add(layout);
    if (target.kind === "board-pin" && source.pin?.noteId) {
      add(liveNote(source.pin.noteId));
    }
    if (target.kind === "pin-link" && source.link) {
      for (const ref of [source.link.source, source.link.target]) {
        for (const noteId of pinRefNoteIds(layout, ref)) {
          add(liveNote(noteId));
        }
      }
    }
    return pages;
  }

  function targetForbidden(target, source) {
    const userId = currentUserId();
    return targetPages(target, source).some(page => !canObservePage(page, userId));
  }

  function missingSnapshot() {
    return {
      stored: null,
      effectiveInput: {},
      revision: 0,
      diagnostics: [{ code: "missing-target", message: "appearance target does not exist" }]
    };
  }

  function forbiddenSnapshot() {
    return {
      stored: null,
      effectiveInput: {},
      revision: 0,
      diagnostics: [{ code: "forbidden", message: "appearance target is not visible to this user" }]
    };
  }

  function invalidSnapshot(error) {
    return {
      stored: null,
      effectiveInput: {},
      revision: 0,
      diagnostics: [{ code: "invalid-input", message: error?.message ?? "appearance target is invalid" }]
    };
  }

  function read(rawTarget) {
    const checked = validateTarget(rawTarget);
    if (!checked.ok) return invalidSnapshot(checked.error);
    const target = checked.value;
    const source = sourceFor(target);
    if (!source.found) return missingSnapshot();
    if (targetForbidden(target, source)) return forbiddenSnapshot();
    return readSettingsSnapshot({
      target,
      rawEnvelope: source.raw,
      legacy: legacyFor(target, source)
    });
  }

  function permissionError(target, source) {
    const gm = isGM?.() === true;
    // A GM's own shared-background write targets the configured layout page directly; it does
    // not need a separate online/active GM. Supported shared note/link/anchor/pin targets also
    // write their own narrow keys without a relay. Every other target keeps the active-GM check.
    const directBackground = target.kind === "shared-background"
      && gm;
    const directTarget = DIRECT_SHARED_TARGETS.has(target.kind);
    if (!directBackground && !directTarget && !hasActiveGM?.()) {
      return { code: "no-active-gm", message: "no active GM is available" };
    }
    if (target.kind === "shared-background" && !gm) {
      return { code: "forbidden", message: "shared background writes require a GM" };
    }
    if (targetForbidden(target, source)) {
      return { code: "forbidden", message: "appearance target is not visible to this user" };
    }
    return null;
  }

  function directSharedGuard() {
    if (typeof directModeWritable === "function" && directModeWritable() !== true) {
      return {
        ok: false,
        error: { code: "forbidden", message: "shared appearance writes are unavailable in this state" }
      };
    }
    if (typeof isSharedSchemaCurrent === "function" && isSharedSchemaCurrent() !== true) {
      return {
        ok: false,
        error: { code: "incompatible", message: "shared layout schema is incompatible" }
      };
    }
    return { ok: true };
  }

  function directLeaseError(target, request) {
    const lease = request?.lease;
    if (!lease || typeof lease !== "object") {
      return { code: "leaseLost", message: "shared note appearance requires an existing edit lease" };
    }
    if (lease.noteId !== undefined && lease.noteId !== target.noteId) {
      return { code: "leaseLost", message: "edit lease belongs to another note" };
    }
    const userId = currentUserId?.();
    if (lease.userId !== undefined && typeof userId === "string" && userId
        && lease.userId !== userId) {
      return { code: "leaseLost", message: "edit lease belongs to another user" };
    }
    if (directLeaseState(lease, target.noteId, userId) === "inactive") {
      return { code: "leaseLost", message: "edit lease is no longer active" };
    }
    return null;
  }

  function sharedNoteLocked(request, target) {
    const base = typeof isNoteLocked === "function" ? isNoteLocked : editSessionNoteLocked;
    const lease = request?.lease;
    const userId = currentUserId?.();
    return noteId => {
      if (base(noteId) !== true) return false;
      if (target?.kind !== "note" || !lease || typeof lease !== "object") return true;
      // A direct test/client session id can differ from this module's edit-session tab id.
      // When the caller presents the exact lease mirrored for this note/user, it is this
      // caller's own edit, not another client's lock.
      const mirror = getNoteEditor(noteId);
      return !(mirror && mirror.noteId === noteId && mirror.userId === userId
        && lease.userId === userId && lease.clientSessionId === mirror.clientSessionId
        && lease.leaseToken === mirror.leaseToken);
    };
  }

  function directSharedNotePage(noteId) {
    try {
      return typeof getNotePage === "function" ? getNotePage(noteId) : null;
    } catch {
      return null;
    }
  }

  function directAppearanceError(reason) {
    const raw = typeof reason === "string" && reason ? reason : "storage-failed";
    const code = raw === "missing" ? "missing-target"
      : raw === "invalid" ? "invalid"
        : raw === "forbidden" ? "forbidden"
          : raw === "locked" ? "locked"
            : raw === "leaseLost" ? "leaseLost"
              : raw === "staleRevision" ? "staleRevision"
                : raw === "unsupported-version" ? "unsupported-version"
                  : raw === "incompatible" ? "incompatible"
                    : raw === "no-active-gm" ? "no-active-gm"
                      : "storage-failed";
    return mutationError(code, "appearance", raw);
  }

  function directApplyFailure(error, revision = 0) {
    return { ok: false, changed: false, error, diagnostics: [], revision };
  }

  function directBackgroundGuard() {
    if (isGM?.() !== true) {
      return { ok: false, error: { code: "forbidden", message: "shared background writes require a GM" } };
    }
    if (typeof directModeWritable === "function" && directModeWritable() !== true) {
      return {
        ok: false,
        error: { code: "forbidden", message: "shared background writes are unavailable in this state" }
      };
    }
    if (typeof isSharedSchemaCurrent === "function" && isSharedSchemaCurrent() !== true) {
      return {
        ok: false,
        error: { code: "incompatible", message: "shared layout schema is incompatible" }
      };
    }
    const page = getLayoutPage?.() ?? null;
    if (!page) {
      return { ok: false, error: { code: "missing-target", message: "appearance target does not exist" } };
    }
    if (typeof isBoundLayoutPage !== "function" || isBoundLayoutPage(page) !== true) {
      return {
        ok: false,
        error: { code: "forbidden", message: "layout page is not the configured shared layout" }
      };
    }
    return { ok: true, page };
  }

  function plan(rawTarget, request) {
    const checked = validateTarget(rawTarget);
    if (!checked.ok) return fail(checked.error);
    const target = checked.value;
    const source = sourceFor(target);
    if (!source.found) {
      return fail({ code: "missing-target", message: "appearance target does not exist" });
    }
    const permission = permissionError(target, source);
    if (permission) return fail(permission);
    if (target.kind === "shared-background" && isGM?.() === true) {
      const guard = directBackgroundGuard();
      if (!guard.ok) return fail(guard.error);
    }
    if (DIRECT_SHARED_TARGETS.has(target.kind)) {
      const guard = directSharedGuard();
      if (!guard.ok) return fail(guard.error);
      if (target.kind === "note") {
        const leaseError = directLeaseError(target, request);
        if (leaseError) return fail(leaseError);
      }
      const expectedRevision = request?.expectedRevision === null
        ? null : (request?.expectedRevision ?? 0);
      const actorId = currentUserId?.() ?? null;
      const locked = sharedNoteLocked(request, target);
      const planned = target.kind === "note"
        ? planDirectNoteAppearance({
          page: source.page,
          target,
          patch: request?.patch,
          expectedRevision,
          actorId,
          requestId: "plan",
          isNoteLocked: locked
        })
        : planDirectSharedAppearance({
          page: source.page,
          target,
          patch: request?.patch,
          expectedRevision,
          actorId,
          requestId: "plan",
          getNotePage: directSharedNotePage,
          isNoteLocked: locked
        });
      if (!planned.ok) return fail(directAppearanceError(planned.reason));
    }
    if (target.kind === "note" && !request?.lease) {
      return fail({ code: "leaseLost", message: "shared note appearance requires an existing edit lease" });
    }
    const result = planAppearancePatch({
      target,
      rawEnvelope: source.raw,
      patch: request?.patch,
      expectedRevision: request?.expectedRevision === null ? null : (request?.expectedRevision ?? 0),
      leasePresent: Boolean(request?.lease),
      actorId: currentUserId(),
      aggregateKey: target.kind
    });
    if (!result.ok) return fail(result.error);
    return ok({
      target: result.target,
      changes: result.changes,
      diagnostics: result.diagnostics,
      expectedRevision: result.expectedRevision,
      aggregateKey: result.aggregateKey,
      noop: result.noop
    });
  }

  async function apply(rawTarget, request) {
    const checked = validateTarget(rawTarget);
    if (!checked.ok) return { ok: false, changed: false, error: checked.error };
    const target = checked.value;
    const source = sourceFor(target);
    if (!source.found) {
      return { ok: false, changed: false, error: { code: "missing-target", message: "appearance target does not exist" } };
    }
    const permission = permissionError(target, source);
    if (permission) return { ok: false, changed: false, error: permission };
    if (target.kind === "note" && !request?.lease) {
      return { ok: false, changed: false, error: { code: "leaseLost", message: "existing edit lease required" } };
    }
    const requestId = request?.requestId ?? randomID();
    if (target.kind === "shared-background") {
      return serialize(async () => {
        const guard = directBackgroundGuard();
        if (!guard.ok) {
          return {
            ok: false, changed: false, error: guard.error, diagnostics: [], revision: 0
          };
        }
        const result = await applyDirectSharedBackground(guard.page, {
          target,
          patch: request?.patch ?? { set: {}, unset: [] },
          expectedRevision: request?.expectedRevision === null
            ? null : (request?.expectedRevision ?? 0),
          actorId: currentUserId?.() ?? null,
          requestId,
          isGM: true,
          isBoundLayoutPage: typeof isBoundLayoutPage === "function" ? isBoundLayoutPage : null,
          historyGroup: request?.historyGroup ?? request?.canvasHistoryGroup ?? null
        });
        if (result?.ok === true) {
          return {
            ok: true,
            changed: result.changed !== false,
            revision: result.revision ?? 0,
            diagnostics: [],
            target,
            requestId
          };
        }
        const reason = result?.reason ?? "storage-failed";
        const code = reason === "missing" ? "missing-target"
          : reason === "uncertain" ? "storage-failed"
            : ["staleRevision", "unsupported-version", "forbidden", "invalid", "incompatible",
              "locked", "leaseLost", "storage-failed"].includes(reason)
              ? reason : "storage-failed";
        return {
          ok: false,
          changed: false,
          error: { code, message: reason },
          diagnostics: [],
          revision: result?.revision ?? 0
        };
      });
    }
    if (DIRECT_SHARED_TARGETS.has(target.kind)) {
      return serialize(async () => {
        const currentSource = sourceFor(target);
        if (!currentSource.found) {
          return directApplyFailure({
            code: "missing-target", message: "appearance target does not exist"
          });
        }
        const currentPermission = permissionError(target, currentSource);
        if (currentPermission) return directApplyFailure(currentPermission);
        const guard = directSharedGuard();
        if (!guard.ok) return directApplyFailure(guard.error);
        if (target.kind === "note") {
          const leaseError = directLeaseError(target, request);
          if (leaseError) return directApplyFailure(leaseError);
        }
        const expectedRevision = request?.expectedRevision === null
          ? null : (request?.expectedRevision ?? 0);
        const actorId = currentUserId?.() ?? null;
        const patch = request?.patch ?? { set: {}, unset: [] };
        const locked = sharedNoteLocked(request, target);
        const result = target.kind === "note"
          ? await applyDirectNoteAppearance(currentSource.page, {
            target,
            patch,
            expectedRevision,
            actorId,
            requestId,
            retryStale: false,
            isNoteLocked: locked,
            historyGroup: request?.historyGroup ?? request?.canvasHistoryGroup ?? null
          })
          : await applyDirectSharedAppearance(currentSource.page, {
            target,
            patch,
            expectedRevision,
            actorId,
            requestId,
            retryStale: false,
            at: Date.now(),
            isNoteLocked: locked,
            getNotePage: directSharedNotePage,
            historyGroup: request?.historyGroup ?? request?.canvasHistoryGroup ?? null
          });
        if (result?.ok === true) {
          return {
            ok: true,
            changed: result.changed !== false,
            revision: result.revision ?? 0,
            diagnostics: [],
            target,
            requestId
          };
        }
        return directApplyFailure(
          directAppearanceError(result?.reason),
          result?.revision ?? 0
        );
      });
    }
    return {
      ok: false,
      changed: false,
      error: {
        code: "invalid",
        message: "unsupported shared appearance target"
      },
      diagnostics: [],
      revision: 0
    };
  }

  return Object.freeze({ read, plan, apply });
}
