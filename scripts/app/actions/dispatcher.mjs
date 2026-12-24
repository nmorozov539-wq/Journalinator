/**
 * Scoped keyboard dispatcher.
 *
 * The dispatcher resolves a key event to one registered action, checks foreground/typing/repeat
 * rules and then invokes that action's command. It never clicks DOM controls and never runs a
 * command twice: a handled event is cancelled immediately in the capture phase.
 */
import { ACTION_RESULT } from "./registry.mjs";
import {
  DEFAULT_BINDING_ACTIONS, bindingMatches, findDuplicateBindings, resolveActionBindings
} from "./keybindings.mjs";

const TEXT_ENTRY_SELECTOR = [
  "input", "textarea", "select", "option",
  "[contenteditable]:not([contenteditable='false'])",
  "prose-mirror", ".ProseMirror", ".editor-content"
].join(", ");

const BOARD_MAP_SELECTOR = ".jn-board-map";
const BOARD_MAP_CONTROL_SELECTOR = ".jn-board-map-core, .jn-board-map-tile";
const BOARD_MAP_NAV_KEYS = new Set([
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"
]);

function isBoardMapTarget(target) {
  return !!target?.closest?.(BOARD_MAP_SELECTOR);
}

function isBoardMapKey(event) {
  const map = event.target?.closest?.(BOARD_MAP_SELECTOR);
  if (!map) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key === "Escape" || event.key === "Alt") return true;
  if (event.key === "Enter" || event.key === "NumpadEnter"
      || event.code === "Enter" || event.code === "NumpadEnter"
      || event.key === " " || event.key === "Spacebar" || event.key === "Space"
      || event.code === "Space") {
    return !!event.target?.closest?.(BOARD_MAP_CONTROL_SELECTOR);
  }
  if (BOARD_MAP_NAV_KEYS.has(event.key)) return true;
  // Digits are local board-map shortcuts only while the open map holds focus.
  if (!event.shiftKey && /^[0-9]$/.test(event.key)) {
    return map.classList?.contains("open") === true;
  }
  return false;
}

export function isTypingTarget(target) {
  return !!target?.closest?.(TEXT_ENTRY_SELECTOR);
}

export function hasNativeTextSelection(target, windowLike = globalThis) {
  if (isTypingTarget(target)) return true;
  const selection = windowLike?.getSelection?.();
  return !!selection && selection.rangeCount > 0 && !selection.isCollapsed;
}

function appIsOpen(host) {
  const root = host?.element;
  return !!(root && root.isConnected === true);
}

function isDocumentLevelTarget(target, doc = globalThis.document) {
  return !target || target === doc?.body || target === doc?.documentElement;
}

function focusInsideApp(host, target) {
  const root = host?.element;
  if (!root?.isConnected && !root?.contains) return false;
  const doc = root.ownerDocument;
  if (isDocumentLevelTarget(target, doc)) {
    const active = doc?.activeElement;
    const effective = active && !isDocumentLevelTarget(active, doc) ? active : target;
    return !!effective && root.contains(effective);
  }
  return root.contains(target);
}

