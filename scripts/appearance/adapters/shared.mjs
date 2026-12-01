/**
 * Shared-board appearance adapter.
 *
 * All writes are requests to the active GM through the existing edit socket
 * queue. This adapter reads local document snapshots for planning only; the
 * socket handler revalidates identity, GM authority, leases, locks and
 * revisions inside the authoritative mutation boundary.
 */
import { planAppearancePatch, readSettingsSnapshot } from "../storage.mjs";
import { cloneJson, readEnvelope } from "../schema.mjs";
import { own } from "../../board/keys.mjs";
import { projectLegacyBackground, projectLegacyLink, projectLegacyNote, projectLegacyPin, projectLegacyStamp } from "../legacy.mjs";

function ok(value) { return { ok: true, ...value }; }
function fail(error) { return { ok: false, error }; }

function rawAppearance(source) {
  return source?.appearance ?? null;
}

function noteLink(page, linkId) {
  return (Array.isArray(page?.system?.links) ? page.system.links : [])
    .find(link => link?.id === linkId) ?? null;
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
    getLayoutPage, getNotePage, getTheme, legacyThemeId, requestEditReply,
    currentUserId, isGM, hasActiveGM, randomID
  } = deps;
  let queue = Promise.resolve();

  function serialize(task) {
    const run = queue.then(task, task);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  function sourceFor(target) {
    if (target.kind === "shared-background") {
      return { raw: rawAppearance(getLayoutPage()?.system), page: getLayoutPage() };
    }
    if (target.kind === "note") {
      const page = getNotePage(target.noteId);
      return { raw: rawAppearance(page?.system), page };
    }
    if (target.kind === "note-link") {
      const page = getNotePage(target.noteId);
      const link = noteLink(page, target.linkId);
      return { raw: link?.appearance ?? null, page, link };
    }
    if (target.kind === "pin-link") {
      const layout = getLayoutPage();
      const link = own(layout?.system?.pinLinks, target.linkId);
      return { raw: link?.appearance ?? null, page: layout, link };
    }
    if (target.kind === "anchor-pin") {
      const layout = getLayoutPage();
      const anchor = own(own(layout?.system?.cards, target.noteId)?.anchors, target.anchorId);
      const note = getNotePage?.(target.noteId) ?? null;
      return {
        raw: anchor?.appearance ?? null, page: layout, anchor,
        pinStyle: note?.system?.attachment?.pinStyle ?? null
      };
    }
    if (target.kind === "board-pin") {
      const layout = getLayoutPage();
      const pin = own(layout?.system?.pins, target.pinId);
      return { raw: pin?.appearance ?? null, page: layout, pin };
    }
    return { raw: null, page: null };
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

  function read(target) {
    const source = sourceFor(target);
    return readSettingsSnapshot({
      target,
      rawEnvelope: source.raw,
      legacy: legacyFor(target, source)
    });
  }

  function permissionError(target) {
    if (!hasActiveGM?.()) {
      return { code: "no-active-gm", message: "no active GM is available" };
    }
    if (target.kind === "shared-background" && !isGM?.()) {
      return { code: "forbidden", message: "shared background writes require a GM" };
    }
    return null;
  }

  function plan(target, request) {
    const permission = permissionError(target);
    if (permission) return fail(permission);
    if (target.kind === "shared-background" && !isGM?.()) {
      return fail({ code: "forbidden", message: "shared background writes require a GM" });
    }
    if (target.kind === "note" && !request?.lease) {
      return fail({ code: "leaseLost", message: "shared note appearance requires an existing edit lease" });
    }
    const source = sourceFor(target);
    const result = planAppearancePatch({
      target,
      rawEnvelope: source.raw,
      patch: request?.patch,
      expectedRevision: request?.expectedRevision ?? 0,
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

  async function apply(target, request) {
    const permission = permissionError(target);
    if (permission) return { ok: false, changed: false, error: permission };
    if (target.kind === "note" && !request?.lease) {
      return { ok: false, changed: false, error: { code: "leaseLost", message: "existing edit lease required" } };
    }
    const requestId = request?.requestId ?? randomID();
    return serialize(async () => {
      const reply = await requestEditReply({
        type: "applyAppearance",
        requestId,
        target,
        patch: request?.patch ?? { set: {}, unset: [] },
        expectedRevision: request?.expectedRevision ?? 0,
        lease: request?.lease ?? null
      });
      if (reply?.type === "appearanceApplied") {
        return {
          ok: true,
          changed: reply.changed !== false,
          revision: reply.revision ?? 0,
          diagnostics: reply.diagnostics ?? [],
          target,
          requestId
        };
      }
      return {
        ok: false,
        changed: false,
        error: {
          code: reply?.reason === "noActiveGM" ? "no-active-gm"
            : reply?.reason === "leaseLost" ? "leaseLost"
              : reply?.reason === "staleRevision" ? "staleRevision"
                : reply?.reason === "forbidden" ? "forbidden"
                  : reply?.reason === "locked" ? "locked"
                    : reply?.reason === "missing" || reply?.reason === "trashed" ? "missing-target"
                      : reply?.reason === "incompatible" ? "incompatible"
                        : reply?.reason === "invalid" ? "invalid"
                          : reply?.reason === "unsupported-version" ? "unsupported-version"
                            : "storage-failed",
          message: reply?.reason ?? "appearance write failed"
        },
        diagnostics: [],
        revision: 0
      };
    });
  }

  return Object.freeze({ read, plan, apply });
}
