/**
 * Owner-local private appearance adapter.
 *
 * Private workspaces are not routed through the GM edit socket. This adapter
 * reads the current owner's workspace snapshot for planning, then revalidates
 * ownerUserId, active state, page write permission, workspace format and both
 * revisions inside a per-workspace promise queue before writing. Every save
 * passes an explicit workspace revision to `privateStore.save`; there is no
 * unguarded `expectedRev = null` path.
 *
 * Note targets additionally require the existing `PrivateEditCoordinator`
 * local lock. Their envelope is written by `PrivateEditCoordinator.applyAppearance`
 * through the shared non-UI `persistPrivateWorkspace` seam, so body revision,
 * body hash and private history stay untouched.
 */
import { canonicalTarget, validateTarget } from "../schema.mjs";
import { mutationError } from "../types.mjs";
import { own } from "../../board/keys.mjs";
import {
  nextEnvelopeFromPlan, planAppearancePatch, readSettingsSnapshot, recentRequestReplay
} from "../storage.mjs";
import {
  projectLegacyBackground, projectLegacyLink, projectLegacyNote, projectLegacyPin, projectLegacyStamp
} from "../legacy.mjs";
import { persistPrivateWorkspace } from "../../private/private-session.mjs";

const PRIVATE_TARGET_KINDS = new Set([
  "private-background", "note", "note-link", "pin-link", "anchor-pin", "board-pin"
]);

function userNow(currentUserId) {
  const value = typeof currentUserId === "function" ? currentUserId() : currentUserId;
  return typeof value === "string" ? value : "";
}

function privateFlags(page, privateStore) {
  if (typeof privateStore?.flags === "function") return privateStore.flags(page) ?? {};
  return page?.flags?.["fvtt-journalinator"]?.private ?? {};
}

function pageWriteAllowed(page, userId) {
  if (!page || !userId) return false;
  if (typeof page.testUserPermission === "function") {
    try {
      if (page.testUserPermission(userId, "OWNER") === true) return true;
    } catch {
      // Fall through to the ownership record.
    }
  }
  if (typeof page.canUserModify === "function") {
    const user = globalThis.game?.users?.get?.(userId) ?? { id: userId };
    try {
      if (page.canUserModify(user, "update") === true) return true;
    } catch {
      // Fall through to the ownership record.
    }
  }
  const level = page.ownership?.[userId];
  const owner = globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS?.OWNER ?? 3;
  return Number.isFinite(level) && level >= owner;
}

function unavailableSnapshot(error) {
  return {
    stored: null,
    effectiveInput: {},
    revision: 0,
    diagnostics: [{
      code: error?.code === "unsupported-version" ? "unsupported-version"
        : error?.code === "missing-target" ? "missing-target" : "invalid-input",
      message: "private appearance is unavailable"
    }]
  };
}

function invalidTarget(message) {
  return { ok: false, error: mutationError("invalid", "target", message) };
}

/**
 * @param {{
 *   getWorkspacePage: (workspaceId:string)=>Object|null,
 *   getWorkspace: (workspaceId:string)=>Object|null,
 *   currentUserId: string|(()=>string),
 *   isGM: boolean|(()=>boolean),
 *   randomID: ()=>string,
 *   privateStore: Object,
 *   coordinator: Object|Function
 * }} deps
 */
