/**
 * Stable socket façade.
 *
 * The wire protocol is implemented by `socket/transport.mjs` (one serialized GM write queue and
 * targeted reply lifecycle), `socket/router.mjs` (thin authority/read-only gates plus dispatch)
 * and the handler modules under `socket/handlers/`. This file only wires the transport to the
 * router and re-exports the public API existing callers and tests import.
 */
import { handleMessage } from "./socket/router.mjs";
import { bindMessageHandler, notifyUser } from "./socket/transport.mjs";
import { bindSocketNotifications } from "./socket/core.mjs";

bindMessageHandler(handleMessage);
bindSocketNotifications(notifyUser);

export { registerSocket, requestEditReply, requestWrite } from "./socket/transport.mjs";
export { noteBodyHash } from "./edit-session.mjs";
export {
  notePageName, sanitizeAttachmentFields, sanitizeLinkFields, sanitizeProjectionBox,
  sanitizeRouteAnchors, sanitizeSharedRouteAnchors
} from "./socket/core.mjs";
export { sanitizeCardAnchors } from "./presentation.mjs";
