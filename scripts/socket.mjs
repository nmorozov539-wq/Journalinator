/**
 * Stable socket façade.
 *
 * The wire protocol is implemented by `socket/transport.mjs` (one serialized GM write queue and
 * targeted reply lifecycle), `socket/router.mjs` (thin authority/read-only gates plus dispatch)
 * and the handler modules under `socket/handlers/`. This file only wires the transport to the
 * router and re-exports the public API existing callers and tests import.
 */
import { handleMessage } from "./socket/router.mjs";
import {
  bindDirectDispatcher, bindMessageHandler, notifyUser, requestEditReply
} from "./socket/transport.mjs";
import { bindSocketNotifications } from "./socket/core.mjs";
import { dispatchDirect } from "./socket/direct.mjs";
import { privateStore, setPrivateSaveTransport } from "./store/private-store.mjs";
import { t } from "./i18n.mjs";

bindMessageHandler(handleMessage);
bindDirectDispatcher(dispatchDirect);
bindSocketNotifications(notifyUser);

/**
 * Installs the GM-mediated path for player private-workspace saves. Kept out of the store so the
 * store can be used headlessly (tests, offline single-client) without importing the socket stack.
 */
export function installPrivateSaveTransport() {
  setPrivateSaveTransport(async ({ page, workspace, expectedRev }) => {
    const reply = await requestEditReply({
      type: "privateSave",
      pageId: page.id,
      expectedRev,
      workspace: JSON.stringify(workspace)
    });
    if (reply?.type === "privateSaveApplied" && Number.isInteger(reply.workspaceRev)) {
      return { workspace, rev: reply.workspaceRev };
    }
    const error = new Error(reply?.message
      || (reply?.reason === "staleRevision"
        ? t("JN.Private.SaveConflict") : t("JN.Private.NotOwner")));
    error.reason = reply?.reason ?? "timeout";
    error.rev = reply?.workspaceRev ?? null;
    throw error;
  });
}

export {
  registerSocket, requestEditReply, requestWrite, requestWriteApplied, resolvePendingApplied
} from "./socket/transport.mjs";
export { noteBodyHash } from "./edit-session.mjs";
export {
  notePageName, sanitizeAttachmentFields, sanitizeLinkFields, sanitizeProjectionBox,
  sanitizeRouteAnchors, sanitizeSharedRouteAnchors
} from "./socket/core.mjs";
export { sanitizeCardAnchors } from "./presentation.mjs";