export function createActionDispatcher({
  registry, host, getPreferences = () => null, platform = globalThis.navigator,
  onEscape = null, onEscapePending = null,
  document: doc = globalThis.document, window: win = globalThis
} = {}) {
  let bound = false;
  let cachedBindings = null;
  let cachedPreference = undefined;
  // Deleting a focused card/control can leave DOM focus on <body>. Remember whether the last
  // real user interaction was inside the app so canvas shortcuts still work until the user
  // deliberately clicks or focuses somewhere outside it.
  let lastInteractionInsideApp = false;

  function actions() {
    return registry?.list?.() ?? [];
  }

  function defaults() {
    const values = registry?.defaults?.() ?? {};
    return { ...DEFAULT_BINDING_ACTIONS, ...values };
  }

  function bindings() {
    const preference = getPreferences();
    if (cachedBindings && cachedPreference === preference) return cachedBindings;
    cachedPreference = preference;
    cachedBindings = resolveActionBindings(defaults(), preference);
    return cachedBindings;
  }

  function invalidate() {
    cachedBindings = null;
    cachedPreference = undefined;
  }

  function duplicates() {
    return findDuplicateBindings(actions(), bindings().bindings);
  }

  function candidatesFor(event) {
    const resolved = bindings().bindings;
    const matches = [];
    for (const action of actions()) {
      for (const binding of resolved[action.id] ?? []) {
        if (bindingMatches(binding, event, platform)) {
          matches.push({ action, binding });
          break;
        }
      }
    }
    // A more specific local scope wins over a global registration.
    return matches.sort((a, b) => {
      const rank = value => value === "editor" ? 3 : value === "canvas" ? 2 : value === "global" ? 1 : 0;
      return rank(b.action.scope) - rank(a.action.scope);
    });
  }

  async function dispatch(event, { source = "keyboard" } = {}) {
    if (!event || event.defaultPrevented || event.isComposing) return ACTION_RESULT.NOT_APPLICABLE;
    const directlyInsideApp = focusInsideApp(host, event.target);
    const documentLevel = isDocumentLevelTarget(event.target, doc);
    if (directlyInsideApp) lastInteractionInsideApp = true;
    else if (!documentLevel) lastInteractionInsideApp = false;
    const insideApp = directlyInsideApp
      || (documentLevel && lastInteractionInsideApp && appIsOpen(host));

    if (event.key === "Escape") {
      // A pending tool/menu override (for example Note placement armed with a still-blank
      // editor) may consume Escape even inside a text field; ordinary typing fields keep
      // their native/local Escape handling.
      const pending = typeof onEscapePending === "function" ? onEscapePending(event) === true : false;
      if (isTypingTarget(event.target) && !pending) return ACTION_RESULT.NOT_APPLICABLE;
      // The board map owns Escape/focus return while focus is inside its overlay.
      if (insideApp && isBoardMapTarget(event.target)) return ACTION_RESULT.NOT_APPLICABLE;
      if (typeof onEscape !== "function") return ACTION_RESULT.NOT_APPLICABLE;
      // Escape must be consumed before the async editor close completes, or Foundry could close
      // the foreground window on the same press. Armed tools and open menus also own Escape
      // while the app window is open, even if DOM focus has drifted outside it.
      if (!insideApp && !pending) return ACTION_RESULT.NOT_APPLICABLE;
      if (pending) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      const handled = await onEscape(event);
      if (handled === true || pending) return ACTION_RESULT.HANDLED;
      return ACTION_RESULT.NOT_APPLICABLE;
    }

    // The scoped board map owns its activation, navigation, digit and Alt keys while focus is
    // inside the overlay; other targets keep the same dispatcher behavior.
    if (insideApp && isBoardMapKey(event)) return ACTION_RESULT.NOT_APPLICABLE;

    const typing = isTypingTarget(event.target);
    for (const { action } of candidatesFor(event)) {
      // Typing fields keep their native editing shortcuts and text keys.
      if (typing) continue;
      // Clipboard object commands are driven by native copy/cut/paste events, not keydown.
      if (action.nativeClipboard) continue;
      if (event.repeat && !action.allowRepeat) continue;
      if (action.scope === "global") {
        // Global actions (for example Ctrl/Cmd+N) stay available while the app window is open
        // even when focus is on the Foundry scene or another non-input surface.
        if (!appIsOpen(host)) continue;
      } else if (!insideApp) {
        continue;
      }
      // Consume synchronously: the command may be async, and a later preventDefault would let
      // the browser's default action run for this same key press.
      event.preventDefault();
      event.stopImmediatePropagation();
      const result = await registry.invoke(action.id, {
        event, source, host, action, dispatcher: api
      });
      return result.status;
    }
    return ACTION_RESULT.NOT_APPLICABLE;
  }

  function onKeydown(event) {
    void dispatch(event, { source: "keyboard" });
  }

  function onPointerdown(event) {
    lastInteractionInsideApp = !!host?.element?.contains?.(event.target);
  }

  function onFocusIn(event) {
    const target = event.target;
    if (host?.element?.contains?.(target)) lastInteractionInsideApp = true;
    else if (!isDocumentLevelTarget(target, doc)) lastInteractionInsideApp = false;
  }

  function bind() {
    if (bound || !doc?.addEventListener) return;
    bound = true;
    lastInteractionInsideApp = focusInsideApp(host, doc.activeElement);
    doc.addEventListener("keydown", onKeydown, true);
    doc.addEventListener("pointerdown", onPointerdown, true);
    doc.addEventListener("mousedown", onPointerdown, true);
    doc.addEventListener("focusin", onFocusIn, true);
  }

  function dispose() {
    if (bound) {
      doc?.removeEventListener?.("keydown", onKeydown, true);
      doc?.removeEventListener?.("pointerdown", onPointerdown, true);
      doc?.removeEventListener?.("mousedown", onPointerdown, true);
      doc?.removeEventListener?.("focusin", onFocusIn, true);
    }
    bound = false;
  }

  /** Toolbar/menu entry point; the same command registry used by keyboard dispatch. */
  function invoke(actionId, context = {}) {
    return registry.invoke(actionId, { ...context, source: context.source ?? "toolbar", host, dispatcher: api });
  }

  const api = {
    bind,
    dispose,
    dispatch,
    invoke,
    invalidate,
    duplicates,
    bindings,
    actions,
    isBound: () => bound
  };
  return api;
}
