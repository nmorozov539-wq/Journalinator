/**
 * Stable socket façade.
 *
 * Independent shared writes dispatch locally through `socket/direct.mjs`; the wire module
 * `socket/transport.mjs` keeps peer edit/notification/laser listeners plus the narrow active-GM
 * private-admin queue. There is no broad GM shared-write relay or private-save mediation.
 */
import {
  bindDirectDispatcher, notifyUser, requestEditReply
} from "./socket/transport.mjs";
import { bindSocketNotifications } from "./socket/core.mjs";
import { dispatchDirect } from "./socket/direct.mjs";

bindDirectDispatcher(dispatchDirect);
bindSocketNotifications(notifyUser);

export {
  registerSocket, requestEditReply, requestWrite, requestWriteApplied
} from "./socket/transport.mjs";
export { noteBodyHash } from "./edit-session.mjs";
export {
  notePageName, sanitizeAttachmentFields, sanitizeLinkFields,
  sanitizeRouteAnchors, sanitizeSharedRouteAnchors
} from "./socket/core.mjs";
export { sanitizeCardAnchors } from "./presentation.mjs";
