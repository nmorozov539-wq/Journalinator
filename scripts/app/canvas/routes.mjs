/**
 * Canvas route controller.
 *
 * Owns the note-on-thread routing surface: resolving stored route waypoints to world points,
 * the drop-mode availability rules, the drag hover target and Route A preview, and the
 * screen-space route chooser open/close lifecycle (focus trap, dismissal, return focus).
 *
 * It reads and writes the host's public canvas state (`routeDrop`, `routeDragNoteId`,
 * `routeChooser`, `routeChooserTarget`, `routeChooserDismiss`, `routeChooserReturnFocus`,
 * `routePreview`, `routePreviewPin`, `notes`, `threads`, `linksById`, `svg`, `root`, `view`)
 * and calls a small, documented set of host integration methods:
 *
 *   host._pinsOn()                    pin feature gate
 *   host._cardAnchor(noteId, anchorId)  persisted anchor projection (anchor-owned)
 *   host._anchorWorldAttachment(box, anchor)  world anchor point (anchor-owned)
 *   host._cardBox(id)                 measured card box
 */
import { MAIN_ANCHOR_ID, isMainAnchor } from "../../anchors.mjs";
import { resolveAttachment } from "../../presentation.mjs";
import { pinnedThreadPath } from "../../link-thread.mjs";
import { MAX_ROUTE_ANCHORS } from "../../route-notes.mjs";
import { t } from "../../i18n.mjs";

// Screen-space radius for "dropped on a thread". Converted through zoom so it feels the same
// near and far; no snapping happens before the explicit mode chooser is confirmed.
const ROUTE_DROP_RADIUS = 18;
// Default canvas drag threshold (mirrors JournalCanvas DRAG_THRESHOLD). Callers pass the live
// value; the default keeps a plain click from ever opening a route target.
const DEFAULT_DRAG_THRESHOLD = 5;

/**
 * Distance from a world point to the existing thread geometry, using the hit path's quadratic
 * (`Q`, the current hanging curve) and cubic (`C`, older saved geometry) commands. This is only called while a card drag is live and once on drop; it never rebuilds
 * the SVG or writes to the DOM.
 */
function threadPathTokens(d) {
  if (typeof d !== "string" || !d) return [];
  return d.match(/[MCQ]|-?\d*\.?\d+(?:[eE][-+]?\d+)?/g) ?? [];
}

function distanceToThreadPath(d, point) {
  return distanceToThreadTokens(threadPathTokens(d), point);
}

