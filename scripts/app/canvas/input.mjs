/**
 * Canvas pointer/input controller.
 *
 * Owns the canvas input surface: pan, card/label/link drag, resize, box selection, pin
 * placement/connection/move, pin-only selection and group drag, link-tool placement and hit
 * testing, double-click/context-menu gestures, wheel style/zoom, the board menu, the draw
 * preview, edge-pan/capture lifecycle and every cancel path. The public pin/link tool toggles
 * stay on the JournalCanvas façade and delegate here; gesture bodies and helpers live here.
 *
 * It reads and writes the host's public canvas state (root, world, svg, view, layout, notes,
 * cardEls, labelEls, linksById, threads, cardSizes, linkPlacement, pinTool, pinInteraction,
 * pinDrag, previewPath/previewPin, wheelEdit/wheelHint, selection flags, callbacks, the
 * controller instances, etc.) and calls documented host seams:
 *
 *   host.isNoteLocked(noteId)             lease lookup for gestures
 *   host._cardBox(id) / host._boxMap()    measured card geometry
 *   host._warnReadOnly() / _warnLocked()  read-only and lock prompts
 *   host._requestEdit(id, point)          card double-click editor request
 *   host._syncFloatingToolbar()           inspector/selection bar refresh
 *   host._anchorAttachment(...)           persisted link endpoint attachment
 *   host._anchorWorldAttachment(...)      world anchor point for link previews
 *   host._cardAnchor(...)                 persisted anchor projection
 */
import { updateAmberThreads } from "../../appearance/render/amber-art.mjs";
import {
  MAX_THREAD_PINS, THREAD_PIN_RADIUS, cardEdgeAt, cardPointAnchor, moveThreadPin,
  threadAttachment, validThreadPin
} from "../../card-ports.mjs";
import {
  MAIN_ANCHOR_ID, anchorWorld, cardNormalizedPoint, isMainAnchor,
  minorOnEdge, nearestAnchor, nearestMinorAnchor, validAnchorId
} from "../../anchors.mjs";
import { pinRef } from "../../board-pins.mjs";
import { pinnedThreadPath, threadLayerSpecs, THREAD_SPRING_ANIMATION } from "../../link-thread.mjs";
import { threadClasses, threadStrokes, threadStyle, updateThreadTails } from "../../thread-render.mjs";
import { penCreateFields, updatePenStyle, wheelAdjust, wheelSteps } from "../../link-pen.mjs";
import { t } from "../../i18n.mjs";
import { boardForPoint, layoutMotionPlacementValid, layoutMotionRejectionReason, planLayoutMotion } from "../../visual-boards.mjs";
import { beginLayoutMotionPreview, reconcileLayoutMotion, setMotionInvalidCards } from './motion-preview.mjs';
import { notifyMotionRejection } from './motion-notices.mjs';
import { resolveAttachment, resolveLinkCosmetics } from "../../presentation.mjs";
import { resolveAuthorColor, gameUserColor } from "../../author-colors.mjs";
import { stampUrl } from "../../stamps.mjs";
import { clampManualSizing } from "../../sizing/measure.mjs";
import { PIN_SCREEN_HIT_RADIUS, PIN_WORLD_SIZE } from "./pins.mjs";
import {layerLabel} from '../../card-layers.mjs';

const DRAG_THRESHOLD = 5;
// Empty-canvas double click creates a note. Keep this tighter than the OS double-click
// setting so two casual board clicks do not make notes by accident; the native dblclick
// handler applies the same window below.
export const BOARD_DOUBLE_CLICK_MS = 250;
// A passing pointer must dwell on a note before its crossing threads fade out. This keeps a
// fast fly-over from flashing every thread that happens to pass under the cursor.
export const NOTE_HOVER_DELAY_MS = 250;
// A pin pick-up and move is a double press, so the browser also emits a native dblclick at the
// release point. That point can look like empty canvas once the pin has moved or been hidden.
// Board menus are ignored for a short window after any pin gesture.
const BOARD_MENU_PIN_GRACE_MS = 500;
const PATCH_NOTES_SELECTOR = ".jn-patch-notes, .jn-patch-notes-button";
// Screen-level UI that must keep its own pointer/click/keyboard behaviour. `.jn-note-editor`
// contains the whole in-place editor (toolbar, source, menus, hint), so one ancestor check
// protects every editor control from card selection, dragging and pointer capture.
const PROTECTED_UI_SELECTOR = [
  ".jn-right-inspector",
  ".jn-note-editor",
  ".jn-note-controls",
  ".jn-note-popover",
  ".jn-source",
  ".jn-recovery",
  ".jn-history-overlay",
  ".jn-history-dialog",
  ".jn-image-dialog",
  ".jn-floating-toolbar",
  ".jn-floating-popover",
  ".jn-pin-popover",
  ".jn-selection-bar",
  ".jn-board-name",
  ".jn-board-map",
  ".jn-lock-unlock"
].join(", ");

function isProtectedUiTarget(target) {
  return !!target?.closest?.(PROTECTED_UI_SELECTOR);
}

// Right-drag pans the camera over canvas objects (notes, pins, boards, links) even when an
// inner element stops its own pointerdown events. Real controls and text-entry surfaces keep
// their native right-click behavior.
const RIGHT_PAN_BLOCKED_SELECTOR = [
  ".jn-right-inspector", ".jn-note-editor", ".jn-note-controls", ".jn-note-popover",
  ".jn-source", ".jn-recovery", ".jn-history-overlay", ".jn-history-dialog",
  ".jn-image-dialog", ".jn-floating-toolbar", ".jn-floating-popover", ".jn-pin-popover",
  ".jn-selection-bar", ".jn-board-map", ".jn-lock-unlock", ".jn-route-chooser",
  ".jn-transfer-popover", PATCH_NOTES_SELECTOR
].join(", ");
const RIGHT_PAN_TEXT_SELECTOR = [
  "input:not([type='checkbox']):not([type='radio']):not([type='range']):not([type='button'])",
  "textarea", "select", "[contenteditable]:not([contenteditable='false'])"
].join(", ");

function isRightPanBlocked(target) {
  return !!target?.closest?.(`${RIGHT_PAN_BLOCKED_SELECTOR}, ${RIGHT_PAN_TEXT_SELECTOR}`);
}

export function cardAtPointer(host, ev) {
  // An attachment pin lives in `.jn-pin-layer`, outside its card, so DOM ancestry can never
  // find the owning card. Its dataset is the authoritative note identity.
  const pin = ev.target.closest?.(".jn-pin[data-anchor-id]");
  const pinCard = pin?.dataset.noteId ? host.cardEls.get(pin.dataset.noteId) : null;
  if (pinCard && host.world.contains(pinCard)) return pinCard;
  return ev.target.closest?.(".jn-card") ?? host.root.ownerDocument.elementsFromPoint?.(ev.clientX, ev.clientY)
    .map(element => element.closest(".jn-card")).find(element => element && host.world.contains(element)) ?? null;
}

