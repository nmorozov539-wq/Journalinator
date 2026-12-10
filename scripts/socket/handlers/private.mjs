import { privateStore } from "../../store/private-store.mjs";
import { notifyUser } from "../transport.mjs";
import { replyBase, requestIdOf } from "../core.mjs";

/**
 * GM-mediated private workspace save.
 *
 * The sender is verified by the socket relay. The GM re-resolves the destination page by id,
 * rechecks that the sender is still its active owner and that the supplied base revision is the
 * stored revision, then writes inside the same queue used by transfers. Two clients starting
 * from one revision therefore cannot both win: the second receives an explicit stale reply and
 * the client reloads instead of silently overwriting the accepted change.
 */
export async function handlePrivateSave(message, senderUserId) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  const reject = (reason, extra = {}) => ({
    type: "privateSaveRejected",
    ...replyBase(requestId, senderUserId, message.pageId ?? null),
    pageId: message.pageId ?? null,
    reason,
    ...extra
  });
  if (typeof message.pageId !== "string" || !message.pageId) return reject("missing");
  const page = privateStore.findById(message.pageId);
  if (!page) return reject("missing");
  const problem = privateStore.assignmentProblem(page, senderUserId);
  if (problem) return reject(problem);
  if (!Number.isInteger(message.expectedRev) || message.expectedRev < 0) return reject("invalid");

  let workspace = message.workspace;
  if (typeof workspace === "string") {
    try { workspace = JSON.parse(workspace); } catch { return reject("invalid"); }
  }
  if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) {
    return reject("invalid");
  }
  const currentRev = privateStore.flags(page).rev;
  try {
    const saved = await privateStore.save(page, workspace, message.expectedRev, {
      local: true, senderUserId
    });
    return {
      type: "privateSaveApplied",
      ...replyBase(requestId, senderUserId, page.id),
      pageId: page.id,
      workspaceRev: saved.rev
    };
  } catch (error) {
    const after = privateStore.findById(page.id);
    const rev = after ? privateStore.flags(after).rev : currentRev;
    const problemAfter = privateStore.assignmentProblem(after, senderUserId);
    const reason = problemAfter ?? (error?.name === "JN.Private.IncompatibleFormat" ? "incompatible"
      : (Number.isFinite(rev) && rev !== message.expectedRev ? "staleRevision" : "rejected"));
    return reject(reason, { workspaceRev: rev, message: error?.message ?? "" });
  }
}

export async function handlePrivateCreate(shared, message, senderUserId) {
      const user = game.users.get(senderUserId);
      if (!user) return;
      try {
        await privateStore.createFor(user);
      } catch (err) {
        notifyUser(senderUserId, err.message);
      }
      return;
}

export async function handlePrivateAccept(shared, message, senderUserId) {
      try {
        const page = privateStore.pendingFor(senderUserId);
        if (!page) return;
        await privateStore.accept(page, senderUserId);
      } catch (err) {
        notifyUser(senderUserId, err.message);
      }
      return;
}

export async function handlePrivateDecline(shared, message, senderUserId) {
      try {
        const page = privateStore.pendingFor(senderUserId);
        if (!page) return;
        await privateStore.decline(page, senderUserId);
      } catch (err) {
        notifyUser(senderUserId, err.message);
      }
      return;
}