function distanceToThreadTokens(tokens, point) {
  if (!tokens.length) return Infinity;
  const distanceSq = (x, y) => (x - point.x) ** 2 + (y - point.y) ** 2;
  let cursor = null;
  let minimum = Infinity;
  let index = 0;
  while (index < tokens.length) {
    const command = tokens[index++];
    if (command === "M") {
      const x = Number(tokens[index++]);
      const y = Number(tokens[index++]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      cursor = { x, y };
      minimum = Math.min(minimum, distanceSq(x, y));
      continue;
    }
    if (command === "Q") {
      const control = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
      const end = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
      if (!cursor || ![control.x, control.y, end.x, end.y].every(Number.isFinite)) {
        cursor = cursor ?? end;
        continue;
      }
      const start = cursor;
      const steps = 14;
      for (let step = 0; step <= steps; step++) {
        const t = step / steps;
        const u = 1 - t;
        const x = u * u * start.x + 2 * u * t * control.x + t * t * end.x;
        const y = u * u * start.y + 2 * u * t * control.y + t * t * end.y;
        minimum = Math.min(minimum, distanceSq(x, y));
      }
      cursor = end;
      continue;
    }
    if (command !== "C") break;
    const c1 = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
    const c2 = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
    const end = { x: Number(tokens[index++]), y: Number(tokens[index++]) };
    if (!cursor || !Number.isFinite(end.x) || !Number.isFinite(end.y)) {
      cursor = cursor ?? end;
      continue;
    }
    const start = cursor;
    const steps = 14;
    for (let step = 0; step <= steps; step++) {
      const t = step / steps;
      const u = 1 - t;
      const x = u * u * u * start.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * end.x;
      const y = u * u * u * start.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * end.y;
      minimum = Math.min(minimum, distanceSq(x, y));
    }
    cursor = end;
  }
  return Math.sqrt(minimum);
}

export function createRouteController(host) {
  /** Resolve note-local waypoints and physical pin overrides to world points. */
  function routeWorldPoints(link, boxes) {
    const entries = Array.isArray(link.routeAnchors) ? link.routeAnchors : [];
    const points = [];
    // Defensive rendering: a disabled pin experiment or a note that re-enabled/removed its main
    // pin must not draw a waypoint the server would no longer accept. Missing anchors and
    // trashed notes are skipped here too; the active GM prunes them on the next route write.
    if (!host._pinsOn()) return points;
    for (const entry of entries) {
      if (entry?.pinRef) {
        const point = host._pinPoint(entry.pinRef, boxes);
        if (point) points.push(point);
        continue;
      }
      if (!entry || entry.anchorId !== MAIN_ANCHOR_ID) continue;
      const box = boxes.get(entry.noteId);
      if (!box) continue;
      const note = host.notes.find(item => item._id === entry.noteId);
      if (!note) continue;
      if (resolveAttachment(note).mainPinEnabled === false) continue;
      const anchor = host._cardAnchor(entry.noteId, entry.anchorId);
      if (!isMainAnchor(anchor)) continue;
      const point = host._anchorWorldAttachment(box, anchor);
      if (point) points.push(point);
    }
    return points;
  }

  /** World attachment for a note's canonical main pin, if the note has one. */
  function mainRouteAttachment(noteId) {
    const anchor = host._cardAnchor(noteId, MAIN_ANCHOR_ID);
    if (!isMainAnchor(anchor)) return null;
    return host._anchorWorldAttachment(host._cardBox(noteId), anchor);
  }

  /**
   * Why each drop mode is unavailable for this note/link. The chooser always keeps both
   * choices visible and explains a disabled mode instead of hiding or silently changing it.
   */
  function routeAvailability(note, link) {
    const attachment = resolveAttachment(note);
    const main = host._cardAnchor(note._id, MAIN_ANCHOR_ID);
    let routeReason = "";
    if (!host._pinsOn()) {
      routeReason = "JN.Route.PinsDisabled";
    } else if (!attachment.mainPinEnabled || !isMainAnchor(main)) {
      routeReason = "JN.Route.PinOff";
    } else if ((link.routeAnchors?.length ?? 0) >= MAX_ROUTE_ANCHORS) {
      // The server caps a routed thread; disable the action before the user can request it.
      routeReason = "JN.Route.Limit";
    }
    let splitReason = "";
    if (link.origin === "typed") splitReason = "JN.Route.TypedBlocked";
    else if ((link.pins?.length ?? 0) > 0 || (link.routeAnchors?.length ?? 0) > 0) {
      // The server's split policy refuses board pins and routed waypoints; the supplied hint
      // doubles as the explicit explanation instead of hiding the choice.
      splitReason = "JN.Route.SplitHint";
    }
    return {
      routeDisabled: !!routeReason,
      routeReason,
      splitDisabled: !!splitReason,
      splitReason
    };
  }

  /** Class-only highlight + optional route preview while a card drag hovers a thread. */
  function setRouteDropTarget(linkId) {
    if (host.routeDrop?.linkId === linkId) {
      // Keep the tentative Route A waypoint attached to the note while it moves.
      if (linkId) updateRoutePreview(linkId);
      return;
    }
    for (const group of host.svg.querySelectorAll(".jn-link-drop-target")) {
      group.classList.remove("jn-link-drop-target");
    }
    host.routeDrop = linkId ? { linkId } : null;
    if (!linkId) {
      clearRoutePreview();
      return;
    }
    const group = [...host.svg.querySelectorAll("g[data-id]")]
      .find(item => item.dataset.id === String(linkId));
    group?.classList.add("jn-link-drop-target");
    updateRoutePreview(linkId);
  }

  function clearRouteDrop() {
    host.routeDrop = null;
    host.routeDragNoteId = null;
    for (const group of host.svg?.querySelectorAll(".jn-link-drop-target") ?? []) {
      group.classList.remove("jn-link-drop-target");
    }
    clearRoutePreview();
  }

  function clearRoutePreview() {
    host.routePreview?.remove();
    host.routePreview = null;
    host.routePreviewPin?.remove();
    host.routePreviewPin = null;
  }

  /**
   * Route A preview: the existing path plus the dragged note's main pin appended as the last
   * waypoint (the same insertion index the chooser sends). Only drawn when Route A is possible.
   */
  function updateRoutePreview(linkId) {
    const thread = host.threads.get(linkId);
    const link = host.linksById.get(linkId);
    if (!thread || !link) return clearRoutePreview();
    const note = host.notes.find(item => item._id === host.routeDragNoteId);
    const availability = note ? routeAvailability(note, link) : null;
    const main = host.routeDragNoteId ? mainRouteAttachment(host.routeDragNoteId) : null;
    if (!availability || availability.routeDisabled || !main) {
      clearRoutePreview();
      return;
    }
    const waypoints = [...(thread.waypoints ?? thread.pins), main];
    // Preview the same physics as the live thread: passing the real motion keeps the tentative
    // path from jumping when a settled/pulled thread is already offset by its spring state.
    const { path } = pinnedThreadPath(thread.start, thread.end, waypoints, thread.motion, thread.slack);
    if (!host.routePreview) {
      host.routePreview = document.createElementNS("http://www.w3.org/2000/svg", "path");
      host.routePreview.setAttribute("class", "jn-route-preview");
      host.svg.appendChild(host.routePreview);
      host.routePreviewPin = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      host.routePreviewPin.setAttribute("class", "jn-route-preview-pin");
      host.svg.appendChild(host.routePreviewPin);
    }
    host.routePreview.setAttribute("d", path);
    host.routePreviewPin.setAttribute("cx", main.x);
    host.routePreviewPin.setAttribute("cy", main.y);
    host.routePreviewPin.setAttribute("r", String(5 / host.view.k));
  }

  /**
   * Find the closest eligible thread under the dragged note's center (screen-space radius).
   * `threshold` is the canvas drag threshold (`DRAG_THRESHOLD`); a plain click never routes.
   */
  function updateRouteDropTarget(drag, ev, threshold = DEFAULT_DRAG_THRESHOLD) {
    if (typeof host.callbacks.onRouteNoteOnLink !== "function"
        || !drag || drag.type !== "card" || drag.readOnly || drag.ids.length !== 1
        || drag.moved <= threshold) {
      setRouteDropTarget(null);
      return;
    }
    const noteId = drag.id;
    const note = host.notes.find(item => item._id === noteId);
    // Secret/vault notes and hidden links are outside the shared route transaction; never offer
    // an operation the active GM would silently reject.
    if (!note) {
      setRouteDropTarget(null);
      return;
    }
    const box = host._cardBox(noteId);
    const center = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
    const radius = ROUTE_DROP_RADIUS / host.view.k;
    let best = null;
    for (const [linkId, thread] of host.threads) {
      const link = host.linksById.get(linkId);
      if (!link || !thread.hit) continue;
      if (link.sourceId === noteId || link.targetId === noteId) continue;
      if ((link.routeAnchors ?? []).some(entry => entry?.noteId === noteId)) continue;
      const hitPath = thread.hit.getAttribute("d");
      if (thread.hitTokensPath !== hitPath) {
        thread.hitTokensPath = hitPath;
        thread.hitTokens = threadPathTokens(hitPath);
      }
      const distance = distanceToThreadTokens(thread.hitTokens, center);
      if (!Number.isFinite(distance) || distance > radius) continue;
      if (!best || distance < best.distance) best = { linkId, distance };
    }
    host.routeDragNoteId = noteId;
    setRouteDropTarget(best?.linkId ?? null);
  }

  /**
   * Screen-space mode chooser, built only after a card drop. It overlays the canvas without
   * changing layout; both choices stay visible and disabled modes carry their explanation.
   */
  function openRouteChooser({ linkId, noteId, clientX, clientY }) {
    const link = host.linksById.get(linkId);
    const note = host.notes.find(item => item._id === noteId);
    if (!link || !note) {
      clearRouteDrop();
      return;
    }
    if (host.routeChooser) closeRouteChooser({ keepDrop: true });
    const availability = routeAvailability(note, link);
    const index = Array.isArray(link.routeAnchors) ? link.routeAnchors.length : 0;
    host.routeChooserTarget = { linkId, noteId };
    const active = host.root.ownerDocument.activeElement;
    host.routeChooserReturnFocus = active && active !== host.root.ownerDocument.body ? active : null;
    const el = document.createElement("div");
    el.className = "jn-route-chooser";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-label", t("JN.Route.Title"));
    const reason = (key, id) => key
      ? `<small class="jn-route-reason" id="${id}">${t(key)}</small>` : "";
    el.innerHTML = `
      <div class="jn-route-heading">${t("JN.Route.Title")}</div>
      <button type="button" class="jn-route-choice jn-route-through${availability.routeDisabled ? " disabled" : ""}"
        ${availability.routeDisabled ? "disabled" : ""}${availability.routeReason ? ` aria-describedby="jn-route-route-reason"` : ""}>
        <i class="fa-solid fa-route" aria-hidden="true"></i>
        <span><b>${t("JN.Route.RouteThrough")}</b>${reason(availability.routeReason, "jn-route-route-reason")}</span>
      </button>
      <button type="button" class="jn-route-choice jn-route-split${availability.splitDisabled ? " disabled" : ""}"
        ${availability.splitDisabled ? "disabled" : ""}${availability.splitReason ? ` aria-describedby="jn-route-split-reason"` : ""}>
        <i class="fa-solid fa-code-branch" aria-hidden="true"></i>
        <span><b>${t("JN.Route.Split")}</b>${reason(availability.splitReason, "jn-route-split-reason")}</span>
      </button>
      <button type="button" class="jn-route-cancel">${t("JN.Route.Cancel")}</button>
    `;
    host.root.appendChild(el);
    host.routeChooser = el;

    // Position in screen space, clamped like the context menu so it never leaves the canvas.
    const rootRect = host.root.getBoundingClientRect();
    let left = clientX - rootRect.left;
    let top = clientY - rootRect.top;
    const crop = el.getBoundingClientRect();
    left = Math.max(6, Math.min(left, rootRect.width - crop.width - 6));
    top = Math.max(6, Math.min(top, rootRect.height - crop.height - 6));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;

    const chooseRoute = () => {
      if (host.routeChooser !== el || availability.routeDisabled) return;
      // No optimistic toast: JournalApp shows JN.Route.Routed only after the GM acknowledges the
      // write. A rejected route therefore never claims success.
      host.callbacks.onRouteNoteOnLink?.(link.sourceId, link.id, noteId, "route", index, undefined);
      closeRouteChooser({ restoreFocus: true });
    };
    const chooseSplit = () => {
      if (host.routeChooser !== el || availability.splitDisabled) return;
      const undoId = foundry.utils.randomID();
      host.callbacks.onRouteNoteOnLink?.(link.sourceId, link.id, noteId, "split", index, undoId);
      closeRouteChooser({ restoreFocus: true });
    };
    el.querySelector(".jn-route-through").addEventListener("click", chooseRoute);
    el.querySelector(".jn-route-split").addEventListener("click", chooseSplit);
    el.querySelector(".jn-route-cancel").addEventListener("click", () => {
      closeRouteChooser({ restoreFocus: true });
    });
    // A real focus trap: Tab and Shift+Tab cycle only through the enabled choices, never escaping
    // to the rest of the Foundry UI while the modal chooser is open.
    el.addEventListener("keydown", event => {
      if (event.key !== "Tab") return;
      event.preventDefault();
      event.stopPropagation();
      const items = [...el.querySelectorAll("button:not([disabled])")];
      if (!items.length) return;
      const current = items.indexOf(host.root.ownerDocument.activeElement);
      const next = current < 0
        ? (event.shiftKey ? items.length - 1 : 0)
        : (current + (event.shiftKey ? -1 : 1) + items.length) % items.length;
      items[next].focus({ preventScroll: true });
    });
    const focusables = [...el.querySelectorAll("button:not([disabled])")];
    (focusables[0] ?? el.querySelector(".jn-route-cancel")).focus({ preventScroll: true });

    host.routeChooserDismiss = ev => {
      if (host.routeChooser !== el || el.contains(ev.target)) return;
      closeRouteChooser({ restoreFocus: true });
    };
    host.root.ownerDocument.addEventListener("pointerdown", host.routeChooserDismiss, true);
  }

  function closeRouteChooser({ restoreFocus = false, keepDrop = false } = {}) {
    if (host.routeChooserDismiss) {
      host.root.ownerDocument.removeEventListener("pointerdown", host.routeChooserDismiss, true);
      host.routeChooserDismiss = null;
    }
    const chooser = host.routeChooser;
    const returnFocus = host.routeChooserReturnFocus;
    host.routeChooser = null;
    host.routeChooserTarget = null;
    host.routeChooserReturnFocus = null;
    chooser?.remove();
    if (!keepDrop) clearRouteDrop();
    if (restoreFocus) {
      if (returnFocus?.isConnected && typeof returnFocus.focus === "function") {
        returnFocus.focus({ preventScroll: true });
      } else {
        host.root.focus({ preventScroll: true });
      }
    }
  }

  return {
    routeWorldPoints, routeAvailability, setRouteDropTarget, clearRouteDrop, clearRoutePreview,
    updateRoutePreview, updateRouteDropTarget, openRouteChooser, closeRouteChooser,
    threadPathTokens, distanceToThreadPath, distanceToThreadTokens
  };
}
