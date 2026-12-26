/**
 * Narrow direct-mode writer for the shared canvas background.
 *
 * The shared background lives on one key of the configured layout page:
 * `system.appearance`. This module validates the target, patch, schema and
 * expected revision, produces the next appearance envelope and - when applied -
 * writes only that one key. It never relays a message and never touches the
 * layout card/pin/link maps or the legacy theme setting.
 *
 * Authorization (GM-only, direct-mode writable, schema-current and the page
 * binding to the configured layout) is enforced by the caller; this module
 * additionally requires positive `isGM: true` and `isBoundLayoutPage` evidence
 * so direct callers cannot bypass that contract by omitting a predicate.
 */
import { LIMITS, mutationError } from "./types.mjs";
import { jsonBytes, validateEnvelopeForWrite, validateTarget } from "./schema.mjs";
import { nextEnvelopeFromPlan, planAppearancePatch, recentRequestReplay } from "./storage.mjs";
import { recordDirectAppearanceWrite } from "../direct-history-appearance.mjs";

function cloneRaw(value) {
  if (value === undefined || value === null) return null;
  return JSON.parse(JSON.stringify(value));
}

const BACKGROUND_CATEGORIES = Object.freeze(["background"]);

function fail(reason, extra = {}) {
  return { ok: false, changed: false, reason, ...extra };
}

function requestIdFor() {
  return globalThis.foundry?.utils?.randomID?.()
    ?? globalThis.crypto?.randomUUID?.()
    ?? `background-${Date.now()}`;
}

function planReason(error) {
  const code = error?.code;
  if (code === "staleRevision") return "staleRevision";
  if (code === "unsupported-version") return "unsupported-version";
  if (code === "forbidden") return "forbidden";
  if (code === "missing-target") return "missing";
  if (code === "incompatible") return "incompatible";
  if (code === "locked") return "locked";
  if (code === "leaseLost") return "leaseLost";
  return "invalid";
}

function directWriteFailure(error) {
  const message = String(error?.message ?? error ?? "").toLowerCase();
  return /not authorized|permission|forbidden|access denied|lacks permission/.test(message)
    ? "forbidden" : "storage-failed";
}

function validatePage(page, target, { isGM, isBoundLayoutPage } = {}) {
  if (isGM !== true) return fail("forbidden");
  if (target?.kind !== "shared-background") return fail("invalid");
  if (!page || page.type !== "fvtt-journalinator.layout"
      || typeof page.id !== "string" || !page.id) {
    return fail("invalid");
  }
  if (typeof isBoundLayoutPage !== "function" || isBoundLayoutPage(page) !== true) {
    return fail("forbidden");
  }
  return { ok: true };
}

/**
 * Validate one direct shared-background patch and build its next envelope without writing.
 */
export function planDirectSharedBackground({
  page, target, patch, expectedRevision = 0, actorId = null, requestId = "plan",
  isGM = undefined, isBoundLayoutPage = null
} = {}) {
  const checkedTarget = validateTarget(target);
  if (!checkedTarget.ok) return fail("invalid");
  const canonical = checkedTarget.value;
  const pageCheck = validatePage(page, canonical, { isGM, isBoundLayoutPage });
  if (!pageCheck.ok) return pageCheck;

  if (typeof requestId === "string" && requestId && requestId !== "plan") {
    const storedEnvelope = page.system?.appearance ?? null;
    const replay = recentRequestReplay(storedEnvelope, requestId);
    if (replay) {
      // Replay only the exact patch that already landed. A reused request id with a different
      // patch must fall through to normal revision validation instead of looking idempotent.
      const check = planAppearancePatch({
        target: canonical,
        rawEnvelope: storedEnvelope,
        patch,
        expectedRevision: replay.revision,
        leasePresent: true,
        actorId,
        aggregateKey: "shared-background"
      });
      if (check.ok && !check.changed) {
        return {
          ok: true,
          changed: false,
          replayed: true,
          revision: replay.revision,
          envelope: replay,
          changes: {}
        };
      }
    }
  }

  const revision = expectedRevision === null
    ? null
    : (Number.isInteger(expectedRevision) ? expectedRevision : 0);
  const plan = planAppearancePatch({
    target: canonical,
    rawEnvelope: page.system?.appearance ?? null,
    patch,
    expectedRevision: revision,
    leasePresent: true,
    actorId,
    aggregateKey: "shared-background"
  });
  if (!plan.ok) {
    return fail(planReason(plan.error), { error: plan.error });
  }
  if (!plan.changed) {
    return {
      ok: true,
      changed: false,
      revision: plan.revision,
      envelope: null,
      changes: {}
    };
  }
  const envelope = nextEnvelopeFromPlan(plan, { requestId, actorId });
  const validated = validateEnvelopeForWrite(envelope, {
    allowedCategories: BACKGROUND_CATEGORIES
  });
  if (!validated.ok) {
    return fail(planReason(validated.error), { error: validated.error });
  }
  if (jsonBytes(envelope) > LIMITS.envelopeBytes) {
    return fail("invalid", {
      error: mutationError("invalid", "appearance", "shared background envelope exceeds 32 KiB")
    });
  }
  return {
    ok: true,
    changed: true,
    revision: envelope.revision,
    envelope,
    changes: { "system.appearance": envelope }
  };
}

/**
 * Apply one narrow direct shared-background write and verify it persisted.
 *
 * Only `system.appearance` is written on the supplied layout page. A stale
 * expected revision fails instead of silently resubmitting against newer edits;
 * a write that resolves without landing is `uncertain`, never success. No
 * rollback is attempted.
 */
export async function applyDirectSharedBackground(page, {
  target, patch, expectedRevision = 0, actorId = null,
  requestId = requestIdFor(), isGM = undefined, isBoundLayoutPage = null, historyGroup = null
} = {}) {
  const checkedTarget = validateTarget(target);
  if (!checkedTarget.ok) return fail("invalid");
  const canonical = checkedTarget.value;
  const pageCheck = validatePage(page, canonical, { isGM, isBoundLayoutPage });
  if (!pageCheck.ok) return pageCheck;

  const plan = planDirectSharedBackground({
    page, target: canonical, patch, expectedRevision, actorId, requestId,
    isGM, isBoundLayoutPage
  });
  if (!plan.ok || !plan.changed) return plan;
  const envelope = plan.envelope;
  const beforeEnvelope = cloneRaw(page.system?.appearance);
  try {
    await page.update({ "system.appearance": envelope });
  } catch (error) {
    console.error("Journalinator: direct shared background write failed", error);
    return fail(directWriteFailure(error));
  }
  // A resolved Document.update is not proof: confirm this request's envelope landed.
  const stored = page.system?.appearance;
  if (!stored || stored.revision !== envelope.revision
      || stored.lastWrite?.requestId !== requestId) {
    return fail("uncertain", {
      revision: Number.isInteger(stored?.revision) ? stored.revision : 0
    });
  }
  recordDirectAppearanceWrite({
    page, target: "layout", noteId: null, path: "appearance",
    before: beforeEnvelope, after: cloneRaw(stored), actorId, group: historyGroup
  });
  return { ok: true, changed: true, revision: envelope.revision, envelope };
}