export function createPrivateAdapter(deps = {}) {
  const {
    getWorkspacePage, getWorkspace, currentUserId, randomID, privateStore
  } = deps;

  const queues = new Map();

  function serialize(key, task) {
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    queues.set(key, run.then(() => undefined, () => undefined));
    return run;
  }

  function pageFor(workspaceId) {
    if (typeof getWorkspacePage !== "function") return null;
    const page = getWorkspacePage(workspaceId) ?? null;
    // Exact identity only: a workspace lookup must never resolve to another
    // page (for example the current active workspace) when the id is missing.
    if (!page || page.id !== workspaceId) return null;
    return page;
  }

  function workspaceFor(workspaceId) {
    const value = typeof getWorkspace === "function" ? getWorkspace(workspaceId) : getWorkspace;
    if (value && typeof value === "object" && value.workspace
        && typeof value.workspace === "object" && !Array.isArray(value.workspace)) {
      return value.workspace;
    }
    return value ?? null;
  }

  function targetSource(target, workspace) {
    if (target.kind === "private-background") {
      const layout = workspace?.layout;
      if (!layout || typeof layout !== "object") return { found: false };
      return {
        found: true,
        raw: layout.appearance ?? null,
        set: envelope => { layout.appearance = envelope; }
      };
    }
    if (target.kind === "note") {
      const note = own(workspace?.notes, target.noteId);
      if (!note) return { found: false };
      return {
        found: true,
        raw: note.appearance ?? null,
        note,
        set: envelope => { note.appearance = envelope; }
      };
    }
    if (target.kind === "note-link") {
      const note = own(workspace?.notes, target.noteId);
      const link = (Array.isArray(note?.links) ? note.links : [])
        .find(item => item?.id === target.linkId) ?? null;
      if (!link) return { found: false };
      return {
        found: true,
        raw: link.appearance ?? null,
        note,
        link,
        set: envelope => { link.appearance = envelope; }
      };
    }
    if (target.kind === "pin-link") {
      const links = workspace?.layout?.pinLinks;
      const link = links && Object.hasOwn(links, target.linkId) ? links[target.linkId] : null;
      if (!link) return { found: false };
      return {
        found: true,
        raw: link.appearance ?? null,
        link,
        set: envelope => { link.appearance = envelope; }
      };
    }
    if (target.kind === "anchor-pin") {
      const card = own(workspace?.layout?.cards, target.noteId);
      const anchors = card?.anchors;
      const anchor = anchors && Object.hasOwn(anchors, target.anchorId)
        ? anchors[target.anchorId] : null;
      if (!anchor) return { found: false };
      return {
        found: true,
        raw: anchor.appearance ?? null,
        anchor,
        pinStyle: own(workspace?.notes, target.noteId)?.attachment?.pinStyle ?? null,
        set: envelope => { anchor.appearance = envelope; }
      };
    }
    if (target.kind === "board-pin") {
      const pins = workspace?.layout?.pins;
      const pin = pins && Object.hasOwn(pins, target.pinId) ? pins[target.pinId] : null;
      if (!pin) return { found: false };
      return {
        found: true,
        raw: pin.appearance ?? null,
        pin,
        set: envelope => { pin.appearance = envelope; }
      };
    }
    return { found: false };
  }

  function legacyFor(target, source, workspace) {
    if (target.kind === "note") {
      const legacy = { note: projectLegacyNote(source.note) };
      const stamp = projectLegacyStamp(workspace?.layout?.labels ?? {}, target.noteId, null);
      if (stamp) {
        legacy.stamp = {
          enabled: stamp.enabled,
          definitionId: stamp.definitionId,
          ink: stamp.ink,
          size: stamp.size
        };
      }
      return legacy;
    }
    if (target.kind === "note-link" || target.kind === "pin-link") {
      return { link: projectLegacyLink(source.link ?? {}, null, { boardPin: target.kind === "pin-link" }) };
    }
    if (target.kind === "anchor-pin") {
      return { pin: projectLegacyPin({ pinStyle: source.pinStyle ?? undefined }) };
    }
    if (target.kind === "board-pin") {
      return { pin: projectLegacyPin({}) };
    }
    if (target.kind === "private-background") {
      const theme = typeof deps.getTheme === "function" ? deps.getTheme() : null;
      return theme ? { background: projectLegacyBackground(theme) } : null;
    }
    return null;
  }

  function basicTarget(rawTarget) {
    const validation = validateTarget(rawTarget, { currentUserId: userNow(currentUserId) });
    if (!validation.ok) return { ok: false, error: validation.error };
    const target = validation.value;
    if (!PRIVATE_TARGET_KINDS.has(target.kind)) {
      return invalidTarget("target kind is not handled by the private adapter");
    }
    if (target.kind !== "private-background" && target.board !== "private") {
      return invalidTarget("private adapter requires a private board target");
    }
    return { ok: true, target };
  }

  /**
   * Revalidates ownership and format. `authoritative` reads the workspace
   * through `privateStore.inspectWorkspace` for a write; otherwise the live
   * workspace snapshot is used for an API read/plan.
   */
  function contextFor(rawTarget, { authoritative = false } = {}) {
    const basic = basicTarget(rawTarget);
    if (!basic.ok) return basic;
    const target = basic.target;
    const userId = userNow(currentUserId);
    if (!userId) return { ok: false, error: mutationError("forbidden", "user", "no current user") };
    if (!privateStore || typeof privateStore.inspectWorkspace !== "function") {
      return { ok: false, error: mutationError("unavailable", "privateStore", "private store is unavailable") };
    }

    const page = pageFor(target.workspaceId);
    if (!page) return { ok: false, error: mutationError("missing-target", "workspaceId", "private workspace not found") };
    const flags = privateFlags(page, privateStore);
    if (flags.ownerUserId !== userId) {
      return { ok: false, error: mutationError("forbidden", "owner", "private workspace belongs to another user") };
    }
    if ((flags.state ?? "orphaned") !== "active") {
      return { ok: false, error: mutationError("forbidden", "state", "private workspace is not active") };
    }
    if (!pageWriteAllowed(page, userId)) {
      return { ok: false, error: mutationError("forbidden", "permissions", "private workspace is not writable") };
    }

    const status = privateStore.inspectWorkspace(page);
    if (!status?.ok) {
      return { ok: false, error: mutationError("incompatible", "workspace", "private workspace format is not current") };
    }

    const supplied = authoritative ? null : workspaceFor(target.workspaceId);
    const workspace = authoritative
      ? status.workspace
      : (supplied && supplied.format === 3 ? supplied : status.workspace);
    if (!workspace || workspace.format !== 3) {
      return { ok: false, error: mutationError("incompatible", "workspace", "private workspace format is not current") };
    }
    const source = targetSource(target, workspace);
    if (!source.found) {
      return { ok: false, error: mutationError("missing-target", "target", "private appearance target not found") };
    }
    if (target.kind === "note" && own(workspace?.notes, target.noteId)?.deleted) {
      return { ok: false, error: mutationError("missing-target", "target", "private note is in the trash") };
    }
    return { ok: true, target, page, status, workspace, source };
  }

  function coordinatorFor(target) {
    const candidate = typeof deps.coordinator === "function"
      ? deps.coordinator(target.workspaceId, target.noteId)
      : deps.coordinator;
    if (!candidate || typeof candidate.applyAppearance !== "function") return null;
    if (candidate.noteId && candidate.noteId !== target.noteId) return null;
    if (candidate.workspacePageId && candidate.workspacePageId !== target.workspaceId) return null;
    return candidate;
  }

  function leaseHeld(coordinator, target) {
    if (!coordinator || typeof coordinator.state !== "function") return false;
    const user = userNow(currentUserId);
    if (user && typeof coordinator.userId === "string" && coordinator.userId !== user) return false;
    try {
      return coordinator.state()?.byUs === true;
    } catch {
      return false;
    }
  }

  /**
   * A note target is authorized by the same per-note local coordinator used by
   * the single-target apply path. A coordinator belonging to another user is
   * forbidden, never merely lease-lost.
   */
  function noteAuthority(target) {
    const coordinator = coordinatorFor(target);
    if (!coordinator) {
      return { ok: false, error: mutationError("leaseLost", "lease", "private note appearance requires the local edit lease") };
    }
    const user = userNow(currentUserId);
    if (user && typeof coordinator.userId === "string" && coordinator.userId !== user) {
      return { ok: false, error: mutationError("forbidden", "lease", "private note lease belongs to another user") };
    }
    if (!leaseHeld(coordinator, target)) {
      return { ok: false, error: mutationError("leaseLost", "lease", "private note appearance requires the local edit lease") };
    }
    return { ok: true, coordinator };
  }

  function requireWorkspaceRevision(request) {
    const revision = request?.expectedWorkspaceRevision;
    if (!Number.isInteger(revision) || revision < 0) {
      return { ok: false, error: mutationError(
        "invalid", "expectedWorkspaceRevision",
        "private appearance writes require expectedWorkspaceRevision"
      ) };
    }
    return { ok: true, revision };
  }

  function read(rawTarget) {
    const context = contextFor(rawTarget);
    if (!context.ok) return unavailableSnapshot(context.error);
    const snapshot = readSettingsSnapshot({
      target: context.target,
      rawEnvelope: context.source.raw,
      legacy: legacyFor(context.target, context.source, context.workspace)
    });
    // The owner-bound context above is the trusted workspace read. Expose its
    // revision so panels can carry it into plan/apply without re-reading or
    // silently rebasing a stale request at write time.
    if (Number.isInteger(context.status?.rev)) {
      snapshot.workspaceRevision = context.status.rev;
    }
    return snapshot;
  }

  function plan(rawTarget, request = {}) {
    const context = contextFor(rawTarget);
    if (!context.ok) return { ok: false, target: rawTarget, error: context.error };
    const workspaceRevision = requireWorkspaceRevision(request);
    if (!workspaceRevision.ok) {
      return { ok: false, target: context.target, error: workspaceRevision.error };
    }
    if (context.status.rev !== workspaceRevision.revision) {
      return {
        ok: false, target: context.target,
        error: mutationError(
          "staleRevision", "workspaceRevision",
          `expected workspace revision ${workspaceRevision.revision}, found ${context.status.rev}`
        )
      };
    }

    let leasePresent = false;
    if (context.target.kind === "note") {
      const coordinator = coordinatorFor(context.target);
      leasePresent = leaseHeld(coordinator, context.target);
      if (!leasePresent) {
        return {
          ok: false, target: context.target,
          error: mutationError("leaseLost", "lease", "private note appearance requires the local edit lease")
        };
      }
    }

    const result = planAppearancePatch({
      target: context.target,
      rawEnvelope: context.source.raw,
      patch: request?.patch,
      expectedRevision: request?.expectedRevision === null ? null : (request?.expectedRevision ?? 0),
      expectedWorkspaceRevision: workspaceRevision.revision,
      leasePresent,
      actorId: userNow(currentUserId),
      aggregateKey: `private:${context.target.workspaceId}`
    });
    if (!result.ok) {
      return { ok: false, target: context.target, error: result.error, diagnostics: [] };
    }
    return {
      ok: true,
      target: result.target,
      changes: result.changes,
      diagnostics: result.diagnostics,
      expectedRevision: result.expectedRevision,
      expectedWorkspaceRevision: result.expectedWorkspaceRevision,
      aggregateKey: result.aggregateKey,
      noop: result.noop
    };
  }

  function failure(error, diagnostics = []) {
    return { ok: false, changed: false, revision: 0, error, diagnostics };
  }

  function storageFailure(error, page, expectedWorkspaceRevision) {
    if (error?.name === "JN.Private.IncompatibleFormat") {
      return mutationError("incompatible", "workspace", "private workspace format is not current");
    }
    const after = privateStore.inspectWorkspace(page);
    if (after?.ok && after.rev !== expectedWorkspaceRevision) {
      return mutationError("staleRevision", "workspaceRevision", "private workspace changed during the write");
    }
    return mutationError("storage-failed", "workspace", "private workspace save failed");
  }

  function coordinatorError(reply) {
    const reason = reply?.reason ?? "storage-failed";
    const code = reason === "trashed" || reason === "missing" ? "missing-target" : reason;
    return mutationError(code, reply?.path, reason);
  }

  /**
   * Validates a preset group up front so no write can start for a cross-workspace
   * group, a duplicate target or a missing/contradictory workspace revision.
   */
  function validateGroup(group) {
    if (!group || typeof group !== "object") {
      return { ok: false, error: mutationError("invalid", "group", "group must be an object") };
    }
    if (group.aggregate !== "private-workspace") {
      return {
        ok: false,
        error: mutationError("atomic-scope", "group", "private applyGroup requires a private-workspace aggregate")
      };
    }
    if (!Array.isArray(group.writes) || !group.writes.length) {
      return { ok: false, error: mutationError("invalid", "group.writes", "group must contain at least one write") };
    }

    const first = group.writes[0];
    const firstBasic = basicTarget(first?.target);
    if (!firstBasic.ok) return firstBasic;
    const workspaceId = firstBasic.target.workspaceId;
    const seen = new Set();
    const entries = [];
    let expectedWorkspaceRevision = null;

    for (const write of group.writes) {
      if (!write || typeof write !== "object") {
        return { ok: false, error: mutationError("invalid", "group.writes", "group write must be an object") };
      }
      const basic = basicTarget(write.target);
      if (!basic.ok) return basic;
      const target = basic.target;
      if (target.workspaceId !== workspaceId) {
        return {
          ok: false,
          error: mutationError("atomic-scope", "group.writes", "group targets span more than one private workspace")
        };
      }
      const key = canonicalTarget(target);
      if (seen.has(key)) {
        return { ok: false, error: mutationError("invalid", "group.writes", "group contains a duplicate target") };
      }
      seen.add(key);
      const revision = write.expectedWorkspaceRevision;
      if (!Number.isInteger(revision) || revision < 0) {
        return {
          ok: false,
          error: mutationError(
            "invalid", "expectedWorkspaceRevision",
            "private group writes require one explicit expectedWorkspaceRevision"
          )
        };
      }
      if (expectedWorkspaceRevision === null) expectedWorkspaceRevision = revision;
      else if (expectedWorkspaceRevision !== revision) {
        return {
          ok: false,
          error: mutationError(
            "invalid", "expectedWorkspaceRevision",
            "group writes disagree on the expectedWorkspaceRevision"
          )
        };
      }
      entries.push({ write, target });
    }

    return {
      ok: true,
      key: typeof group.key === "string" ? group.key : `private:${workspaceId}`,
      workspaceId,
      expectedWorkspaceRevision,
      entries
    };
  }

  /**
   * Checks every target on a current workspace snapshot. Used both for replay
   * detection (before the revision guard) and as the target/permission pass.
   */
  function inspectGroupTargets(entries, workspace, requestId) {
    let replays = 0;
    let revision = 0;
    for (const { target } of entries) {
      const source = targetSource(target, workspace);
      if (!source.found) {
        return {
          ok: false,
          error: mutationError("missing-target", "target", "private appearance target not found")
        };
      }
      if (target.kind === "note") {
        if (source.note?.deleted) {
          return {
            ok: false,
            error: mutationError("missing-target", "target", "private note is deleted")
          };
        }
        const authority = noteAuthority(target);
        if (!authority.ok) return authority;
      }
      const replay = recentRequestReplay(source.raw, requestId);
      if (replay) {
        replays += 1;
        revision = Math.max(revision, replay.revision);
      }
    }
    return {
      ok: true,
      replayAll: Boolean(requestId) && replays === entries.length,
      revision
    };
  }

  function prepareGroupTargets(entries, workspace, expectedWorkspaceRevision, requestId, aggregateKey) {
    const inspected = inspectGroupTargets(entries, workspace, requestId);
    if (!inspected.ok) return inspected;
    if (inspected.replayAll) {
      return { ok: true, replayAll: true, envelopes: [], revision: inspected.revision };
    }

    const actorId = userNow(currentUserId);
    const envelopes = [];
    let revision = 0;
    for (const { write, target } of entries) {
      const source = targetSource(target, workspace);
      if (!source.found) {
        return {
          ok: false,
          error: mutationError("missing-target", "target", "private appearance target not found")
        };
      }
      const plan = planAppearancePatch({
        target,
        rawEnvelope: source.raw,
        patch: write.patch,
        expectedRevision: write.expectedRevision === null ? null : (write.expectedRevision ?? 0),
        expectedWorkspaceRevision,
        leasePresent: target.kind === "note",
        actorId,
        aggregateKey
      });
      if (!plan.ok) {
        return { ok: false, error: plan.error, diagnostics: plan.diagnostics ?? [] };
      }
      revision = Math.max(revision, plan.revision);
      if (!plan.changed) continue;
      envelopes.push({
        target,
        envelope: nextEnvelopeFromPlan(plan, { requestId, actorId })
      });
    }
    return { ok: true, replayAll: false, envelopes, revision };
  }

  async function applyGroupWithin(validated, requestId) {
    const first = validated.entries[0];
    const context = contextFor(first.target, { authoritative: true });
    if (!context.ok) return failure(context.error);

    const inspected = inspectGroupTargets(validated.entries, context.workspace, requestId);
    if (!inspected.ok) return failure(inspected.error);
    if (inspected.replayAll) {
      return {
        ok: true, changed: false, revision: inspected.revision,
        diagnostics: [], target: validated.key, requestId, workspaceRev: context.status.rev
      };
    }
    if (context.status.rev !== validated.expectedWorkspaceRevision) {
      return failure(mutationError(
        "staleRevision", "workspaceRevision",
        `expected workspace revision ${validated.expectedWorkspaceRevision}, found ${context.status.rev}`
      ));
    }

    // Revalidate owner/active/permission/format and every target immediately
    // before the single clone-and-save. Any failure here writes nothing.
    const beforeWrite = contextFor(first.target, { authoritative: true });
    if (!beforeWrite.ok) return failure(beforeWrite.error);
    if (beforeWrite.status.rev !== validated.expectedWorkspaceRevision) {
      return failure(mutationError(
        "staleRevision", "workspaceRevision",
        "private workspace changed during the appearance group write"
      ));
    }

    const prepared = prepareGroupTargets(
      validated.entries,
      beforeWrite.workspace,
      validated.expectedWorkspaceRevision,
      requestId,
      validated.key
    );
    if (!prepared.ok) return failure(prepared.error, prepared.diagnostics ?? []);
    if (prepared.replayAll) {
      return {
        ok: true, changed: false, revision: prepared.revision,
        diagnostics: [], target: validated.key, requestId, workspaceRev: beforeWrite.status.rev
      };
    }
    if (!prepared.envelopes.length) {
      return {
        ok: true, changed: false, revision: prepared.revision,
        diagnostics: [], target: validated.key, requestId, workspaceRev: beforeWrite.status.rev
      };
    }

    const updatedAt = Date.now();
    try {
      const saved = await persistPrivateWorkspace({
        page: beforeWrite.page,
        workspace: beforeWrite.workspace,
        privateStore,
        expectedRev: validated.expectedWorkspaceRevision,
        pinsEnabled: true,
        mutator: data => {
          for (const { target, envelope } of prepared.envelopes) {
            const source = targetSource(target, data);
            if (!source.found) throw new Error("private appearance target disappeared");
            source.set(envelope);
            if (target.kind === "note") source.note.updatedAt = updatedAt;
          }
        }
      });
      return {
        ok: true,
        changed: true,
        revision: prepared.envelopes.reduce((max, item) => Math.max(max, item.envelope.revision), 0),
        revisions: prepared.envelopes.map(item => ({
          target: item.target, revision: item.envelope.revision
        })),
        diagnostics: [],
        target: validated.key,
        requestId,
        workspaceRev: saved.rev
      };
    } catch (error) {
      return failure(storageFailure(error, beforeWrite.page, validated.expectedWorkspaceRevision));
    }
  }

  async function applyGroup(group, { requestId } = {}) {
    const validated = validateGroup(group);
    if (!validated.ok) return failure(validated.error);
    const id = typeof requestId === "string" && requestId
      ? requestId
      : String(typeof randomID === "function" ? randomID() : Date.now());
    return serialize(validated.workspaceId, () => applyGroupWithin(validated, id));
  }

  async function applyNote(context, request, requestId) {
    const coordinator = coordinatorFor(context.target);
    if (!leaseHeld(coordinator, context.target)) {
      return failure(mutationError("leaseLost", "lease", "private note appearance requires the local edit lease"));
    }
    const reply = await coordinator.applyAppearance({
      target: context.target,
      page: context.page,
      privateStore,
      patch: request?.patch,
      expectedRevision: request?.expectedRevision === null ? null : (request?.expectedRevision ?? 0),
      expectedWorkspaceRevision: request.expectedWorkspaceRevision,
      requestId
    });
    if (reply?.type === "appearanceApplied") {
      return {
        ok: true,
        changed: reply.changed !== false,
        revision: reply.revision ?? 0,
        diagnostics: reply.diagnostics ?? [],
        target: context.target,
        requestId
      };
    }
    return failure(coordinatorError(reply), reply?.diagnostics ?? []);
  }

  async function applyWithin(target, request) {
    const revision = requireWorkspaceRevision(request);
    if (!revision.ok) return failure(revision.error);

    const context = contextFor(target, { authoritative: true });
    if (!context.ok) return failure(context.error);

    const requestId = typeof request?.requestId === "string" && request.requestId
      ? request.requestId
      : String(typeof randomID === "function" ? randomID() : Date.now());

    // Note replay, lease and revision checks all live inside the coordinator,
    // which owns the local lock and re-inspects the workspace atomically.
    if (target.kind === "note") return applyNote(context, request, requestId);

    // A retry of the most recent confirmed request is an acknowledgement even
    // after the workspace rev advanced for that same write.
    const replay = recentRequestReplay(context.source.raw, requestId);
    if (replay) {
      return {
        ok: true, changed: false, revision: replay.revision,
        diagnostics: [], target: context.target, requestId
      };
    }
    if (context.status.rev !== revision.revision) {
      return failure(mutationError(
        "staleRevision", "workspaceRevision",
        `expected workspace revision ${revision.revision}, found ${context.status.rev}`
      ));
    }

    // Revalidate immediately before the write. No await separates this from the
    // persistence primitive's clone/mutate phase; the explicit CAS also covers a
    // concurrent legacy UI save that lands during the document update.
    const beforeWrite = contextFor(target, { authoritative: true });
    if (!beforeWrite.ok) return failure(beforeWrite.error);
    if (beforeWrite.status.rev !== revision.revision) {
      return failure(mutationError(
        "staleRevision", "workspaceRevision",
        "private workspace changed during the appearance write"
      ));
    }

    const result = planAppearancePatch({
      target,
      rawEnvelope: beforeWrite.source.raw,
      patch: request?.patch,
      expectedRevision: request?.expectedRevision === null ? null : (request?.expectedRevision ?? 0),
      expectedWorkspaceRevision: revision.revision,
      leasePresent: false,
      actorId: userNow(currentUserId),
      aggregateKey: `private:${target.workspaceId}`
    });
    if (!result.ok) return failure(result.error, result.diagnostics ?? []);
    if (!result.changed) {
      return {
        ok: true, changed: false, revision: result.revision,
        diagnostics: result.diagnostics ?? [], target, requestId
      };
    }

    const envelope = nextEnvelopeFromPlan(result, {
      requestId,
      actorId: userNow(currentUserId)
    });
    try {
      const saved = await persistPrivateWorkspace({
        page: beforeWrite.page,
        workspace: beforeWrite.workspace,
        privateStore,
        expectedRev: revision.revision,
        pinsEnabled: true,
        mutator: data => {
          const source = targetSource(target, data);
          if (!source.found) throw new Error("private appearance target disappeared");
          source.set(envelope);
        }
      });
      return {
        ok: true, changed: true, revision: envelope.revision,
        diagnostics: result.diagnostics ?? [], target, requestId, workspaceRev: saved.rev
      };
    } catch (error) {
      return failure(storageFailure(error, beforeWrite.page, revision.revision));
    }
  }

  async function apply(rawTarget, request = {}) {
    const basic = basicTarget(rawTarget);
    if (!basic.ok) return failure(basic.error);
    const target = basic.target;
    return serialize(target.workspaceId, () => applyWithin(target, request));
  }

  return Object.freeze({ read, plan, apply, applyGroup });
}

export { PRIVATE_TARGET_KINDS };
