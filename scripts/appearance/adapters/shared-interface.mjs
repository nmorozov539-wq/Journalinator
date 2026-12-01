/**
 * Shared interface adapter.
 *
 * Owns the single world-scoped `appearanceSharedInterface` envelope. Only the
 * active GM may plan or apply a write; the runtime publishes the resolved
 * interface to `appearanceInterfaceSnapshot` from the adapter's `onChanged`
 * callback. Every dependency is injected, so the module imports without
 * Foundry, DOM or `game` globals.
 *
 * Writes are serialized per adapter instance (one runtime). The queue is local
 * to one client; the active-GM checks are repeated inside it so a client that
 * loses authority mid-flight cannot write.
 */
import { LIMITS, mutationError } from "../types.mjs";
import { jsonBytes, validateEnvelopeForWrite, validateTarget } from "../schema.mjs";
import {
  allowedCategoriesForTarget, nextEnvelopeFromPlan, planAppearancePatch, readSettingsSnapshot,
  recentRequestReplay
} from "../storage.mjs";

function userIdFrom(deps) {
  const value = typeof deps.currentUserId === "function" ? deps.currentUserId() : deps.currentUserId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function requestIdFrom(deps, explicit) {
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  const generated = typeof deps.randomID === "function" ? deps.randomID() : null;
  return typeof generated === "string" && generated.length > 0 ? generated : `appearance-${Date.now()}`;
}

function call(deps, name, fallback) {
  return typeof deps[name] === "function" ? deps[name]() : fallback;
}

function failure(error, extra = {}) {
  return {
    ok: false,
    changed: false,
    revision: extra.revision ?? 0,
    diagnostics: extra.diagnostics ?? [],
    error,
    ...extra
  };
}

/**
 * @param {{
 *   readEnvelope: ()=>any,
 *   writeEnvelope: (envelope:Object)=>void|Promise<void>,
 *   currentUserId: ()=>string,
 *   isGM: ()=>boolean,
 *   hasActiveGM: ()=>boolean,
 *   isActiveGM: ()=>boolean,
 *   randomID: ()=>string,
 *   onChanged?: (result:Object)=>void
 * }} dependencies
 */
export function createSharedInterfaceAdapter(dependencies) {
  const deps = dependencies ?? {};
  if (typeof deps.readEnvelope !== "function" || typeof deps.writeEnvelope !== "function") {
    throw new TypeError("shared interface adapter requires readEnvelope and writeEnvelope");
  }

  let tail = Promise.resolve();

  /** Serializes every mutation from this adapter instance. */
  function enqueue(task) {
    const run = tail.then(task, task);
    tail = run.then(() => undefined, () => undefined);
    return run;
  }

  function targetFrom(rawTarget) {
    const validated = validateTarget(rawTarget);
    if (!validated.ok) return validated;
    if (validated.value.kind !== "shared-interface") {
      return {
        ok: false,
        target: validated.value,
        error: mutationError(
          "invalid", "target.kind", "shared interface adapter only accepts shared-interface targets"
        )
      };
    }
    return { ok: true, target: validated.value };
  }

  /**
   * Authority is one active GM. Order matters: a world with no active GM reports
   * `no-active-gm` even to a player, then players are forbidden, then a connected
   * GM that is not the active one is forbidden as a non-writer.
   */
  function permissionError() {
    if (call(deps, "hasActiveGM", false) !== true) {
      return { code: "no-active-gm", message: "no active GM is available" };
    }
    if (call(deps, "isGM", false) !== true) {
      return { code: "forbidden", message: "shared interface writes require a GM" };
    }
    if (call(deps, "isActiveGM", false) !== true) {
      return {
        code: "forbidden",
        message: "only the active GM may edit and publish the shared interface"
      };
    }
    return null;
  }

  function readRaw() {
    try {
      return { ok: true, raw: deps.readEnvelope() };
    } catch (error) {
      return {
        ok: false,
        error: mutationError(
          "unavailable", "appearance", `could not read the shared interface: ${error?.message ?? error}`
        )
      };
    }
  }

  function read(target) {
    const checked = targetFrom(target);
    if (!checked.ok) {
      return {
        stored: null,
        effectiveInput: {},
        revision: 0,
        diagnostics: [{ code: "invalid-input", path: "target", message: checked.error.message }]
      };
    }
    const stored = readRaw();
    if (!stored.ok) {
      return {
        stored: null,
        effectiveInput: {},
        revision: 0,
        diagnostics: [{ code: "invalid-input", message: stored.error.message }]
      };
    }
    return readSettingsSnapshot({
      target: checked.target,
      rawEnvelope: stored.raw,
      legacy: null
    });
  }

  function plan(target, request) {
    const input = request ?? {};
    const checked = targetFrom(target);
    if (!checked.ok) return { ok: false, target: input.target, error: checked.error };

    const permission = permissionError();
    if (permission) return { ok: false, target: checked.target, error: permission };

    const stored = readRaw();
    if (!stored.ok) return { ok: false, target: checked.target, error: stored.error };

    const result = planAppearancePatch({
      target: checked.target,
      rawEnvelope: stored.raw,
      patch: input.patch,
      expectedRevision: input.expectedRevision === null ? null : (input.expectedRevision ?? 0),
      leasePresent: false,
      actorId: userIdFrom(deps),
      aggregateKey: "shared-interface"
    });
    if (!result.ok) return { ok: false, target: checked.target, error: result.error };

    // A corrupt stored envelope can carry non-interface categories that the
    // selected-target plan ignores. Validate the complete next envelope here so
    // the write is rejected before it can preserve those categories.
    const next = nextEnvelopeFromPlan(result, {
      requestId: "plan",
      actorId: userIdFrom(deps)
    });
    const validated = validateEnvelopeForWrite(next, {
      allowedCategories: allowedCategoriesForTarget(result.target)
    });
    if (!validated.ok) return { ok: false, target: checked.target, error: validated.error };

    return {
      ok: true,
      target: result.target,
      changes: result.changes,
      diagnostics: result.diagnostics,
      expectedRevision: result.expectedRevision,
      aggregateKey: result.aggregateKey,
      noop: result.noop
    };
  }

  async function applyInternal(target, request) {
    const input = request ?? {};
    const requestId = requestIdFrom(deps, input.requestId);
    const checked = targetFrom(target);
    if (!checked.ok) return failure(checked.error);

    // Permission and the plan are re-evaluated inside the queue. A queued
    // request must not inherit authority that has since moved to another GM.
    const permission = permissionError();
    if (permission) return failure(permission);

    const stored = readRaw();
    if (!stored.ok) return failure(stored.error);

    const replay = recentRequestReplay(stored.raw, requestId);
    if (replay) {
      return {
        ok: true,
        changed: false,
        revision: replay.revision,
        diagnostics: [],
        replayed: true
      };
    }

    const result = planAppearancePatch({
      target: checked.target,
      rawEnvelope: stored.raw,
      patch: input.patch,
      expectedRevision: input.expectedRevision === null ? null : (input.expectedRevision ?? 0),
      leasePresent: false,
      actorId: userIdFrom(deps),
      aggregateKey: "shared-interface"
    });
    if (!result.ok) {
      return failure(result.error, { revision: result.actualRevision ?? result.revision ?? 0 });
    }
    if (!result.changed) {
      return { ok: true, changed: false, revision: result.revision, diagnostics: [] };
    }

    const next = nextEnvelopeFromPlan(result, { requestId, actorId: userIdFrom(deps) });
    const validated = validateEnvelopeForWrite(next, {
      allowedCategories: allowedCategoriesForTarget(checked.target)
    });
    if (!validated.ok) return failure(validated.error, { revision: result.revision });
    if (jsonBytes(next) > LIMITS.envelopeBytes) {
      return failure(
        mutationError("invalid", "appearance", "shared interface envelope exceeds 32 KiB"),
        { revision: result.revision }
      );
    }

    try {
      await deps.writeEnvelope(next);
    } catch (error) {
      return failure(
        mutationError(
          "storage-failed",
          "appearance",
          `could not persist the shared interface: ${error?.message ?? error}`
        ),
        { revision: result.revision }
      );
    }

    try {
      deps.onChanged?.({ revision: next.revision, target: checked.target, requestId });
    } catch (error) {
      console.warn("Journalinator: shared interface change callback failed", error);
    }

    return {
      ok: true,
      changed: true,
      revision: next.revision,
      diagnostics: [],
      requestId,
      target: checked.target
    };
  }

  function apply(target, request) {
    return enqueue(() => applyInternal(target, request));
  }

  return Object.freeze({ read, plan, apply });
}