export function createInputController(host) {
  // Pointer fallback and the browser's native dblclick describe one physical gesture.
  // Keep the accepted gesture until its native tail arrives, including while a new
  // note is still waiting for its document/layout acknowledgement.
  let completedBoardGesture = null;
  let pointerPressCount = 0;
  let drag = null;
  let lastPointerId = null;
  let hoverIntentTimer = null;
  let hoverIntentView = null;
  let hoverIntentNoteId = null;
  let suspendedFadeOwner = null;

  function finishPanGesture() {
    host._settlePanBackground?.();
    host.callbacks.onPanEnd?.();
  }

  function hoverPinFromEvent(ev, { hitTest = true } = {}) {
    if (!ev) return null;
    const pointedPin = (hitTest
      ? host.root.ownerDocument.elementFromPoint?.(ev.clientX, ev.clientY)
        ?.closest?.("[data-pin-ref]")
      : null)
      ?? ev.target?.closest?.("[data-pin-ref]")
      ?? null;
    if (!pointedPin || !host.root.contains?.(pointedPin)) return null;
    return pointedPin;
  }

  function suppressesHoverHitTest(type) {
    return type === "pan" || type === "resize" || type === "card" || type === "pin-selection";
  }

  /** Suspend only hover/focus fade for the cards this gesture actively moves. */
  function suspendMovedCardsFade(owner, ids) {
    if (!owner) return false;
    const list = [...(ids ?? [])];
    if (!list.length) return false;
    if (suspendedFadeOwner && suspendedFadeOwner !== owner) {
      host.links.setFadeMaskSuspended?.([], { sync: false });
    }
    suspendedFadeOwner = owner;
    return host.links.setFadeMaskSuspended?.(list, { sync: true }) === true;
  }

  /** Restore mask state immediately; callers flush synchronous geometry unless sync is requested. */
  function restoreMovedCardsFade(owner = null, { sync = false } = {}) {
    if (!suspendedFadeOwner) return false;
    if (owner && suspendedFadeOwner !== owner) return false;
    suspendedFadeOwner = null;
    return host.links.setFadeMaskSuspended?.([], { sync }) === true;
  }

  function restoreHoverAfterGesture(gesture, point = null) {
    if (!gesture || !suppressesHoverHitTest(gesture.type)) return;
    const pin = point ? hoverPinFromEvent(point) : null;
    host.hoverPinRef = pin?.dataset.pinRef ?? null;
  }

  function cancelResizeFrame(state) {
    if (!state || state.frame === null || state.frame === undefined) return false;
    state.frameToken = (state.frameToken ?? 0) + 1;
    const frame = state.frame;
    state.frame = null;
    const cancel = state.cancelFrame;
    state.cancelFrame = null;
    try { cancel?.(frame); } catch { /* best effort frame cancellation */ }
    return true;
  }

  /** One read/write pass for the previewed card; keeps its real content height for the pin origin. */
  function measureResizePreview(state) {
    const el = host.cardEls.get(state.id);
    const card = host.layout.cards?.[state.id];
    if (!el || !card) return false;
    const width = el.offsetWidth || state.width || state.ow;
    const height = el.offsetHeight || state.minHeight || state.oh;
    host.sizing.positionCard(el, card, width, height, card.rotation);
    if (el.isConnected) {
      host.cardSizes.set(state.id, { w: width, h: height });
      host.unmeasuredCards.delete(state.id);
    } else {
      host.cardSizes.delete(state.id);
    }
    host.boxMapCache = null;
    return true;
  }

  function scheduleResizePreview(state) {
    if (state.frame !== null && state.frame !== undefined) return;
    const win = host.root.ownerDocument.defaultView;
    const request = win?.requestAnimationFrame?.bind(win);
    if (typeof request !== "function") {
      measureResizePreview(state);
      return;
    }
    const cancel = win.cancelAnimationFrame?.bind(win);
    const token = (state.frameToken ?? 0) + 1;
    state.frameToken = token;
    const handle = request(() => {
      if (state.frameToken !== token) return;
      state.frameToken += 1;
      state.frame = null;
      state.cancelFrame = null;
      if (drag !== state) return;
      measureResizePreview(state);
    });
    if (state.frameToken === token) {
      state.frame = handle;
      state.cancelFrame = typeof cancel === "function" ? cancel : null;
    }
  }

  function flushResizePreview(state = drag) {
    if (!state || state.type !== "resize") return false;
    if (!cancelResizeFrame(state)) return false;
    return measureResizePreview(state);
  }
  function clearHoverTimer() {
    if (hoverIntentTimer === null) return;
    hoverIntentView?.clearTimeout?.(hoverIntentTimer);
    hoverIntentTimer = null;
    hoverIntentView = null;
  }
  function cancelHoverIntent() {
    clearHoverTimer();
    hoverIntentNoteId = null;
  }
  function rememberBoardGesture(ev) {
    completedBoardGesture = { at: Date.now(), x: ev.clientX, y: ev.clientY, press: pointerPressCount };
  }
  function consumesNativeTail(ev) {
    const gesture = completedBoardGesture;
    if (!gesture) return false;
    completedBoardGesture = null;
    return pointerPressCount <= gesture.press+1 && Date.now()-gesture.at < 750
      && Math.hypot(ev.clientX-gesture.x,ev.clientY-gesture.y) <= 8;
  }
  /**
   * The draw preview is a real thread in the pen's look (material, thickness, dye, hang, ends),
   * so what you see while dragging is what the link will be.
   */
  function startLinkPreview() {
    // Never orphan a previous preview (for example a link-tool preview replaced by a pin drag).
    endLinkPreview();
    host.previewPath = document.createElementNS("http://www.w3.org/2000/svg", "g");
    host.previewGeometry = null;
    host.previewCanonical = null;
    restylePreview();
    host.svg.appendChild(host.previewPath);
  }

  function restylePreview() {
    const group = host.previewPath;
    if (!group) return;
    const style = host.inspector.getPen().current;
    const canonical = host.inspector.resolvePenAppearance(style);
    if (canonical) {
      host.previewCanonical = canonical;
      group.setAttribute("class", "jn-link-preview");
      group.removeAttribute("style");
      const geometry = host.previewGeometry;
      if (!geometry) { group.replaceChildren(); return; }
      paintPreview(geometry.start, geometry.end, geometry.pins, true);
      return;
    }
    host.previewCanonical = null;
    const cosmetics = resolveLinkCosmetics(style);
    const specs = threadLayerSpecs(cosmetics.material, cosmetics.thickness);
    const previewColor = resolveAuthorColor({
      creatorId: globalThis.game?.user?.id ?? "",
      colorFor: gameUserColor,
      muted: true
    }).color;
    group.setAttribute("class", `jn-link-preview ${threadClasses({ color: style.color, cosmetics })}`);
    group.setAttribute("style", threadStyle(specs, previewColor));
    const geometry = host.previewGeometry;
    if (!geometry) { group.replaceChildren(); return; }
    paintPreview(geometry.start, geometry.end, geometry.pins, true);
  }

  /** Re-skins a live preview after the pen changed (wheel shortcut, right-panel edit). */
  function refreshLinkPreviewStyle() {
    if (host.previewPath) restylePreview();
  }

  /** Moves the preview thread; markup is rebuilt only when the pen's look changed. */
  function paintPreview(start, end, pins = [], rebuild = false) {
    const group = host.previewPath;
    if (!group) return;
    const style = host.inspector.getPen().current;
    const cosmetics = resolveLinkCosmetics(style);
    const canonical = host.previewCanonical ?? host.inspector.resolvePenAppearance(style);
    const slack = canonical && Number.isFinite(Number(canonical.hang))
      ? Number(canonical.hang) : cosmetics.slack;
    const { path: d, start: aimedStart, end: aimedEnd } = pinnedThreadPath(
      { ...start, nx: start.nx ?? 0, ny: start.ny ?? 0 }, { ...end, nx: end.nx ?? 0, ny: end.ny ?? 0 },
      pins, null, slack);
    host.previewGeometry = { start, end, pins };
    if (canonical) {
      host.previewCanonical = canonical;
      if (rebuild || !group.querySelector(".jn-ap-link")) {
        const fragment = host.inspector.renderCanonicalLink(canonical, d, aimedStart, aimedEnd);
        if (fragment) {
          group.replaceChildren(fragment);
          return;
        }
      } else {
        group.querySelectorAll(".jn-ap-link-layer, .jn-ap-link-accent-layer")
          .forEach(layer => layer.setAttribute("d", d));
        updateThreadTails([...group.querySelectorAll(".jn-ap-link-tail")], aimedStart, aimedEnd);
        updateAmberThreads(group, d);
        return;
      }
    }
    if (rebuild || !group.firstElementChild) {
      group.innerHTML = threadStrokes({ d, cosmetics, start: aimedStart, end: aimedEnd });
      return;
    }
    group.querySelectorAll(".jn-thread-layer").forEach(line => line.setAttribute("d", d));
    updateThreadTails([...group.querySelectorAll(".jn-thread-tail")], aimedStart, aimedEnd);
  }

  function endLinkPreview() {
    host.previewPath?.remove();
    host.previewPath = null;
    host.previewGeometry = null;
    host.previewPin?.remove();
    host.previewPin = null;
  }


  function closeContextMenu() {
    return host.contextMenuController.close();
  }

  // --- Wheel style shortcuts ------------------------------------------------------------------

  /** Drawn pen, or the selected thread with Ctrl/Alt anywhere on the canvas. */
  function wheelStyleTarget(ev) {
    if (host.readOnly) return null;
    if (host.pinInteraction?.mode === "thread") return "pen";
    if ((ev.ctrlKey || ev.altKey) && host.selectedLinkId && host.linksById.has(host.selectedLinkId)) return "link";
    return null;
  }

  function wheelStyle(ev, scope) {
    const steps = wheelSteps(ev);
    if (!steps) return;
    const options = { alt: ev.altKey, steps };
    if (scope === "pen") {
      const pen = host.inspector.getPen();
      const fields = wheelAdjust(pen.current, options);
      host.inspector.setPen(updatePenStyle(pen, fields));
      showWheelHint(ev, fields);
      return;
    }
    const link = host.linksById.get(host.selectedLinkId);
    if (!link) return;
    const now = Date.now();
    let edit = host.wheelEdit;
    const canonical = host.inspector.resolveLinkAppearance(host.inspector.linkAppearanceContext(link));
    const canonicalMode = Boolean(canonical && typeof host.callbacks?.onUpdateLinkAppearance === "function");
    // A burst of notches is one edit: it keeps a running value (the document round trip lags)
    // and is written at most every 120 ms, plus once more when the burst ends.
    if (!edit || edit.id !== link.id || now - edit.touched > 600) {
      edit = host.wheelEdit = canonicalMode
        ? {
            id: link.id, canonical: true, values: host.inspector.canonicalValues(canonical),
            pending: {}, last: 0, timer: null, touched: now
          }
        : {
            id: link.id, canonical: false, values: { ...resolveLinkCosmetics(link) },
            pending: {}, last: 0, timer: null, touched: now
          };
    }
    const fields = canonicalMode
      ? wheelAdjust({ thickness: edit.values.thickness, slack: edit.values.hang }, options)
      : wheelAdjust(edit.values, options);
    const mapped = canonicalMode
      ? (fields.slack !== undefined ? { hang: fields.slack } : { thickness: fields.thickness })
      : fields;
    Object.assign(edit.values, mapped);
    Object.assign(edit.pending, mapped);
    edit.touched = now;
    showWheelHint(ev, fields);
    const flush = () => {
      edit.timer = null;
      if (!Object.keys(edit.pending).length) return;
      const pending = edit.pending;
      edit.pending = {};
      edit.last = Date.now();
      const current = host.linksById.get(edit.id);
      if (!current) return;
      if (edit.canonical) {
        host.inspector.updateCanonicalLink(current, edit.values, {});
      } else if (current.boardPinLink) {
        host.callbacks.onBoardPinAction?.({ type: "updateLink", linkId: current.id, fields: pending });
      } else {
        host.callbacks.onUpdateLink?.(current.sourceId, current.id, pending);
      }
    };
    if (now - edit.last >= 120) flush();
    else if (edit.timer === null) {
      edit.timer = host.root.ownerDocument.defaultView.setTimeout(flush, 120 - (now - edit.last));
    }
  }

  /** A small readout beside the cursor so a wheel adjustment is never blind. */
  function showWheelHint(ev, fields) {
    const win = host.root.ownerDocument.defaultView;
    let hint = host.wheelHint;
    if (!hint?.isConnected) {
      hint = host.wheelHint = host.root.ownerDocument.createElement("div");
      hint.className = "jn-wheel-hint";
      hint.setAttribute("role", "status");
      host.root.append(hint);
    }
    hint.textContent = "layer" in fields ? `${t('JN.Note.Layer')} ${layerLabel(fields.layer)}` : "slack" in fields
      ? `${t("JN.Link.Slack")} ${Math.round(fields.slack * 100)}%`
      : `${t("JN.Link.Thickness")} ${fields.thickness.toFixed(1)} px`;
    const bounds = host.root.getBoundingClientRect();
    hint.style.left = `${ev.clientX - bounds.left + 16}px`;
    hint.style.top = `${ev.clientY - bounds.top + 16}px`;
    hint.hidden = false;
    win.clearTimeout(host.wheelHintTimer);
    host.wheelHintTimer = win.setTimeout(() => { hint.hidden = true; }, 800);
  }

  // --- Edge pan -------------------------------------------------------------------------------
  // The viewport controller owns the loop. Call sites below use host.viewport.startEdgePan()
  // and host.viewport.stopEdgePan().

  function togglePinTool() {
    host.visualBoards?.deactivate();
    if (host.readOnly) return host._warnReadOnly();
    host.cancelNotePlacement?.();
    // Placement and Pins-only selection have explicit precedence: arming placement ends it.
    leavePinsSelectionMode();
    host.pinTool = !host.pinTool;
    host.root.classList.toggle("jn-placing-pin", host.pinTool);
    host.callbacks.onPinToolChange?.(host.pinTool);
    if (!host.pinTool) cancelPinInteraction();
    else host.root.focus({ preventScroll: true });
    // With the tool armed and nothing selected the right panel edits the pen.
    host._syncFloatingToolbar();
  }

  function deactivatePinTool() {
    if (host.pinTool) togglePinTool();
  }

  function releasePointerCaptureFor(ev) {
    try {
      if (ev && host.root.hasPointerCapture?.(ev.pointerId)) {
        host.root.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // Synthetic/unsupported pointer ids are best-effort.
    }
  }

  /**
   * Secondary click backs out one step for the pin tool: first an unfinished pin thread, then
   * the armed tool itself. It never emits a pin/link/board action or opens a menu.
   */
  function cancelPinToolFromSecondary(ev = null) {
    if (host.pinInteraction) {
      cancelPinInteraction();
      releasePointerCaptureFor(ev);
      return true;
    }
    if (!host.pinTool) return false;
    cancelPinInteraction();
    releasePointerCaptureFor(ev);
    host.pinTool = false;
    host.root.classList.remove("jn-placing-pin");
    host.callbacks.onPinToolChange?.(false);
    host._syncFloatingToolbar();
    return true;
  }

  /** A right-click (not a right-drag) backs out one step, dropping an unfinished thread first. */
  function backOutFromSecondaryClick(ev = null) {
    if (host.pinInteraction) {
      cancelPinInteraction();
      releasePointerCaptureFor(ev);
      return true;
    }
    if (host.linkPlacement) {
      if (cancelLinkThread()) return true;
      cancelLinkTool();
      return true;
    }
    if (host.notePlacement) {
      host.cancelNotePlacement?.();
      return true;
    }
    if (host.pinTool) {
      cancelPinToolFromSecondary(ev);
      return true;
    }
    if (host.visualBoards?.armed) {
      host.visualBoards.deactivate();
      return true;
    }
    if (host.callbacks.onSecondaryBackOut?.() === true) return true;
    return false;
  }


  function hitCanvas(ev) {
    const layers = host.root.ownerDocument.elementsFromPoint?.(ev.clientX, ev.clientY) ?? [ev.target];
    const elements = [...layers, ev.target].filter(element => host.root.contains(element));
    const pin = elements.find(element => element.closest?.("[data-pin-ref]"))?.closest("[data-pin-ref]");
    if (pin) return { ref: pin.dataset.pinRef, noteId: pin.dataset.noteId ?? "", directPin: true };
    const card = elements.find(element => element.closest?.(".jn-card"))?.closest(".jn-card");
    if (!card) {
      const world = host.viewport.toWorld(ev.clientX, ev.clientY);
      for (const [id] of [...host.cardEls].reverse()) {
        const box = host._cardBox(id);
        const angle = -(box.rotation ?? 0) * Math.PI / 180;
        const dx = world.x - box.x - box.w / 2, dy = world.y - box.y - box.h / 2;
        const x = dx * Math.cos(angle) - dy * Math.sin(angle);
        const y = dx * Math.sin(angle) + dy * Math.cos(angle);
        if (Math.abs(x) <= box.w / 2 && Math.abs(y) <= box.h / 2)
          return { ref: pinRef(id), noteId: id, directPin: false };
      }
    }
    return { ref: card ? pinRef(card.dataset.id) : null, noteId: card?.dataset.id ?? "", directPin: false };
  }

  /** Records time of any pin press/move/release so the board menu cannot open at its release point. */
  function markPinGesture() {
    host.lastPinGestureAt = Date.now();
  }

  /**
   * A board menu is only for a double click that starts and ends on empty canvas. The press
   * sequence is filtered before this call; here the release point must contain no pin, card,
   * label, or link, and no pin gesture may have just occurred.
   */
  function boardMenuAllowed(ev, layers = null) {
    if (host.readOnly || host.pinTool || host.notePlacement || host.linkPlacement) return false;
    if (Date.now() - host.lastPinGestureAt < BOARD_MENU_PIN_GRACE_MS) return false;
    const elements = layers
      ?? host.root.ownerDocument.elementsFromPoint?.(ev.clientX, ev.clientY)
      ?? [ev.target];
    const blocked = selector => ev.target.closest?.(selector)
      || elements.some(element => element.closest?.(selector));
    if (blocked("[data-pin-ref], [data-stamp-label-id], .jn-label, .jn-link-hit, .jn-pin-link-hit")) return false;
    return !hitCanvas(ev).noteId;
  }

  /** Empty-canvas double click opens the same anchored Blank/Document/Profile menu as + Note. */
  function openBoardMenu(ev, layers = null) {
    if (!boardMenuAllowed(ev, layers)) return false;
    if (ev.type === 'pointerup') rememberBoardGesture(ev);
    ev.preventDefault?.();
    const point = host.viewport.toWorld(ev.clientX, ev.clientY);
    // The click point is the main-pin world point. The creation controller derives the card
    // top-left from the chosen type's first layout size, so the pin lands under the cursor.
    host.callbacks.onCreateNoteAt?.(point.x, point.y, {
      clientX: ev.clientX,
      clientY: ev.clientY
    });
    return true;
  }

  function restorePinPreviewState() {
    const active = host.pinInteraction?.ghost ? host.pinInteraction : null;
    const pending = host.pendingPinDrop;
    if (active) {
      // The live drag owns its override while its ghost exists.
    } else if (pending?.override) {
      host.pinOverride = pending.override;
    } else {
      host.pinOverride = null;
    }
    const hidden = new Set();
    if (active?.sourceRef) hidden.add(active.sourceRef);
    if (pending?.ref) hidden.add(pending.ref);
    for (const pin of host.root.querySelectorAll("[data-pin-ref]")) {
      pin.style.visibility = hidden.has(pin.dataset.pinRef) ? "hidden" : "";
    }
  }

  function clearPendingPinDrop() {
    const pending = host.pendingPinDrop;
    if (!pending) return;
    pending.ghost?.remove();
    host.pendingPinDrop = null;
    restorePinPreviewState();
  }

  let mergeHighlight = null;
  let mergeHint = null;

  function showPinMerge(target) {
    if (mergeHighlight !== target) {
      mergeHighlight?.classList.remove("jn-pin-merge-target", "jn-pin-snap");
      target?.classList.add("jn-pin-merge-target", "jn-pin-snap");
      mergeHighlight = target;
    }
    if (!mergeHint && target) {
      mergeHint = host.root.ownerDocument.createElement("div");
      mergeHint.className = "jn-link-placement-hint jn-pin-merge-hint";
      mergeHint.setAttribute("role", "status");
      mergeHint.textContent = t("JN.Pin.MergeHint");
      host.root.append(mergeHint);
    }
    if (mergeHint) mergeHint.hidden = !target;
  }

  function pinMergeTarget(gesture, source, ev) {
    if (host.readOnly || gesture.locked || gesture.refs?.length > 1
        || (source.startsWith("p:") && host.layout.pins?.[source.slice(2)]?.isDefault)
        || !host.callbacks.onBoardPinAction || host.isNoteLocked(host.pins.ownerNoteId(source))) return null;
    // Keep snap targets anchored to their pre-drag positions. Moving an attached pin previews
    // moving its owner too, which would otherwise pull nearby pins away from the pointer.
    gesture.mergePositions ??= new Map([...host.pinLayer.querySelectorAll("[data-pin-ref]")]
      .map(pin => [pin.dataset.pinRef, host.pins.point(pin.dataset.pinRef)]));
    const at = host.viewport.toWorld(ev.clientX, ev.clientY);
    let radius = Math.max(PIN_SCREEN_HIT_RADIUS + 3, PIN_WORLD_SIZE * host.view.k / 2) / host.view.k;
    let nearest = null;
    for (const pin of host.pinLayer.querySelectorAll("[data-pin-ref]")) {
      const ref = pin.dataset.pinRef;
      const position = gesture.mergePositions.get(ref);
      if (!position || ref === source || pin.classList.contains('jn-pin-occluded') || pin.classList.contains('jn-moving-pin')) continue;
      const distance = Math.hypot(at.x - position.x, at.y - position.y);
      if (distance <= radius) {
        nearest = pin;
        radius = distance;
      }
    }
    const target = nearest?.dataset.pinRef;
    if (!target || host.isNoteLocked(host.pins.ownerNoteId(target))) return null;
    return nearest;
  }

  function previewPinMerge(gesture, source, ev) {
    const target = pinMergeTarget(gesture, source, ev);
    gesture.mergeTargetRef = target?.dataset.pinRef ?? null;
    return target;
  }

  function confirmedPinMerge(gesture, source, ev) {
    if (ev.type !== "pointerup" || gesture.moved <= DRAG_THRESHOLD) return null;
    const target = pinMergeTarget(gesture, source, ev);
    return target ?? null;
  }

  function mergePin(source, target) {
    return host.callbacks.onBoardPinAction({
      type: "merge", source, target: target.dataset.pinRef, undoId: foundry.utils.randomID()
    });
  }

  function cancelPinInteraction({ pending = false } = {}) {
    showPinMerge(null);
    if (!host.pinInteraction) return;
    const groupDrag = host.pinInteraction.groupDrag;
    restoreMovedCardsFade(groupDrag, { sync: false });
    host.pins.cancelDragFrame();
    host.viewport.stopEdgePan();
    const ghost = host.pinInteraction.ghost;
    host.pinInteraction = null;
    if (groupDrag) setMotionInvalidCards(host, [...groupDrag.origins.keys()], false);
    // `pending` is only a hand-off from finishPinMove: keep the one ghost the newly
    // installed pending drop owns; every cancellation still removes its own ghost.
    const keepGhost = pending && ghost && host.pendingPinDrop?.ghost === ghost;
    endLinkPreview();
    if (!keepGhost) ghost?.remove();
    restorePinPreviewState();
    host.links.flushLinkDraw();
  }

  function updatePinInteraction(ev) {
    const state = host.pinInteraction;
    if (!state) return;
    // A pin drag runs while the root transform is fixed. Cache its viewport rect once so a
    // pointermove never forces a fresh layout just to convert client to world coordinates.
    state.rect ??= host.root.getBoundingClientRect();
    const point = host.viewport.toWorld(ev.clientX, ev.clientY, state.rect);
    if (state.press?.canMerge && state.press.moved > DRAG_THRESHOLD) {
      const merge = previewPinMerge(state.press, state.sourceRef, ev);
      if (merge && state.groupDrag && !mergeHighlight) host.pins.restoreGroupDrag(state.groupDrag);
      showPinMerge(merge);
      if (merge && state.groupDrag) return;
    }
    if (state.mode === "move-owner") {
      const drag = state.groupDrag;
      if (!drag) return;
      drag.moved = Math.max(drag.moved, Math.abs(ev.clientX - drag.sx) + Math.abs(ev.clientY - drag.sy));
      if (!drag.locked && drag.moved > DRAG_THRESHOLD) {
        suspendMovedCardsFade(drag, drag.origins?.keys?.());
      }
      host.pins.previewGroupDrag(drag, ev);
      return;
    }
    if (state.mode === "thread") {
      const start = host.pins.point(state.sourceRef);
      if (start && host.previewPath) paintPreview({ ...start, nx: 0, ny: 0 }, { ...point, nx: 0, ny: 0 });
    } else {
      host.pinOverride = { ref: state.sourceRef, point: { ...point, nx: 0, ny: 0, movable: true } };
      for (const pin of host.root.querySelectorAll("[data-pin-ref]")) {
        if (pin.dataset.pinRef !== state.sourceRef) continue;
        pin.style.visibility = "hidden";
        state.pinEl = pin;
      }
      if (!state.ghost) {
        const ghost = host.pins.createDragGhost(state.sourceRef);
        host.pinLayer.append(ghost);
        state.ghost = ghost;
      }
      // The ghost follows the pointer immediately. A composited transform avoids a layout pass
      // on every pointermove; connected geometry catches up in the next animation frame without
      // rebuilding the whole SVG or the floating toolbars.
      state.ghost.style.left = "0px";
      state.ghost.style.top = "0px";
      state.ghost.style.transform = `translate3d(${point.x}px, ${point.y}px, 0) translate(-50%, -50%)`;
      host.pins.scheduleDragPaint();
    }
  }

  function finishPinConnection(ev) {
    const state = host.pinInteraction;
    if (!state || state.mode !== "thread") return;
    const target = hitCanvas(ev).ref;
    if (target && target !== state.sourceRef && host.pins.point(target)) {
      const owner = host.pins.ownerNoteId(target);
      if (owner && host.isNoteLocked(owner)) {
        host._warnLocked();
        cancelPinInteraction();
        return;
      }
      host.callbacks.onBoardPinAction?.({
        type: "connect", source: state.sourceRef, target, style: penCreateFields(host.inspector.getPen())
      });
    }
    cancelPinInteraction();
  }

  function finishPinMove(ev) {
    const state = host.pinInteraction;
    if (!state || state.mode !== "move" && state.mode !== "move-owner") return;
    if (state.mode === "move-owner") {
      const drag = state.groupDrag;
      if (drag && !drag.locked && !host.readOnly) {
        // Apply the final pointerup coordinates before the synchronous cancel flush below.
        host.pins.previewGroupDrag(drag, ev);
      }
      cancelPinInteraction();
      if (drag) {
        void host.pins.commitGroupDrag(drag, ev);
        // commitGroupDrag has already installed its final preview before awaiting the write.
        host.links.flushLinkDraw();
      }
      return;
    }
    const point = host.viewport.toWorld(ev.clientX, ev.clientY, state.rect ?? null);
    const noteId = hitCanvas(ev).noteId;
    if (noteId && host.isNoteLocked(noteId)) {
      host._warnLocked();
      cancelPinInteraction();
      return;
    }
    if (noteId) host.cardSizes.delete(noteId);
    const box = noteId ? host._cardBox(noteId) : null;
    const local = box ? cardNormalizedPoint(box, point) : point;
    if (!local) return cancelPinInteraction();
    // Pointerup can arrive at a new point without a final pointermove; keep the ghost and the
    // local override on that exact world point while the single write is in flight.
    host.pinOverride = { ref: state.sourceRef, point: { ...point, nx: 0, ny: 0, movable: true } };
    if (state.ghost) {
      state.ghost.style.left = "0px";
      state.ghost.style.top = "0px";
      state.ghost.style.transform = `translate3d(${point.x}px, ${point.y}px, 0) translate(-50%, -50%)`;
    }
    const sourceNoteId = state.sourceRef.startsWith("n:")
      ? state.sourceRef.split(":")[1] : "";
    const converting = (sourceNoteId && sourceNoteId !== noteId)
      || (state.sourceRef.startsWith("p:") && !!noteId);
    const sourcePinId=state.sourceRef.startsWith('p:') ? state.sourceRef.slice(2) : null;
    const sourcePin=sourcePinId ? host.layout.pins?.[sourcePinId] : null;
    if (sourcePinId && !sourcePin) {
      cancelPinInteraction();
      return;
    }
    const looseId = !noteId && sourcePin && !sourcePin.noteId ? sourcePinId : null;
    const savedPin = looseId ? sourcePin : null;
    const motions = savedPin && !savedPin.noteId ? [{kind:'pins',id:looseId,x:point.x,y:point.y,
      expected:state.looseExpected ?? {x:savedPin.x,y:savedPin.y,boardId:savedPin.boardId ?? null}}] : null;
    if (motions && !planLayoutMotion(host.layout,motions)) {
      cancelPinInteraction();
      notifyMotionRejection(motions, layoutMotionRejectionReason(host.layout, motions) ?? "invalid");
      return;
    }
    const previewToken=motions ? beginLayoutMotionPreview(host,motions) : null;
    let write;
    try { write = motions && host.callbacks.onLayoutMotion
      ? host.callbacks.onLayoutMotion(motions)
      : host.callbacks.onBoardPinAction?.({ type: "move", ref: state.sourceRef,
        noteId, x: local.x, y: local.y,
        ...(converting ? { undoId: foundry.utils.randomID() } : {}) });
    } catch (error) { write = Promise.reject(error); }
    // A newer loose drop supersedes the older pending preview: retire its ghost now so
    // its eventual reply can never leave a stranded ghost or clear this newer preview.
    host.pendingPinDrop?.ghost?.remove();
    const pending = { ref: state.sourceRef, noteId, x: local.x, y: local.y,
      override: host.pinOverride, ghost: state.ghost };
    host.pendingPinDrop = pending;
    cancelPinInteraction({ pending: true });
    Promise.resolve(write).then(result => {
      if (result === false && host.pendingPinDrop === pending) {
        const locked = motions.some(motion => motion.kind === "pins"
          && host.isNoteLocked(host.pins.ownerNoteId(`p:${motion.id}`)));
        notifyMotionRejection(motions, locked ? "locked"
          : layoutMotionRejectionReason(host.layout, motions));
        clearPendingPinDrop();
        if (motions) reconcileLayoutMotion(host,motions,previewToken);
        host.links.flushLinkDraw();
      }
    }).catch(() => {
      if (host.pendingPinDrop === pending) {
        notifyMotionRejection(motions, layoutMotionRejectionReason(host.layout, motions));
        clearPendingPinDrop();
        if (motions) reconcileLayoutMotion(host,motions,previewToken);
        host.links.flushLinkDraw();
      }
    });
    setTimeout(() => {
      if (host.pendingPinDrop === pending) {
        clearPendingPinDrop();
        if (motions) reconcileLayoutMotion(host,motions,previewToken);
        host.links.flushLinkDraw();
      }
    }, 2000);
  }

  function toggleLinkTool() {
    host.visualBoards?.deactivate();
    if (host.readOnly) return host._warnReadOnly();
    host.cancelNotePlacement?.();
    if (host.linkPlacement) return cancelLinkTool();
    leavePinsSelectionMode();
    closeContextMenu();
    host.linkPlacement = { source: null, pins: [], nodes: [] };
    host.root.dataset.placingLink = "true";
    host.linkPlacementHint.hidden = false;
    host.linkPlacementHint.textContent = t("JN.Link.PickStart");
    host.edgePin = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    host.edgePin.setAttribute("class", "jn-thread-pin jn-edge-preview");
    host.edgePin.style.display = "none";
    host.svg.appendChild(host.edgePin);
    host.draftPins = document.createElement("div");
    host.draftPins.className = "jn-link-draft-pins";
    host.pinLayer.appendChild(host.draftPins);
    host.pinTarget = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    host.pinTarget.setAttribute("class", "jn-pin-target");
    host.pinTarget.style.display = "none";
    host.svg.appendChild(host.pinTarget);
    host.callbacks.onLinkToolChange?.(true);
    host.root.focus({ preventScroll: true });
  }

  function clearLinkDraft() {
    const placement = host.linkPlacement;
    if (!placement) return;
    placement.source = null;
    placement.pins = [];
    placement.nodes = [];
    host.linkPlacementHint.hidden = false;
    host.linkPlacementHint.textContent = t("JN.Link.PickStart");
    host.draftPins?.replaceChildren();
    if (host.edgePin) host.edgePin.style.display = "none";
    if (host.pinTarget) host.pinTarget.style.display = "none";
    host.pins.highlightSnapped(null, null);
    endLinkPreview();
  }

  /** Drops only the unfinished thread, leaving the Link tool armed and ready for a new one. */
  function cancelLinkThread() {
    const placement = host.linkPlacement;
    if (!placement) return false;
    const hasDraft = (placement.nodes?.length ?? 0) > 0 || Boolean(placement.source);
    if (!hasDraft) return false;
    clearLinkDraft();
    return true;
  }

  function cancelLinkTool() {
    if (!host.linkPlacement) return;
    host.linkPlacement = null;
    host.linkPlacementHint.hidden = true;
    delete host.root.dataset.placingLink;
    host.edgePin?.remove();
    host.edgePin = null;
    host.draftPins?.remove();
    host.draftPins = null;
    host.pinTarget?.remove();
    host.pinTarget = null;
    host.pins.highlightSnapped(null, null);
    endLinkPreview();
    host.callbacks.onLinkToolChange?.(false);
  }

  function linkEdgeAt(card, world) {
    if (!card) return null;
    const id = card.dataset.id;
    const box = host._cardBox(id);
    const edge = cardEdgeAt(box, world);
    if (edge.distance * host.view.k <= 16) return { id, box, point: edge.point };
    const local = cardNormalizedPoint(box, world);
    if (!local) return null;
    // A hit anywhere on the paper is a proposed minor endpoint. Near the border, preserve the
    // exact spot. In the interior, aim from the centre through the cursor: a click just right
    // of centre chooses the right edge, even on a wide note.
    const dx = local.x - 0.5, dy = local.y - 0.5;
    const scale = Math.max(Math.abs(dx), Math.abs(dy));
    const point = scale < 1e-9 ? { x: 1, y: 0.5 } : {
      x: Math.min(1, Math.max(0, 0.5 + dx * 0.5 / scale)),
      y: Math.min(1, Math.max(0, 0.5 + dy * 0.5 / scale))
    };
    return { id, box, point };
  }

  /** A rendered main/minor pin within its per-note screen-space magnet radius. */
  function linkAnchorAt(card, world, directPin = null) {
    if (!card || !host.pins.pinsOn()) return null;
    const id = card.dataset.id;
    const note = host.notesById?.get?.(id) ?? host.notes.find(item => item._id === id);
    if (!note) return null;
    const attachment = resolveAttachment(note);
    const box = host._cardBox(id);
    const anchors = {};
    for (const [anchorId, anchor] of Object.entries(host.layout.cards?.[id]?.anchors ?? {})) {
      if (!validAnchorId(anchorId)) continue;
      if (!anchor || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) continue;
      // A disabled main pin is not rendered, so it must not secretly magnetize the cursor.
      if (isMainAnchor(anchor) && !attachment.mainPinEnabled) continue;
      anchors[anchorId] = minorOnEdge(anchor, box);
    }
    if (!Object.keys(anchors).length) return null;
    // A click on a rendered pin is an exact anchor choice. Proximity math is only for clicks
    // beside a pin; it must never create a minor anchor through the visible main pin. Pins are
    // outside the card element, so match the pin's owning note id rather than DOM ancestry.
    const directId = directPin?.dataset?.anchorId
      && (directPin.dataset.noteId === card.dataset.id || directPin.closest?.(".jn-card") === card)
      ? directPin.dataset.anchorId : null;
    if (directId && anchors[directId]) {
      return { id, box, anchorId: directId, anchor: anchors[directId],
        point: { x: anchors[directId].x, y: anchors[directId].y } };
    }
    const main = anchors[MAIN_ANCHOR_ID];
    // A link endpoint entering the pin's visible hit target always snaps, even when the note's
    // configured magnet radius is smaller. The target is measured in screen pixels and converted
    // through zoom inside nearestAnchor. At high zoom the visible pin is larger than the 20px
    // minimum target, so the magnet grows with its head instead of leaving a dead rim.
    const pinHitRadius = Math.max(PIN_SCREEN_HIT_RADIUS, PIN_WORLD_SIZE * host.view.k / 2);
    const hit = nearestAnchor(box, anchors, world, {
      zoom: host.view.k,
      mainRadius: Math.max(attachment.mainSnapRadius, pinHitRadius),
      minorRadius: Math.max(attachment.minorSnapRadius, pinHitRadius)
    });
    if (!hit) return null;
    return {
      id, box, anchorId: hit.id, anchor: hit.anchor,
      point: { x: hit.anchor.x, y: hit.anchor.y }
    };
  }

  /**
   * A previously placed minor sitting at the projected edge point. Link clicks in the card
   * interior are projected to the boundary first, so proximity must be measured against that
   * projected point. Reusing the id here is what stops repeated clicks on one body spot from
   * stacking a fresh pin every time.
   */
  function reusableEdgeAnchor(edge) {
    if (!edge || !host.pins.pinsOn()) return null;
    const note = host.notes.find(item => item._id === edge.id);
    const attachment = note ? resolveAttachment(note) : null;
    const tolerance = Math.max(
      attachment?.minorSnapRadius ?? 0,
      PIN_SCREEN_HIT_RADIUS / Math.max(host.view.k, 1e-6),
      PIN_WORLD_SIZE / 2
    );
    const hit = nearestMinorAnchor(edge.box, host.layout.cards?.[edge.id]?.anchors ?? {},
      edge.point, tolerance);
    if (!hit) return null;
    return {
      id: edge.id, box: edge.box, anchorId: hit.id, anchor: hit.anchor,
      point: { x: hit.anchor.x, y: hit.anchor.y }
    };
  }

  function linkNodePoint(node) {
    if (!node) return null;
    if (node.kind === "note") {
      const box = host._cardBox(node.noteId);
      if (!box) return null;
      const anchor = host._cardAnchor(node.noteId, node.anchorId ?? MAIN_ANCHOR_ID)
        ?? node.anchor ?? { kind: "main", x: 0.5, y: 0 };
      const attachment = host._anchorWorldAttachment(box, anchor);
      if (attachment) return attachment;
      const worldPoint = anchorWorld(box, anchor);
      return worldPoint ? { ...worldPoint, nx: 0, ny: 0 } : null;
    }
    if (node.kind === "pin") {
      const point = host.pins.point(node.ref);
      return point ? { ...point, nx: 0, ny: 0 } : null;
    }
    if (node.kind === "newPin") return { ...node.point, nx: 0, ny: 0 };
    return null;
  }

  function linkRefForNode(node) {
    if (!node) return "";
    if (node.kind === "note") return pinRef(node.noteId, node.anchorId ?? MAIN_ANCHOR_ID);
    if (node.kind === "pin") return node.ref;
    return "";
  }

  function renderDraftPins() {
    const group = host.draftPins;
    if (!group) return;
    group.replaceChildren();
    const nodes = host.linkPlacement?.nodes ?? [];
    // Resolve the placing player's default pin once so drafts already show their colour.
    const appearance = host.pins?.resolveDefault?.();
    nodes.forEach((node, index) => {
      if (node.kind !== "newPin") return;
      // Draft pins use the real pin control look so a placed bend already reads as a pin.
      const marker = document.createElement("div");
      marker.className = "jn-pin jn-pin-main jn-pin-style-enamel jn-board-pin-control jn-link-draft-pin";
      marker.dataset.linkDraftIndex = String(index);
      marker.style.left = `${node.point.x}px`;
      marker.style.top = `${node.point.y}px`;
      if (appearance) host.pins.applyCanonicalPin(marker, appearance, node.point);
      group.appendChild(marker);
    });
  }

  function linkTargetForEvent(ev, world) {
    const draftEl = ev.target?.closest?.("[data-link-draft-index]");
    if (draftEl) {
      const index = Number(draftEl.dataset.linkDraftIndex);
      const node = host.linkPlacement?.nodes?.[index];
      if (node) return { kind: "draftPin", index, node, point: linkNodePoint(node) };
    }
    const card = cardAtPointer(host, ev);
    if (card) {
      const id = card.dataset.id;
      const anchorHit = linkAnchorAt(card, world, ev.target?.closest?.(".jn-pin"));
      if (anchorHit) {
        const point = host._anchorWorldAttachment(anchorHit.box, anchorHit.anchor)
          ?? { ...anchorWorld(anchorHit.box, anchorHit.anchor), nx: 0, ny: 0 };
        return {
          kind: "note", noteId: id, anchorId: anchorHit.anchorId,
          anchor: anchorHit.anchor, point
        };
      }
      const box = host._cardBox(id);
      const anchor = host._cardAnchor(id, MAIN_ANCHOR_ID) ?? { kind: "main", x: 0.5, y: 0 };
      const attachment = host._anchorWorldAttachment(box, anchor)
        ?? { ...anchorWorld(box, anchor), nx: 0, ny: 0 };
      return { kind: "note", noteId: id, anchorId: MAIN_ANCHOR_ID, anchor, point: attachment };
    }
    const directPin = ev.target?.closest?.("[data-pin-ref]");
    if (directPin) {
      const ref = directPin.dataset.pinRef;
      if (ref?.startsWith("p:")) {
        const point = host.pins.point(ref);
        if (point) return { kind: "pin", ref, point: { ...point, nx: 0, ny: 0 } };
      }
    }
    return null;
  }

  function lastDraftPinAt(world) {
    const nodes = host.linkPlacement?.nodes ?? [];
    const last = nodes.at(-1);
    if (last?.kind !== "newPin") return -1;
    const distance = Math.hypot(world.x - last.point.x, world.y - last.point.y) * host.view.k;
    return distance <= 10 ? nodes.length - 1 : -1;
  }

  function startLinkThread(node) {
    const placement = host.linkPlacement;
    if (!placement) return;
    placement.nodes = [node];
    placement.source = node;
    placement.pins = node.kind === "newPin" ? [{ ...node.point }] : [];
    host.linkPlacementHint.hidden = false;
    host.linkPlacementHint.textContent = t("JN.Link.PickEnd");
    endLinkPreview();
    startLinkPreview();
    renderDraftPins();
    const point = linkNodePoint(node);
    if (point) updateFreeLinkPreview(point);
  }

  function finishLinkThread(extraNode = null) {
    const placement = host.linkPlacement;
    if (!placement) return;
    const nodes = [...(placement.nodes ?? [])];
    if (extraNode) nodes.push(extraNode);
    if (nodes.length < 2) return;
    if (nodes.every(node => node.kind === "note") && nodes.length === 2) {
      const [source, target] = nodes;
      const anchors = {
        sourcePoint: { x: source.anchor?.x ?? 0.5, y: source.anchor?.y ?? 0 },
        targetPoint: { x: target.anchor?.x ?? 0.5, y: target.anchor?.y ?? 0 },
        pins: []
      };
      if (source.anchorId) anchors.sourceAnchorId = source.anchorId;
      if (target.anchorId) anchors.targetAnchorId = target.anchorId;
      if (!source.anchorId && source.anchor) anchors.sourceAnchor = source.anchor;
      if (!target.anchorId && target.anchor) anchors.targetAnchor = target.anchor;
      clearLinkDraft();
      host.callbacks.onCreateLink?.(source.noteId, target.noteId, anchors);
      return;
    }
    const firstExisting = nodes[0]?.kind !== "newPin";
    const lastExisting = nodes.at(-1)?.kind !== "newPin";
    const existingNodes = nodes.filter(node => node.kind !== "newPin");
    if (existingNodes.some((node, index) => index > 0 && index < existingNodes.length - 1)) {
      clearLinkDraft();
      return;
    }
    if (firstExisting && lastExisting && nodes.length === 2 && existingNodes.length === 2
        && linkRefForNode(nodes[0]) === linkRefForNode(nodes[1])) {
      clearLinkDraft();
      return;
    }
    const newPins = nodes.filter(node => node.kind === "newPin")
      .map(node => ({ x: node.point.x, y: node.point.y }));
    const sourceRef = firstExisting ? linkRefForNode(nodes[0]) : "";
    const targetRef = lastExisting ? linkRefForNode(nodes.at(-1)) : "";
    if (!sourceRef && !targetRef && newPins.length < 2) {
      clearLinkDraft();
      return;
    }
    const action = {
      type: "path", sourceRef, targetRef, pins: newPins,
      style: penCreateFields(host.inspector.getPen())
    };
    clearLinkDraft();
    host.callbacks.onBoardPinAction?.(action);
  }

  function pickLinkPoint(ev) {
    const placement = host.linkPlacement;
    if (!placement) return;
    const world = host.viewport.toWorld(ev.clientX, ev.clientY);
    const nodes = placement.nodes ??= [];
    const target = linkTargetForEvent(ev, world);
    if (target?.kind === "draftPin") {
      if (target.index === nodes.length - 1 && nodes.length >= 2) finishLinkThread();
      return;
    }
    if (target?.kind === "note") {
      if (host.isNoteLocked(target.noteId)) {
        host._warnLocked();
        if (nodes.length) clearLinkDraft();
        return;
      }
      if (!nodes.length) {
        startLinkThread({
          kind: "note", noteId: target.noteId, anchorId: target.anchorId, anchor: target.anchor
        });
        return;
      }
      const first = nodes[0];
      if (first.kind === "note" && first.noteId === target.noteId) return;
      const lastNode = nodes.at(-1);
      if (lastNode.kind === "note" && lastNode.noteId === target.noteId) return;
      finishLinkThread({
        kind: "note", noteId: target.noteId, anchorId: target.anchorId, anchor: target.anchor
      });
      return;
    }
    if (target?.kind === "pin") {
      if (!nodes.length) {
        startLinkThread({ kind: "pin", ref: target.ref });
        return;
      }
      const first = nodes[0];
      if (first.kind === "pin" && first.ref === target.ref) return;
      const lastNode = nodes.at(-1);
      if (lastNode.kind === "pin" && lastNode.ref === target.ref) {
        if (nodes.length >= 2) finishLinkThread();
        return;
      }
      if (nodes.some(node => node.kind === "pin" && node.ref === target.ref)) return;
      finishLinkThread({ kind: "pin", ref: target.ref, point: { x: target.point.x, y: target.point.y } });
      return;
    }
    if (!boardForPoint(host.layout?.subBoards, world)) {
      ui.notifications?.warn(t("JN.Board.ChooseDestination"));
      return;
    }
    if (!nodes.length) {
      startLinkThread({ kind: "newPin", point: { x: world.x, y: world.y } });
      return;
    }
    const lastDraft = lastDraftPinAt(world);
    if (lastDraft >= 0) {
      if (nodes.length >= 2) finishLinkThread();
      return;
    }
    nodes.push({ kind: "newPin", point: { x: world.x, y: world.y } });
    placement.source = nodes[0];
    placement.pins = nodes.filter(node => node.kind === "newPin").map(node => ({ ...node.point }));
    renderDraftPins();
    updateFreeLinkPreview({ ...world, nx: 0, ny: 0 });
  }

  function sourceAttachment() {
    const placement = host.linkPlacement;
    if (!placement) return null;
    return linkNodePoint(placement.nodes?.[0] ?? placement.source);
  }

  function updateFreeLinkPreview(cursor) {
    const placement = host.linkPlacement;
    if (!placement) return;
    const nodes = placement.nodes ?? [];
    const start = linkNodePoint(nodes[0] ?? placement.source);
    if (!start || !host.previewPath) return;
    const pins = nodes.slice(1).map(linkNodePoint).filter(Boolean)
      .map(point => ({ x: point.x, y: point.y }));
    const end = cursor && Number.isFinite(cursor.x) && Number.isFinite(cursor.y)
      ? { ...cursor, nx: cursor.nx ?? 0, ny: cursor.ny ?? 0 }
      : { ...start, nx: 0, ny: 0 };
    paintPreview(start, end, pins);
  }

  /** Live link-tool target preview: an existing note pin, a free pin, or nothing. */
  function updateLinkTargetPreview(target) {
    if (!host.linkPlacement || !host.pinTarget) return;
    if (!target || target.kind === "draftPin" || !target.point) {
      host.pinTarget.style.display = "none";
      host.pins.highlightSnapped(null, null);
      return;
    }
    const main = target.kind === "note"
      && (target.anchorId ?? MAIN_ANCHOR_ID) === MAIN_ANCHOR_ID;
    const minor = (target.kind === "note" && !main) || target.kind === "pin";
    host.pinTarget.style.display = "";
    host.pinTarget.classList.toggle("jn-pin-target-main", main);
    host.pinTarget.classList.toggle("jn-pin-target-minor", minor);
    host.pinTarget.classList.toggle("jn-pin-target-new", false);
    host.pinTarget.setAttribute("cx", target.point.x);
    host.pinTarget.setAttribute("cy", target.point.y);
    host.pinTarget.setAttribute("r", String((main ? 12 : minor ? 7 : 6) / host.view.k));
    if (target.kind === "note") {
      host.pinTarget.dataset.anchorId = target.anchorId ?? MAIN_ANCHOR_ID;
      host.pins.highlightSnapped(target.noteId, target.anchorId ?? MAIN_ANCHOR_ID);
    } else {
      delete host.pinTarget.dataset.anchorId;
      host.pins.highlightSnapped(null, null);
    }
  }

  /** Clears every incompatible object and any armed pin/link gesture when Pins only starts. */
  function enterPinsSelectionMode() {
    cancelPinInteraction();
    cancelLinkTool();
    host.routes.clearRouteDrop();
    host.pinPopoverController.close();
    if (host.pinTool) deactivatePinTool();
    host.selection.setSelection([], null, [], []);
  }

  /** Placement wins over Pins only: arming a tool publishes the switch back to the host. */
  function leavePinsSelectionMode() {
    if (host.selectionMode !== "pins") return false;
    host.selectionMode = "all";
    host.pins.syncSelection();
    host.callbacks.onSelectionModeChange?.("all");
    return true;
  }

  function cardDragMotions(state, worldDx, worldDy) {
    const motions = [];
    for (const id of state.ids ?? []) {
      const start = state.origins?.get(id);
      if (!start) continue;
      motions.push({ kind: 'cards', id, x: start.storedX + worldDx, y: start.storedY + worldDy,
        expected: { x: start.storedX, y: start.storedY,
          boardId: start.boardId, origin: start.origin } });
    }
    for (const [ref, start] of state.pinOrigins ?? []) {
      motions.push({ kind: 'pins', id: ref.slice(2), x: start.x + worldDx, y: start.y + worldDy,
        expected: { x: start.x, y: start.y, boardId: start.boardId } });
    }
    return motions;
  }

  /** Cancel the ordinary pointer gesture and restore every uncommitted preview. */
  function cancelActiveGesture() {
    const state = drag;
    if (!state) return false;
    drag = null;
    restoreMovedCardsFade(state, { sync: false });
    try {
      if (lastPointerId != null && host.root.hasPointerCapture?.(lastPointerId)) {
        host.root.releasePointerCapture(lastPointerId);
      }
    } catch {
      // Synthetic/expired pointer ids are best-effort.
    }
    try { host.viewport.stopEdgePan?.(); } catch { /* already stopped */ }
    if (state.type === "card") {
      setMotionInvalidCards(host, state.ids, false);
      reconcileLayoutMotion(host,[...(state.ids ?? []).map(id=>({kind:'cards',id})),
        ...[...(state.pinOrigins ?? [])].map(([ref])=>({kind:'pins',id:ref.slice(2)}))]);
      host.pendingGroupPinMoves?.clear?.();
      host.routes.clearRouteDrop?.();
      host.links.queueLinkDraw();
    } else if (state.type === "resize") {
      cancelResizeFrame(state);
      host.manualPreviewIds.delete(state.id);
      host.cardSizes.delete(state.id);
      host.sizing.applyCardSizing(host.notesById.get(state.id), host.layout.cards?.[state.id],
        host.cardViews.get(state.id), host.cardEls.get(state.id));
      host.links.queueLinkDraw();
    } else if (state.type === "label") {
      reconcileLayoutMotion(host,[{kind:'labels',id:state.id}]);
    } else if (state.type === "pin") {
      const thread = host.threads.get(state.id);
      if (thread && Array.isArray(state.originalPins)) thread.pins = state.originalPins.map(pin => ({ ...pin }));
      host.pinDrag = null;
      if (thread) host.links.paintThread(state.id, thread);
    } else if (state.type === "link") {
      const thread = host.threads.get(state.id);
      if (thread?.motion) {
        thread.motion.x = state.x ?? 0;
        thread.motion.y = state.y ?? 0;
        thread.motion.vx = 0;
        thread.motion.vy = 0;
      }
      host.movingThreads.delete(state.id);
      if (thread) host.links.paintThread(state.id, thread);
    } else if (state.type === "pan") {
      // Camera travel has already happened locally; losing capture ends the gesture at the
      // current view instead of jumping back to the press-time offset.
    } else if (state.type === "selection") {
      host.selectionBox.style.display = "none";
    } else if (state.type === "pin-selection") {
      host.pins.restoreGroupDrag(state);
      showPinMerge(null);
    }
    host.links.flushLinkDraw?.();
    if (suppressesHoverHitTest(state.type)) restoreHoverAfterGesture(state);
    if (state.type === "pan") finishPanGesture();
    return true;
  }

  function hasActiveGesture() {
    return !!drag;
  }

  /** Motion previews owned by the current pointer gesture, including work before submission. */
  function activeMotionKeys() {
    const keys=new Set();
    if (drag?.type==='card') {
      for (const id of drag.ids ?? []) keys.add(`cards:${id}`);
      for (const ref of drag.pinOrigins?.keys?.() ?? []) keys.add(`pins:${ref.slice(2)}`);
    } else if (drag?.type==='pin-selection') {
      for (const id of drag.origins?.keys?.() ?? []) keys.add(`cards:${id}`);
      for (const ref of drag.freeOrigins?.keys?.() ?? []) keys.add(`pins:${ref.slice(2)}`);
    } else if (drag?.type==='label') keys.add(`labels:${drag.id}`);
    else if (drag?.type==='resize') keys.add(`cards:${drag.id}`);
    const state=host.pinInteraction;
    if (state?.mode==='move-owner') {
      for (const id of state.groupDrag?.origins?.keys?.() ?? []) keys.add(`cards:${id}`);
      for (const ref of state.groupDrag?.freeOrigins?.keys?.() ?? []) keys.add(`pins:${ref.slice(2)}`);
    } else if (state?.mode==='move' && state.sourceRef?.startsWith('p:')) {
      keys.add(`pins:${state.sourceRef.slice(2)}`);
    }
    return keys;
  }

  function bind() {
    let lastLabelClick = null;
    let lastCardClick = null;
    let lastBoardClick = null;
    let recentBoardTaps = [];
    const capturePointer = ev => {
      try { host.root.setPointerCapture(ev.pointerId); } catch { /* synthetic pointer */ }
    };

    const cardForTarget = target => target?.closest?.(".jn-card") ?? null;
    const setHoverNoteId = id => {
      const next = id ?? null;
      if (host.hoverNoteId === next) return;
      host.hoverNoteId = next;
      host.links.syncMaskState();
    };
    const setHoverTarget = id => {
      const next = id ?? null;
      if (hoverIntentNoteId === next) return;
      hoverIntentNoteId = next;
      clearHoverTimer();
      if (!next) {
        setHoverNoteId(null);
        return;
      }
      if (host.hoverNoteId && host.hoverNoteId !== next) setHoverNoteId(null);
      const view = host.root.ownerDocument.defaultView;
      const schedule = view?.setTimeout?.bind(view) ?? setTimeout;
      hoverIntentView = view ?? globalThis;
      hoverIntentTimer = schedule(() => {
        hoverIntentTimer = null;
        hoverIntentView = null;
        if (hoverIntentNoteId !== next || !host.root.isConnected) return;
        setHoverNoteId(next);
      }, NOTE_HOVER_DELAY_MS);
    };
    const setFocusedNoteId = id => {
      const next = id ?? null;
      if (host.focusedNoteId === next) return;
      host.focusedNoteId = next;
      host.links.syncMaskState();
    };
    for (const type of ["pointerover", "mouseover"]) {
      host.root.addEventListener(type, ev => {
        setHoverTarget(cardForTarget(ev.target)?.dataset?.id ?? null);
      });
    }
    for (const type of ["pointerout", "mouseout"]) {
      host.root.addEventListener(type, ev => {
        const from = cardForTarget(ev.target);
        const to = cardForTarget(ev.relatedTarget);
        if (from && from === to) return;
        setHoverTarget(to?.dataset?.id ?? null);
      });
    }
    // Enter/leave do not bubble; capture sees them without affecting target listeners.
    for (const type of ["pointerenter", "mouseenter"]) {
      host.root.addEventListener(type, ev => {
        setHoverTarget(cardForTarget(ev.target)?.dataset?.id ?? null);
      }, true);
    }
    for (const type of ["pointerleave", "mouseleave"]) {
      host.root.addEventListener(type, ev => {
        const from = cardForTarget(ev.target);
        const to = cardForTarget(ev.relatedTarget);
        if (from && from === to) return;
        setHoverTarget(to?.dataset?.id ?? null);
      }, true);
    }
    host.root.addEventListener("focusin", ev => {
      setFocusedNoteId(cardForTarget(ev.target)?.dataset?.id ?? null);
    });
    host.root.addEventListener("focusout", ev => {
      const from = cardForTarget(ev.target);
      const to = cardForTarget(ev.relatedTarget);
      if (from && from === to) return;
      setFocusedNoteId(to?.dataset?.id ?? null);
    });

    host.root.addEventListener("click", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      if (ev.button !== 0 || ev.target.closest(`.jn-context-menu, .jn-floating-toolbar, .jn-floating-popover, .jn-note-controls, .jn-note-popover, .jn-selection-bar, .jn-route-chooser, ${PATCH_NOTES_SELECTOR}, input, textarea`)) return;
      if (!host.linkPlacement) return;
      ev.preventDefault();
      ev.stopPropagation();
      pickLinkPoint(ev);
    }, { capture: true });

    host.root.addEventListener("click", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      if (host.selectBoardsOnly) return;
      const box = ev.target.closest(".jn-note-body input.jn-task-checkbox");
      if (!box) return;
      ev.preventDefault();
      ev.stopPropagation();
      const noteId = box.closest(".jn-card")?.dataset.id;
      if (!noteId) return;
      if (host.readOnly) return host._warnReadOnly();
      if (host.isNoteLocked(noteId)) return host._warnLocked();
      const content = box.closest(".jn-note-body");
      const index = [...content.querySelectorAll('input[type="checkbox"]')].indexOf(box);
      if (index >= 0) host.callbacks.onToggleTask?.(noteId, index);
    });

    host.root.addEventListener("keydown", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      if (ev.target.closest(PATCH_NOTES_SELECTOR)) return;
      if ((ev.key === "Delete" || ev.key === "Backspace") && !ev.isComposing && !ev.ctrlKey && !ev.metaKey
          && !ev.altKey && !ev.shiftKey
          && !ev.target.closest("input, textarea, select, [contenteditable]")) {
        // A selected or hovered pin owns this key even when the pin is permanent (main), so the
        // event never falls through to link deletion. #deleteTargetPin itself refuses main pins.
        if (host.deletePinForShortcut(ev)) {
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }
      }
      if ((ev.key === "Delete" || ev.key === "Backspace") && (host.selectedLinkIds.size || host.selectedLinkId)
          && !host.readOnly && !ev.isComposing && !ev.ctrlKey && !ev.metaKey
          && !ev.altKey && !ev.shiftKey && !ev.target.closest("input, textarea, select, [contenteditable]")) {
        ev.preventDefault();
        ev.stopPropagation();
        if (!ev.repeat) {
          for (const id of host.selectedLinkIds.size ? host.selectedLinkIds : [host.selectedLinkId]) {
            const link = host.linksById.get(id);
            if (link) host.selection.requestDeleteLink(link);
          }
          host.selection.closeLinkToolbar();
        }
        return;
      }
      if (ev.key === "Escape" && host.notePlacement) {
        ev.preventDefault();
        ev.stopPropagation();
        host.cancelNotePlacement();
        host.root.focus({ preventScroll: true });
        return;
      }
      if (ev.key === "Escape" && host.routeChooser) {
        ev.preventDefault();
        ev.stopPropagation();
        host.routes.closeRouteChooser({ restoreFocus: true });
        return;
      }
      if (ev.key === "Escape" && (host.selectedLinkIds.size || host.selectedLinkId)) {
        ev.preventDefault();
        ev.stopPropagation();
        host.selection.closeLinkToolbar({ restoreFocus: true });
        return;
      }
      if (ev.key === "Escape" && host.linkPlacement) {
        ev.preventDefault();
        ev.stopPropagation();
        if (!cancelLinkThread()) cancelLinkTool();
        host.root.focus({ preventScroll: true });
        return;
      }
      if (ev.key === "Escape" && drag?.type === "pin-selection") {
        ev.preventDefault();
        ev.stopPropagation();
        host.pins.restoreGroupDrag(drag);
        drag = null;
        showPinMerge(null);
        return;
      }
      if (ev.key === "Escape" && host.pinInteraction) {
        ev.preventDefault();
        ev.stopPropagation();
        if (host.pinInteraction.groupDrag) host.pins.restoreGroupDrag(host.pinInteraction.groupDrag);
        cancelPinInteraction();
        host.pins.setSelected(null);
        return;
      }
      if (ev.key === "Escape" && (host.selectedPinRef || host.selectedPinRefs.size)) {
        ev.preventDefault();
        ev.stopPropagation();
        host.pins.clearSelection();
        return;
      }
      if (ev.key === "Enter" && host.selectedNoteId
          && !ev.target.closest("input, textarea, select, [contenteditable]")) {
        ev.preventDefault();
        ev.stopPropagation();
        host._requestEdit(host.selectedNoteId, null);
        return;
      }
    });

    host.root.addEventListener("wheel", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      if (ev.target.closest(PATCH_NOTES_SELECTOR)) return;
      if (ev.target.closest(".jn-route-chooser")) return;
      if (ev.target.closest(".jn-floating-toolbar, .jn-floating-popover")) return;
      if (ev.target.closest(".jn-card input, .jn-card textarea") && !ev.ctrlKey) return;
      // A selected thread owns Ctrl/Alt+wheel regardless of pointer position. A hovered
      // note owns Ctrl+wheel only when no thread is selected; plain wheel zooms.
      const wheelTarget = wheelStyleTarget(ev);
      if (wheelTarget) {
        host.cancelCameraTravel?.({ commit: true, reason: "wheel" });
        ev.preventDefault();
        wheelStyle(ev, wheelTarget);
        return;
      }
      if(ev.ctrlKey && !ev.altKey && !host.readOnly) {
        const hovered=cardAtPointer(host,ev)?.dataset.id;
        const selected=host.getSelectedNoteIds();
        const ids=hovered&&!selected.includes(hovered)?[hovered]:selected;
        if(ids.length) {
          host.cancelCameraTravel?.({ commit: true, reason: "wheel" });
          ev.preventDefault();
          if(ids.some(id=>host.isNoteLocked(id)))return;
          const entries=host.layers.adjust(ids,wheelSteps(ev));
          if(entries.length)showWheelHint(ev,{layer:entries[0].layer});
          return;
        }
      }
      // zoomAt() takes over and records the resulting interaction pose; no duplicate interrupt
      // callback is needed here.
      host.cancelCameraTravel?.({ commit: false, reason: "wheel" });
      ev.preventDefault();
      closeContextMenu();
      const { x, y } = host.view;
      host.viewport.zoomAt(ev.clientX, ev.clientY, host.view.k * Math.exp(-ev.deltaY * 0.0015));
      // Pointer moves use the press-time origin. Carry the zoom offset forward into that origin.
      if (drag?.type === "pan") {
        drag.vx = host.view.x - (drag.lastDx ?? 0);
        drag.vy = host.view.y - (drag.lastDy ?? 0);
      }
    }, { passive: false });

    function beginRightPan(ev) {
      if (ev.button !== 2) return false;
      if (drag?.type === "pan" && drag.rightClick && drag.pointerId === ev.pointerId) {
        ev.preventDefault();
        return true;
      }
      if (isRightPanBlocked(ev.target)) return false;
      lastPointerId = ev.pointerId;
      host.cancelCameraTravel?.({ commit: true, reason: "pointer" });
      ev.preventDefault();
      closeContextMenu();
      lastBoardClick = null;
      capturePointer(ev);
      drag = { type: "pan", pointerId: ev.pointerId, buttonMask: 2, captured: true,
        rightClick: true, sx: ev.clientX, sy: ev.clientY,
        vx: host.view.x, vy: host.view.y, moved: 0 };
      return true;
    }

    // Capture right presses before inner element handlers can stop them (for example note
    // quick-action buttons), so right-drag panning stays consistent over every canvas object.
    host.root.addEventListener("pointerdown", ev => {
      if (ev.button === 2) beginRightPan(ev);
    }, true);

    host.root.addEventListener("pointerdown", ev => {
      lastPointerId = ev.pointerId;
      host.cancelCameraTravel?.({ commit: true, reason: "pointer" });
      // The in-place editor, dialogs and floating toolbars live inside this root. Returning
      // before any gesture/capture keeps their real clicks, double-clicks, text selection and
      // caret placement intact instead of retargeting them to `.jn-canvas`.
      if (isProtectedUiTarget(ev.target)) return;
        pointerPressCount++;
      // Note placement owns left clicks until backed out. It stays armed after placing so
      // another click can place another note; content edits quietly disarm it.
      if (host.notePlacement && ev.button === 0) {
        ev.preventDefault();
        ev.stopPropagation();
        const point = host.viewport.toWorld(ev.clientX, ev.clientY);
        // Keep placement armed when the clicked point is rejected synchronously (for example
        // outside every board), so the next valid click can create the note immediately.
        const pending = host.callbacks.onPlaceNoteAt?.(point.x, point.y, {
          clientX: ev.clientX,
          clientY: ev.clientY
        });
        if (pending === false) return;
        lastBoardClick = null;
        drag = null;
        rememberBoardGesture(ev);
        if (pending && typeof pending.then === "function") {
          pending.then(result => {
            if (!host.notePlacement) return;
            const noteId = typeof result === "string" ? result
              : result?.reply?.noteId ?? result?.note?.noteId ?? result?.noteId ?? "";
            if (noteId) host.notePlacementBlankNoteId = noteId;
          }).catch(() => {});
        }
        return;
      }
      // Secondary press starts a pan gesture. It never cancels a tool on press: release within
      // the drag threshold is a right-click that backs out one step; past the threshold it is a
      // camera pan that leaves the tool armed.
      if (ev.button === 2) {
        beginRightPan(ev);
        return;
      }
      if (ev.button === 0 && !ev.target.closest(".jn-floating-toolbar, .jn-floating-popover, .jn-route-chooser")) {
        if (host.selectBoardsOnly && !host.linkPlacement && !host.pinTool) {
          ev.preventDefault();
          return;
        }
        if (!ev.target.closest("[data-pin-ref]")) {
          host.pins.setSelected(null);
          // A press elsewhere ends hover ownership even when no pointermove follows it.
          host.hoverPinRef = null;
        }
        const hit = hitCanvas(ev);
        // The pressed pin is the current target immediately, without waiting for pointermove.
        // This also holds while a click-armed thread is waiting for its second endpoint, so a
        // click that completes a connection still leaves that clicked pin selected.
        if (hit.directPin) {
          host.hoverPinRef = hit.ref;
          if (!host.readOnly && host.selectionMode !== "pins") host.pins.setSelected(hit.ref);
        }
        if (host.pinInteraction) {
          ev.preventDefault();
          ev.stopPropagation();
          markPinGesture();
          lastBoardClick = null;
          const state = host.pinInteraction;
          const same = hit.directPin && hit.ref === state.sourceRef;
          if (state.mode === "thread" && same
              && (state.movable || host.pins.ownerNoteId(state.sourceRef))) {
            state.mode = "move";
            endLinkPreview();
            // An attached pin moves its owning note; it never converts into a free board pin.
            // Main pins are moved through a Pins-only selection drag so the click-armed link
            // gesture in All mode keeps using them as a connection endpoint.
            if (host.pins.ownerNoteId(state.sourceRef)) {
              const selected = host.pins.selectionRefs();
              const refs = selected.includes(state.sourceRef) ? selected : [state.sourceRef];
              state.groupDrag = {
                ref: state.sourceRef,
                refs,
                sx: ev.clientX,
                sy: ev.clientY,
                moved: 0,
                ...host.pins.groupOrigins(refs)
              };
              state.mode = "move-owner";
            }
          }
          state.press = { sx: ev.clientX, sy: ev.clientY, moved: 0,
            // A press on a second endpoint finishes the armed thread. The armed source
            // is never the object being moved by that press.
            canMerge: same && state.mode !== "thread",
            refs: state.groupDrag?.refs,
            locked: state.groupDrag?.locked,
            finish: state.mode === "thread" || state.mode === "move" && !same
              || state.mode === "move-owner" && !same };
          // Capture is taken on the first real movement, not on a plain press.
          return;
        }
        if (hit.directPin && host.selectionMode === "pins") {
          // Pins only: a press selects/drags pins and never starts a link thread. A click that
          // both selects and starts a connection is therefore impossible in this mode.
          ev.preventDefault();
          ev.stopPropagation();
          if (host.excludeMainPins && host.pins.isMainRef(hit.ref)) return;
          host.root.focus({ preventScroll: true });
          markPinGesture();
          lastBoardClick = null;
          drag = host.pins.selectionDrag(hit.ref, ev);
          return;
        }
        if (hit.directPin && !host.readOnly) {
          ev.preventDefault();
          ev.stopPropagation();
          if (hit.noteId && host.isNoteLocked(hit.noteId)) {
            host._warnLocked();
            return;
          }
          host.root.focus({ preventScroll: true });
          markPinGesture();
          lastBoardClick = null;
          host.pinInteraction = { mode: "thread", sourceRef: hit.ref,
            movable: !!host.pins.point(hit.ref)?.movable, firstAt: Date.now(),
            looseExpected: hit.ref.startsWith('p:') && !host.layout.pins?.[hit.ref.slice(2)]?.noteId
              ? {x:host.layout.pins?.[hit.ref.slice(2)]?.x,
                y:host.layout.pins?.[hit.ref.slice(2)]?.y,
                boardId:host.layout.pins?.[hit.ref.slice(2)]?.boardId ?? null} : null,
            press: { sx: ev.clientX, sy: ev.clientY, moved: 0 } };
          startLinkPreview();
          updatePinInteraction(ev);
          return;
        }
        if (host.pinTool && !host.readOnly
            && !ev.target.closest(".jn-link-hit, .jn-pin-link-hit")) {
          ev.preventDefault();
          ev.stopPropagation();
          if (hit.noteId && host.isNoteLocked(hit.noteId)) {
            host._warnLocked();
            return;
          }
          drag = { type: "place-pin", sx: ev.clientX, sy: ev.clientY, moved: 0,
            noteId: hit.noteId };
          return;
        }
      }
      if (ev.target.closest(PATCH_NOTES_SELECTOR)) return;
      if (ev.target.closest(".jn-route-chooser")) return;
      if (ev.target.closest(".jn-floating-toolbar, .jn-floating-popover, .jn-note-controls, .jn-note-popover, .jn-selection-bar")) return;
      if (host.selectionMode === "pins" && ev.button === 0
          && !ev.target.closest(".jn-card input, .jn-card textarea, .jn-context-menu")) {
        // Empty canvas, a card, a label or a link all clear/box-select pins in this mode. They
        // never select the card, label or link that happens to sit under the pointer.
        host.root.focus({ preventScroll: true });
        closeContextMenu();
        host.routes.clearRouteDrop();
        lastBoardClick = null;
        drag = {
          type: "selection", sx: ev.clientX, sy: ev.clientY, moved: 0,
          additive: ev.ctrlKey || ev.metaKey, initialIds: [], initialLabelIds: [],
          initialPinRefs: host.pins.selectionRefs()
        };
        return;
      }
      if (!host.linkPlacement && !ev.altKey
          && ev.target.closest(".jn-note-body a[href], .jn-note-body input[type=\"checkbox\"]")) return;
      if (host.linkPlacement && ev.button === 0 && !ev.target.closest(".jn-context-menu, input, textarea")) {
        ev.preventDefault();
        lastBoardClick = null;
        return;
      }
      if (ev.target.closest(".jn-card input, .jn-card textarea")) return;
      if (ev.target.closest(".jn-context-menu")) return;
      // A plain press does not become a gesture yet: no pointer capture, no preventDefault,
      // so the browser still delivers the native click/dblclick to the card text. Capture is
      // taken once pointermove proves an actual drag (see the pointermove handler).
      host.root.focus({ preventScroll: true });
      closeContextMenu();
      host.routes.clearRouteDrop();
      const cardEl = ev.target.closest(".jn-card");
      const cardLocked = cardEl ? host.isNoteLocked(cardEl.dataset.id) : false;
      const resizeHandle = host.readOnly || cardLocked ? null : ev.target.closest(".jn-card-resize");
      const labelEl = ev.target.closest(".jn-label");
      const stampId = host.readOnly ? null : ev.target.closest("[data-stamp-label-id]")?.dataset.stampLabelId;
      const linkHit = ev.target.closest(".jn-link-hit, .jn-pin-link-hit");
      const pin = host.readOnly ? null : ev.target.closest("[data-pin-index]");
      if (ev.button !== 0 || cardEl || labelEl || linkHit) lastBoardClick = null;

      // Middle mouse always pans, even when the pointer starts over a card, handle, or link.
      if (ev.button === 1) {
        ev.preventDefault();
        capturePointer(ev);
        drag = { type: "pan", pointerId: ev.pointerId, buttonMask: 4, captured: true,
          sx: ev.clientX, sy: ev.clientY, vx: host.view.x, vy: host.view.y, moved: 0 };
      } else if (ev.button !== 0) {
        return;
      } else if (pin) {
        const id = pin.closest("[data-id]").dataset.id;
        if (host.links.linkLocked(host.linksById.get(id))) {
          host._warnLocked();
          return;
        }
        const index = Number(pin.dataset.pinIndex);
        const point = host.threads.get(id)?.pins[index];
        if (!point) return;
        const thread = host.threads.get(id);
        drag = { type: "pin", id, index, ox: point.x, oy: point.y,
          originalPins: Array.isArray(thread?.pins)
            ? thread.pins.map(pin => ({ ...pin })) : null,
          sx: ev.clientX, sy: ev.clientY, moved: 0 };
        host.pinDrag = { id, index, ...point };
        markPinGesture();
        lastBoardClick = null;
      } else if (stampId && cardEl) {
        drag = { type: "attached-stamp", id: stampId, sx: ev.clientX, sy: ev.clientY, moved: 0 };
      } else if (resizeHandle) {
        const id = resizeHandle.closest(".jn-card").dataset.id;
        const el = host.cardEls.get(id);
        const box = host._cardBox(id);
        drag = {
          type: "resize", id, sx: ev.clientX, sy: ev.clientY,
          ow: box.w, oh: box.h, moved: 0, width: box.w, minHeight: box.h
        };
        host.manualPreviewIds.add(id);
        el?.classList.add("jn-sized");
      } else if (cardEl && cardLocked) {
        // A remotely locked note is readable but cannot be selected for any mutation.
        host.selection.setSelection([], null);
        lastBoardClick = null;
        drag = { type: "locked", moved: 0 };
      } else if (cardEl) {
        host.selectedLinkId = null;
        host.selectedLinkIds.clear();
        host.selection.syncLinkSelection();
        const initialLabelIds = [...host.selectedLabelIds];
        host.selection.highlightLabels([]);
        const id = cardEl.dataset.id;
        const initialIds = [...host.selectedNoteIds];
        const selected = host.selectedNoteIds.has(id) ? [...host.selectedNoteIds] : [id];
        if (selected.some(noteId => host.isNoteLocked(noteId))) {
          // A lock can arrive while a group is selected. Reject the whole gesture rather than
          // moving an allowed subset of the selection.
          host._warnLocked();
          drag = { type: "locked", moved: 0 };
          return;
        }
        const origins = new Map(selected.map(noteId => {
          const box = host._cardBox(noteId);
          const stored = host.layout.cards?.[noteId] ?? {};
          return [noteId, {
            x: box.x,
            y: box.y,
            storedX: Number.isFinite(stored.x) ? stored.x : box.x,
            storedY: Number.isFinite(stored.y) ? stored.y : box.y,
            boardId: stored.boardId ?? null,
            origin: stored.autoSizeOrigin ? { ...stored.autoSizeOrigin } : null
          }];
        }));
        if (!host.selectedNoteIds.has(id)) {
          host.selectedNoteIds = new Set([id]);
          host.selectedNoteId = id;
          host.selectedPinRefs.clear();
          host.pins.syncSelection();
          for (const [noteId, el] of host.cardEls) el.classList.toggle("selected", noteId === id);
          host.selection.syncSelectionBar();
          host.callbacks.onSelectNote?.(id);
        }
        // Free pins selected with this note group move by the same world delta. Attached pins
        // already follow their card and are never tracked as independent pin selections.
        const pinOrigins = new Map();
        for (const ref of host.selectedPinRefs) {
          const pinId = ref.startsWith("p:") ? ref.slice(2) : "";
          const data = pinId ? host.layout.pins?.[pinId] : null;
          if (!data || data.noteId) continue;
          const point = host.pins.point(ref);
          if (point) pinOrigins.set(ref, { x: point.x, y: point.y, boardId: data.boardId ?? null });
        }
        drag = {
          type: "card", id, ids: selected, origins, pinOrigins,
          pointerId: ev.pointerId,
          toggle: ev.ctrlKey || ev.metaKey, initialIds, initialLabelIds,
          sx: ev.clientX, sy: ev.clientY, moved: 0, readOnly: host.readOnly
        };
      } else if (labelEl) {
        const id = labelEl.dataset.id;
        const data = host.layout.labels?.[id] ?? { x: 0, y: 0 };
        drag = { type: "label", id, sx: ev.clientX, sy: ev.clientY, ox: data.x, oy: data.y,
          pointerId: ev.pointerId,
          boardId: data.boardId ?? null, moved: 0,
          toggle: ev.ctrlKey || ev.metaKey, readOnly: host.readOnly };
      } else if (linkHit) {
        const id = linkHit.dataset.id;
        if (host.links.linkLocked(host.linksById.get(id))) {
          host._warnLocked();
          return;
        }
        const motion = host.threads.get(id)?.motion;
        drag = { type: "link", id, sx: ev.clientX, sy: ev.clientY, moved: 0, x: motion?.x ?? 0, y: motion?.y ?? 0,
          toggle: ev.ctrlKey || ev.metaKey,
          readOnly: host.readOnly };
      } else {
        drag = {
          type: "selection", sx: ev.clientX, sy: ev.clientY, moved: 0,
          additive: ev.ctrlKey || ev.metaKey, initialIds: [...host.selectedNoteIds],
          initialLabelIds: [...host.selectedLabelIds], initialPinRefs: [...host.selectedPinRefs],
          initialLinkIds: [...host.selectedLinkIds]
        };
      }
    });

    host.root.addEventListener("pointermove", ev => {
      host.lastPointer = { x: ev.clientX, y: ev.clientY };
      if (ev.buttons) host.cancelCameraTravel?.({ commit: true, reason: "pointer" });
      if (host.pinInteraction && drag?.type !== "pan") host.viewport.startEdgePan();
      if (host.pinInteraction && drag?.type !== "pan") {
        // Do not call elementFromPoint during a pin drag: it can force a synchronous layout
        // before the ghost's new transform is painted. The target under the captured pointer is
        // enough for hover state here.
        host.hoverPinRef = ev.target.closest?.("[data-pin-ref]")?.dataset.pinRef ?? null;
        // Only an active press is a gesture; the armed thread preview after a single click still
        // follows the pointer and must not keep refreshing the board-menu suppression window.
        if (host.pinInteraction.press) markPinGesture();
        const press = host.pinInteraction.press;
        if (press) {
          press.moved = Math.max(press.moved,
            Math.abs(ev.clientX - press.sx) + Math.abs(ev.clientY - press.sy));
          // A real pin gesture owns the pointer now; a click on the pin did not.
          if (press.moved > DRAG_THRESHOLD && !press.captured) {
            capturePointer(ev);
            press.captured = true;
          }
        }
        updatePinInteraction(ev);
        return;
      }
      // Manual pan, card/group drag and resize move geometry under a stationary pointer; a synchronous
      // elementFromPoint here would force layout on every pointermove. Clear/keep the captured
      // target hover while moving and restore it once from the final pointer on release.
      const pointedPin = hoverPinFromEvent(ev, { hitTest: !suppressesHoverHitTest(drag?.type) });
      host.hoverPinRef = pointedPin?.dataset.pinRef ?? null;
      if (host.linkPlacement) {
        const world = host.viewport.toWorld(ev.clientX, ev.clientY);
        const target = linkTargetForEvent(ev, world);
        updateLinkTargetPreview(target);
        const nodes = host.linkPlacement.nodes ?? [];
        if (nodes.length) {
          let end = { ...world, nx: 0, ny: 0 };
          if (target && target.kind !== "draftPin" && target.point) {
            end = { ...target.point, nx: target.point.nx ?? 0, ny: target.point.ny ?? 0 };
          }
          updateFreeLinkPreview(end);
        }
      }
      if (!drag) return;
      if (drag.pointerId != null && ev.pointerId != null && ev.pointerId !== drag.pointerId) return;
      if (drag.type === "pan") {
        if (ev.pointerId !== drag.pointerId) return;
        // A release outside the canvas can be missed if capture never took or was interrupted.
        if (!(ev.buttons & drag.buttonMask)) {
          const gesture = drag;
          drag = null;
          finishPanGesture();
          restoreHoverAfterGesture(gesture, ev);
          return;
        }
      }
      const dx = ev.clientX - (drag.sx ?? ev.clientX), dy = ev.clientY - (drag.sy ?? ev.clientY);
      drag.moved = Math.max(drag.moved, Math.abs(dx) + Math.abs(dy));
      // Primary-button gestures wait until the pointer moves. Capturing on press would
      // retarget native clicks and double-clicks to the canvas root.
      if (drag.moved > DRAG_THRESHOLD && !drag.captured && !drag.readOnly) {
        capturePointer(ev);
        drag.captured = true;
      }

      if (drag.type === "resize") {
        const el = host.cardEls.get(drag.id);
        const sizing = clampManualSizing({
          width: drag.ow + dx / host.view.k,
          minHeight: drag.oh + dy / host.view.k
        });
        if (!sizing) return;
        drag.width = sizing.width;
        drag.minHeight = sizing.minHeight;
        el.style.maxWidth = "";
        el.style.width = `${sizing.width}px`;
        el.style.minHeight = `${sizing.minHeight}px`;
        el.classList.add("jn-sized");
        // Write styles synchronously, then measure the actual paper box once in the frame.
        // That keeps content taller than minHeight from drifting the main pin without forcing
        // layout on every pointermove.
        scheduleResizePreview(drag);
        host.links.queueLinkDraw();
      } else if (drag.type === "pin-selection") {
        if (drag.moved > DRAG_THRESHOLD) {
          if (!drag.locked) suspendMovedCardsFade(drag, drag.origins?.keys?.());
          const merge = previewPinMerge(drag, drag.ref, ev);
          if (merge && !mergeHighlight) host.pins.restoreGroupDrag(drag);
          if (!merge) host.pins.previewGroupDrag(drag, ev);
          showPinMerge(merge);
        }
      } else if (drag.type === "card") {
        if (drag.readOnly) return;
        // Below the drag threshold this is still a click or double-click: do not move the
        // card, queue geometry, suppress artwork, update routes or mark an invalid preview.
        if (drag.moved <= DRAG_THRESHOLD) return;
        suspendMovedCardsFade(drag, drag.ids);
        const worldDx = dx / host.view.k, worldDy = dy / host.view.k;
        for (const id of drag.ids) {
          const el = host.cardEls.get(id);
          const origin = drag.origins.get(id);
          el.style.left = `${origin.x + worldDx}px`;
          el.style.top = `${origin.y + worldDy}px`;
        }
        if (drag.pinOrigins?.size) {
          host.groupPinOverrides = new Map([...drag.pinOrigins].map(([ref, origin]) => [
            ref, { x: origin.x + worldDx, y: origin.y + worldDy,
              nx: 0, ny: 0, movable: true }
          ]));
        }
        setMotionInvalidCards(host, drag.ids,
          !layoutMotionPlacementValid(host.layout, cardDragMotions(drag, worldDx, worldDy)));
        // This redraw is deliberately local-only. The write is sent after pointerup, so
        // other clients see one final movement while the dragging client gets a fluid preview.
        host.links.queueLinkDraw();
        host.routes.updateRouteDropTarget(drag, ev, DRAG_THRESHOLD);
      } else if (drag.type === "label") {
        if (drag.readOnly) return;
        const el = host.labelEls.get(drag.id);
        const x = drag.ox + dx / host.view.k, y = drag.oy + dy / host.view.k;
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
      } else if (drag.type === "pin" && drag.moved > DRAG_THRESHOLD) {
        const thread = host.threads.get(drag.id);
        if (!thread) return;
        const move = { id: drag.id, index: drag.index, x: drag.ox + dx / host.view.k, y: drag.oy + dy / host.view.k };
        const pins = moveThreadPin(thread.pins, move);
        if (!pins) return;
        host.pinDrag = move;
        thread.pins = pins;
        host.links.ensureThreadMaskContains(move, host._boxMap());
        host.links.paintThread(drag.id, thread);
      } else if (drag.type === "link" && THREAD_SPRING_ANIMATION
        && !drag.readOnly && drag.moved > DRAG_THRESHOLD) {
        const thread = host.threads.get(drag.id);
        if (!thread) return;
        host.movingThreads.delete(drag.id);
        thread.motion.pull(drag.x + dx / host.view.k, drag.y + dy / host.view.k,
          Math.hypot(thread.end.x - thread.start.x, thread.end.y - thread.start.y));
        host.links.paintThread(drag.id, thread);
      } else if (drag.type === "pan" && drag.moved > DRAG_THRESHOLD) {
        drag.lastDx = dx;
        drag.lastDy = dy;
        host.hasCentered = true;
        host.viewUserInitiated = true;
        host.view.x = drag.vx + dx;
        host.view.y = drag.vy + dy;
        host.viewport.applyTransform({ pan: true });
        host._noteCameraIntervention?.("pan");
      } else if (drag.type === "selection") {
        host.selection.showSelectionBox(drag.sx, drag.sy, ev.clientX, ev.clientY);
      }
    });

    const finishDrag = ev => {
      if (host.pinInteraction?.press) {
        markPinGesture();
        lastBoardClick = null;
        const state = host.pinInteraction;
        restoreMovedCardsFade(state.groupDrag, { sync: false });
        const press = state.press;
        state.press = null;
        const merge = ev.type === "pointerup" && press.canMerge ? confirmedPinMerge(press, state.sourceRef, ev) : null;
        if (merge) {
          if (state.groupDrag) host.pins.restoreGroupDrag(state.groupDrag);
          cancelPinInteraction();
          void mergePin(state.sourceRef, merge);
        } else if (ev.type !== "pointerup") {
          if (state.groupDrag) host.pins.restoreGroupDrag(state.groupDrag);
          cancelPinInteraction();
        } else if (state.mode === "move" || state.mode === "move-owner") {
          if (press.moved > DRAG_THRESHOLD || press.finish) finishPinMove(ev);
          else updatePinInteraction(ev);
        } else if (press.moved > DRAG_THRESHOLD || press.finish) finishPinConnection(ev);
        else {
          // A plain first click arms the thread. Selection feedback already happened on press;
          // the on-pin appearance popover deliberately never opens from a tap.
          updatePinInteraction(ev);
        }
        return;
      }
      if (!drag) return;
      const wasPan = drag.type === "pan";
      if (drag.pointerId != null && ev.pointerId != null && ev.pointerId !== drag.pointerId) return;
      if (wasPan && ev.pointerId !== drag.pointerId) return;
      if (ev.type !== "pointerup") {
        return cancelActiveGesture();
      }
      if (drag.type === "card") setMotionInvalidCards(host, drag.ids, false);
      if (drag.type === "resize") flushResizePreview(drag);
      const wasClick = drag.moved <= DRAG_THRESHOLD;
      if (drag.type === "resize" && !wasClick) host.links.flushLinkDraw();

      if (drag.type === "place-pin") {
        if (wasClick && ev.type === "pointerup") {
          const point = host.viewport.toWorld(ev.clientX, ev.clientY);
          // Prefer the note under the original press. Re-hit-testing on pointerup can land on a
          // neighbouring/overlapping card or a pin and make the same edge click materialize on a
          // different note's middle. Re-measure that note first: a stale size cache turns an edge
          // click into a normalized middle coordinate.
          const noteId = drag.noteId || hitCanvas(ev).noteId;
          if (noteId) host.cardSizes.delete(noteId);
          const box = noteId ? host._cardBox(noteId) : null;
          let local = box ? cardNormalizedPoint(box, point) : point;
          if (box && local) {
            const edge = cardEdgeAt(box, point);
            if (edge.distance * host.view.k <= 10) {
              local = { ...edge.point };
            }
          }
          if (local) {
            if (noteId && typeof host.callbacks.onAddCardAnchor === "function") {
              // Note pins are card anchors, the same attachment created by dragging a free pin
              // onto a note. They keep normalized coordinates and move with their owner.
              host.callbacks.onAddCardAnchor(noteId, { kind: "minor", x: local.x, y: local.y });
            } else {
              host.callbacks.onBoardPinAction?.({ type: "add", noteId, x: local.x, y: local.y });
            }
          }
        }
      } else if (drag.type === "pin") {
        markPinGesture();
        lastBoardClick = null;
        const move = host.pinDrag;
        host.pinDrag = null;
        const link = host.linksById.get(drag.id);
        if (move && link && !wasClick && ev.type === "pointerup") {
          host.callbacks.onUpdateLink?.(link.sourceId, link.id, { pinMove: { index: move.index, x: move.x, y: move.y } });
        } else if (!wasClick) {
          host.links.flushLinkDraw();
        }
      } else if (drag.type === "pin-selection") {
        if (!wasClick) restoreMovedCardsFade(drag, { sync: false });
        const merge = !wasClick ? confirmedPinMerge(drag, drag.ref, ev) : null;
        showPinMerge(null);
        if (merge) {
          host.pins.restoreGroupDrag(drag);
          void mergePin(drag.ref, merge);
        } else if (ev.type !== "pointerup") host.pins.restoreGroupDrag(drag);
        else if (wasClick) host.pins.applyClick(drag.ref, drag.additive);
        else {
          void host.pins.commitGroupDrag(drag, ev);
          // commitGroupDrag installs the final pointerup preview synchronously before awaiting
          // the write, so one synchronous flush settles final geometry and the restored mask.
          host.links.flushLinkDraw();
        }
      } else if (drag.type === "card") {
        if (wasClick) {
          if (drag.toggle) {
            const ids = new Set(drag.initialIds ?? host.selectedNoteIds);
            if (ids.has(drag.id)) ids.delete(drag.id); else ids.add(drag.id);
            const next = [...ids];
            host.selection.setSelection(next, next.length === 1 && !drag.initialLabelIds.length ? next[0] : null, drag.initialLabelIds);
          } else {
            host.selection.setSelection([drag.id], drag.id);
          }
        } else {
          if (drag.readOnly) {
            restoreMovedCardsFade(drag, { sync: false });
            const gesture = drag;
            drag = null;
            host.routes.clearRouteDrop?.();
            host.links.flushLinkDraw();
            restoreHoverAfterGesture(gesture, ev);
            return;
          }
          const worldDx=(ev.clientX-drag.sx)/host.view.k;
          const worldDy=(ev.clientY-drag.sy)/host.view.k;
          const moves = drag.ids.map(id => {
            const start=drag.origins.get(id);
            return {noteId:id,x:start.storedX+worldDx,y:start.storedY+worldDy};
          });
          const motions = cardDragMotions(drag, worldDx, worldDy);
          if (!planLayoutMotion(host.layout, motions)) {
            const reason = layoutMotionRejectionReason(host.layout, motions) ?? "invalid";
            cancelActiveGesture();
            notifyMotionRejection(motions, reason);
            return;
          }
          for (const [id,start] of drag.origins) {
            const el=host.cardEls.get(id);
            if (el) {el.style.left=`${start.x+worldDx}px`;el.style.top=`${start.y+worldDy}px`;}
          }
          for (const [ref,start] of drag.pinOrigins ?? []) host.groupPinOverrides.set(ref,
            {x:start.x+worldDx,y:start.y+worldDy,nx:0,ny:0,movable:true});
          // Settle the final pointerup position and restored mask before any async write.
          restoreMovedCardsFade(drag, { sync: false });
          host.links.flushLinkDraw();
          const previewToken=beginLayoutMotionPreview(host,motions);
          host.routes.updateRouteDropTarget(drag, ev, DRAG_THRESHOLD);
          const route = host.routeDrop && drag.ids.length === 1
            ? { linkId: host.routeDrop.linkId, noteId: drag.id,
              clientX: ev.clientX, clientY: ev.clientY } : null;
          let submit;
          try { submit = host.callbacks.onLayoutMotion
            ? host.callbacks.onLayoutMotion(motions)
            : (async () => {
              const notes = moves.length > 1 ? [host.callbacks.onMoveCards?.(moves)]
                : moves.map(move => host.callbacks.onMoveCard?.(move.noteId, move.x, move.y));
              if (notes.some(result => result === false)) return false;
              if (notes.some(result => result && typeof result.then === 'function')
                  && (await Promise.all(notes)).some(result => result === false)) return false;
              const pins = motions.filter(motion => motion.kind === 'pins')
                .map(motion => host.callbacks.onBoardPinAction?.({ type:'move',
                  ref:`p:${motion.id}`,noteId:'',x:motion.x,y:motion.y }));
              if (pins.some(result => result && typeof result.then === 'function'))
                return (await Promise.all(pins)).every(result => result !== false);
              return pins.every(result => result !== false);
            })();
          } catch (error) { submit = Promise.reject(error); }
          void Promise.resolve(submit).then(ok => {
            if (ok !== true) throw new Error('rejected');
            if (!planLayoutMotion(host.layout,motions)) reconcileLayoutMotion(host,motions,previewToken);
            else globalThis.setTimeout(()=>reconcileLayoutMotion(host,motions,previewToken),2000)?.unref?.();
            if (route && typeof host.callbacks.onRouteNoteOnLink === 'function')
              host.routes.openRouteChooser(route);
          }).catch(() => {
            const locked = motions.some(motion => motion.kind === "cards"
              && host.isNoteLocked(motion.id));
            reconcileLayoutMotion(host,motions,previewToken);
            notifyMotionRejection(motions, locked ? "locked"
              : layoutMotionRejectionReason(host.layout, motions));
          });
          host.routes.clearRouteDrop();
        }
      } else if (drag.type === "resize" && !wasClick) {
        if (host.isNoteLocked(drag.id)) {
          host._warnLocked();
          return cancelActiveGesture();
        } else {
          host.callbacks.onResizeCard?.(drag.id, drag.width ?? drag.ow, drag.minHeight ?? drag.oh);
        }
      } else if (drag.type === "resize" && wasClick) {
        host.manualPreviewIds.delete(drag.id);
      } else if (drag.type === "attached-stamp" && wasClick) {
        host.selection.selectLabel(drag.id);
      } else if (drag.type === "label") {
        if (wasClick && drag.toggle) {
          const labels = new Set(host.selectedLabelIds);
          if (labels.has(drag.id)) labels.delete(drag.id);
          else labels.add(drag.id);
          const notes = host.getSelectedNoteIds();
          host.selection.setSelection(notes, notes.length === 1 && !labels.size ? notes[0] : null, labels);
          lastLabelClick = null;
          drag = null;
          return;
        }
        host.selection.selectLabel(drag.id);
        if (wasClick) {
          const { id } = drag;
          const now = Date.now();
          if (!drag.readOnly && !stampUrl(host.layout.labels?.[id]?.stamp)
              && lastLabelClick?.id === id && now - lastLabelClick.at < 420) {
            host.callbacks.onEditLabel(id);
            lastLabelClick = null;
          } else lastLabelClick = { id, at: now };
        } else if (!drag.readOnly) {
          const el = host.labelEls.get(drag.id);
          const motions = [{ kind: 'labels', id: drag.id,
            x: drag.ox+(ev.clientX-drag.sx)/host.view.k,
            y: drag.oy+(ev.clientY-drag.sy)/host.view.k,
            expected: { x: drag.ox, y: drag.oy, boardId: drag.boardId } }];
          if (!planLayoutMotion(host.layout, motions)) {
            reconcileLayoutMotion(host,motions,null,{allowActive:true});
            notifyMotionRejection(motions, layoutMotionRejectionReason(host.layout, motions) ?? "invalid");
          } else {
            el.style.left=`${motions[0].x}px`;el.style.top=`${motions[0].y}px`;
            const previewToken=beginLayoutMotionPreview(host,motions);
            let submit;
            try { submit = host.callbacks.onLayoutMotion
              ? host.callbacks.onLayoutMotion(motions)
              : host.callbacks.onMoveLabel?.(drag.id, motions[0].x, motions[0].y) ?? true;
            } catch (error) { submit = Promise.reject(error); }
            void Promise.resolve(submit).then(ok => {
            if (ok !== true || !planLayoutMotion(host.layout,motions))
              reconcileLayoutMotion(host,motions,previewToken);
            else globalThis.setTimeout(()=>reconcileLayoutMotion(host,motions,previewToken),2000)?.unref?.();
            if (ok !== true) notifyMotionRejection(motions,
              layoutMotionRejectionReason(host.layout, motions));
            }).catch(() => {
              reconcileLayoutMotion(host,motions,previewToken);
              notifyMotionRejection(motions, layoutMotionRejectionReason(host.layout, motions));
            });
          }
        }
      } else if (drag.type === "link" && !wasClick) {
        host.lastLinkClick = null;
        if (drag.readOnly) { drag = null; return; }
        const thread = host.threads.get(drag.id);
        if (thread?.motion.moving) {
          if (!THREAD_SPRING_ANIMATION
              || host.root.ownerDocument.defaultView.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
            thread.motion.retarget(thread.start, thread.end, false);
            host.links.paintThread(drag.id, thread);
          } else {
            host.movingThreads.add(drag.id);
            host.links.requestThreadFrame();
          }
        }
      } else if (drag.type === "link" && ev.type === "pointerup") {
        const now = Date.now();
        if (host.lastLinkClick?.id === drag.id && now - host.lastLinkClick.at < 420) {
          const link = host.linksById.get(drag.id);
          if (link && !drag.readOnly) host.selection.requestDeleteLink(link);
          host.lastLinkClick = null;
          host.selectedLinkId = null;
          host.selectedLinkIds.clear();
          host.selection.syncLinkSelection();
        } else {
          host.selection.highlightLabels([]);
          host.lastLinkClick = { id: drag.id, at: now };
          const links = new Set(drag.toggle ? host.selectedLinkIds : []);
          if (drag.toggle && links.has(drag.id)) links.delete(drag.id);
          else links.add(drag.id);
          host.selection.setSelection(drag.toggle ? [...host.selectedNoteIds] : [], null,
            [], drag.toggle ? [...host.selectedPinRefs] : [], [...links]);
        }
      } else if (drag.type === "selection") {
        host.selection.finishSelection(drag, ev.clientX, ev.clientY);
        // Pointer capture can retarget native dblclick. Count consecutive empty-board clicks
        // here, in the same place as the card and label double-click gestures.
        if (wasClick && !drag.additive && ev.type === "pointerup") {
          const now = Date.now();
          recentBoardTaps.push({ at: now, x: ev.clientX, y: ev.clientY });
          if (recentBoardTaps.length > 2) recentBoardTaps.shift();
          if (lastBoardClick && now - lastBoardClick.at < BOARD_DOUBLE_CLICK_MS
              && Math.hypot(ev.clientX - lastBoardClick.x, ev.clientY - lastBoardClick.y) <= 8) {
            openBoardMenu(ev);
            lastBoardClick = null;
            recentBoardTaps = [];
          } else lastBoardClick = { at: now, x: ev.clientX, y: ev.clientY };
        } else lastBoardClick = null;
      }
      if (ev.type !== "pointerup") host.routes.clearRouteDrop();
      const finishedGesture = drag;
      drag = null;
      if (suppressesHoverHitTest(finishedGesture.type)) {
        restoreHoverAfterGesture(finishedGesture, ev);
      }
      if (wasPan) {
        finishPanGesture();
        if (finishedGesture.rightClick && wasClick && ev.type === "pointerup") {
          backOutFromSecondaryClick(ev);
        }
      }
    };
    host.root.addEventListener("pointerup", finishDrag);
    host.root.addEventListener("pointercancel", finishDrag);
    host.root.addEventListener("lostpointercapture", ev => {
      if (ev.target === host.root && (host.pinInteraction?.press?.captured
          || drag?.type === "pin-selection" || drag?.type === "resize" || drag?.type === "pan"
          || drag?.type === 'card' || drag?.type === 'label')) {
        finishDrag(ev);
      }
    });
    host.root.addEventListener("contextmenu", ev => {
      const boardName = ev.target.closest?.(".jn-board-name")
        && !ev.target.closest?.("input, textarea, select, [contenteditable]");
      if (isProtectedUiTarget(ev.target) && !boardName) return;
      if (ev.target.closest(PATCH_NOTES_SELECTOR)) {
        ev.preventDefault();
        return;
      }
      if (ev.target.closest(".jn-floating-toolbar, .jn-floating-popover")) {
        ev.preventDefault();
        return;
      }
      // The browser menu is always suppressed. Tool back-out is decided on pointer release,
      // never on this native tail event.
      ev.preventDefault();
      ev.stopPropagation();
    });
    host.root.addEventListener("auxclick", ev => {
      if (ev.button === 1) ev.preventDefault();
    });

    host.root.addEventListener("dblclick", ev => {
      if (isProtectedUiTarget(ev.target)) return;
      if (host.selectBoardsOnly) return;
      if (consumesNativeTail(ev)) {
        lastBoardClick = null;
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if (ev.target.closest(PATCH_NOTES_SELECTOR)) return;
      if (ev.target.closest(".jn-floating-toolbar, .jn-floating-popover")) return;
      // Pointer capture used to retarget the native double click to `.jn-canvas`. Hit-test the
      // screen point so the card text under the cursor still opens the editor, while editor,
      // history, recovery and other modal surfaces never fall through to the board.
      const layers = host.root.ownerDocument.elementsFromPoint?.(ev.clientX, ev.clientY) ?? [ev.target];
      if (layers.some(element => isProtectedUiTarget(element))) return;
      if (layers.some(element => element.closest?.("[data-pin-ref]"))
          || ev.target.closest("[data-pin-ref]")) return;
      if (layers.some(element => element.closest?.("[data-stamp-label-id], .jn-label"))
          || ev.target.closest("[data-stamp-label-id], .jn-label")) return;
      const layerCard = layers
        .map(element => element.closest?.(".jn-card"))
        .find(card => card && !isProtectedUiTarget(card));
      const targetCard = ev.target.closest(".jn-card") ?? layerCard ?? null;
      // A placeholder click already opened the editor and selected that slot; a following
      // native double click must not reopen the note and discard that selection.
      if (ev.target.closest?.("[data-jn-placeholder]")
          || layers.some(element => element.closest?.("[data-jn-placeholder]"))) return;
      if (ev.target.closest(".jn-card-resize") || layers.some(element => element.closest?.(".jn-card-resize"))) {
        if (host.readOnly) return host._warnReadOnly();
        const id = targetCard?.dataset.id;
        if (!id) return;
        if (host.isNoteLocked(id)) return host._warnLocked();
        host.sizing.previewAutomatic([id]);
        host.callbacks.onAutoSize?.([id]);
        return;
      }
      if (targetCard) {
        if (host.readOnly) return host._warnReadOnly();
        if (host.isNoteLocked(targetCard.dataset.id)) return host._warnLocked();
        ev.preventDefault();
        host._requestEdit(targetCard.dataset.id, { clientX: ev.clientX, clientY: ev.clientY });
        return;
      }
      // The OS may report a native double click wider than our own note-creation window.
      // When two empty-board pointer taps preceded this event too slowly (or too far apart),
      // swallow that native tail instead of opening the board menu.
      {
        const now = Date.now();
        const recent = recentBoardTaps.filter(tap => now - tap.at < 1000);
        recentBoardTaps = [];
        if (recent.length >= 2) {
          const [first, second] = recent.slice(-2);
          if (second.at - first.at >= BOARD_DOUBLE_CLICK_MS
              || Math.hypot(second.x - first.x, second.y - first.y) > 8) {
            lastBoardClick = null;
            ev.preventDefault();
            ev.stopPropagation();
            return;
          }
        }
      }
      openBoardMenu(ev, layers);
    });
  }

  return {
    bind,
    togglePinTool,
    deactivatePinTool,
    toggleLinkTool,
    cancelLinkTool,
    cancelLinkThread,
    cancelPinInteraction,
    clearPendingPinDrop,
    cancelPinToolFromSecondary,
    updatePinInteraction,
    refreshLinkPreviewStyle,
    enterPinsSelectionMode,
    leavePinsSelectionMode,
    cancelActiveGesture,
    flushResizePreview: () => flushResizePreview(drag),
    cancelPendingResize: () => drag?.type === "resize" ? cancelResizeFrame(drag) : false,
    cancelHoverIntent,
    hasActiveGesture,
    activeMotionKeys,
    isDraggingCard: () => (drag?.type === "card" && !drag.readOnly)
      || (drag?.type === "pin-selection" && !drag.locked && (drag.origins?.size ?? 0) > 0)
      || (host.pinInteraction?.mode === "move-owner"
        && !host.pinInteraction.groupDrag?.locked
        && (host.pinInteraction.groupDrag?.origins?.size ?? 0) > 0),
    isPanning: () => drag?.type === "pan"
  };
}
