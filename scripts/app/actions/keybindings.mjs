/**
 * Pure action-keybinding model.
 *
 * A binding is platform-neutral: `primary` means Cmd on Apple platforms and Ctrl everywhere
 * else. The physical `event.code` is authoritative; `key` is the safe fallback for synthetic
 * events and unusual keyboards. No DOM or Foundry state is read here, so this module is directly
 * testable and can be reused by the hidden binding editor.
 */

export const BINDINGS_VERSION = 1;

const MODIFIER_KEYS = new Set(["Control", "Meta", "Alt", "Shift"]);
const CODE_RE = /^[A-Za-z0-9]+$/;
const MAX_KEY_LENGTH = 32;

/** Apple platforms use Cmd as the primary modifier; everyone else uses Ctrl. */
export function isApplePlatform(navigatorLike = globalThis.navigator) {
  const platform = String(navigatorLike?.userAgentData?.platform ?? navigatorLike?.platform ?? "");
  if (/mac|iphone|ipad|ipod/i.test(platform)) return true;
  // iPadOS reports a desktop UA with a touch screen.
  return /mac/i.test(String(navigatorLike?.userAgent ?? "")) && navigatorLike?.maxTouchPoints > 1;
}

export function primaryLabel(apple = isApplePlatform()) {
  return apple ? "Cmd" : "Ctrl";
}

function safeKey(value) {
  if (typeof value !== "string" || !value || value.length > MAX_KEY_LENGTH) return "";
  if (MODIFIER_KEYS.has(value)) return "";
  return value.length === 1 ? value.toLowerCase() : value;
}

function safeCode(value) {
  if (typeof value !== "string" || !value || value.length > MAX_KEY_LENGTH) return "";
  return CODE_RE.test(value) ? value : "";
}

/** Normalize one stored or recorded binding. Returns null for anything unsafe/incomplete. */
export function normalizeBinding(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const code = safeCode(input.code);
  const key = safeKey(input.key);
  if (!code && !key) return null;
  return {
    primary: input.primary === true,
    shift: input.shift === true,
    alt: input.alt === true,
    ...(code ? { code } : {}),
    ...(key ? { key } : {})
  };
}

/** Read a binding from a keyboard event. Repeats and modifier-only presses are ignored. */
export function bindingFromEvent(event, navigatorLike = globalThis.navigator) {
  if (!event || event.isComposing || event.repeat) return null;
  if (event.key === "Dead" || event.key === "Unidentified") return null;
  if (MODIFIER_KEYS.has(event.key)) return null;
  const primary = isApplePlatform(navigatorLike)
    ? event.metaKey === true
    : event.ctrlKey === true;
  // The non-primary accelerator must be clear, otherwise a Cmd+Ctrl chord is ambiguous.
  const other = isApplePlatform(navigatorLike) ? event.ctrlKey : event.metaKey;
  if (other) return null;
  return normalizeBinding({
    primary,
    shift: event.shiftKey === true,
    alt: event.altKey === true,
    code: event.code,
    key: event.key
  });
}

export function bindingsEqual(a, b) {
  if (!a || !b) return false;
  return a.primary === b.primary
    && a.shift === b.shift
    && a.alt === b.alt
    && (a.code && b.code ? a.code === b.code : a.key.toLowerCase() === b.key.toLowerCase());
}

export function bindingMatches(binding, event, navigatorLike = globalThis.navigator) {
  if (!binding || !event || event.isComposing) return false;
  const primary = isApplePlatform(navigatorLike)
    ? event.metaKey === true
    : event.ctrlKey === true;
  const other = isApplePlatform(navigatorLike) ? event.ctrlKey : event.metaKey;
  if (binding.primary !== primary || other) return false;
  if (binding.shift !== (event.shiftKey === true)) return false;
  if (binding.alt !== (event.altKey === true)) return false;
  if (binding.code && event.code) return binding.code === event.code;
  return !!binding.key && binding.key.toLowerCase() === String(event.key ?? "").toLowerCase();
}

export function bindingLabel(binding, apple = isApplePlatform()) {
  if (!binding) return "";
  const parts = [];
  if (binding.primary) parts.push(primaryLabel(apple));
  if (binding.alt) parts.push("Alt");
  if (binding.shift) parts.push("Shift");
  parts.push(bindingKeyLabel(binding));
  return parts.join("+");
}

function bindingKeyLabel(binding) {
  const code = binding.code ?? "";
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F\d{1,2}$/.test(code)) return code;
  if (code === "Space") return "Space";
  if (code === "Backspace") return "Backspace";
  if (code === "Delete") return "Delete";
  if (code === "Enter" || code === "NumpadEnter") return "Enter";
  if (code === "Escape") return "Escape";
  if (code === "Comma") return ",";
  if (code === "Period") return ".";
  if (code === "Slash") return "/";
  if (code === "Minus") return "-";
  if (code === "Equal") return "=";
  if (code === "BracketLeft") return "[";
  if (code === "BracketRight") return "]";
  if (code === "Backslash") return "\\";
  if (code === "Semicolon") return ";";
  if (code === "Quote") return "'";
  if (code === "Backquote") return "`";
  if (code.startsWith("Numpad")) return code.slice(6);
  return binding.key || code || "";
}

/** Default shortcuts. Every other registered action deliberately starts unbound. */
export const DEFAULT_BINDING_ACTIONS = Object.freeze({
  "selection.all": [{ primary: false, shift: false, alt: false, code: "KeyV", key: "v" }],
  "note.create": [{ primary: true, shift: false, alt: false, code: "KeyN", key: "n" }],
  "search.open": [{ primary: true, shift: false, alt: false, code: "KeyK", key: "k" }],
  "clipboard.copy": [{ primary: true, shift: false, alt: false, code: "KeyC", key: "c" }],
  "clipboard.paste": [{ primary: true, shift: false, alt: false, code: "KeyV", key: "v" }],
  "clipboard.cut": [{ primary: true, shift: false, alt: false, code: "KeyX", key: "x" }],
  "canvas.undo": [{ primary: true, shift: false, alt: false, code: "KeyZ", key: "z" }],
  "canvas.redo": [
    { primary: true, shift: true, alt: false, code: "KeyZ", key: "z" },
    { primary: true, shift: false, alt: false, code: "KeyY", key: "y" }
  ],
  "canvas.delete": [
    { primary: false, shift: false, alt: false, code: "Delete", key: "Delete" },
    { primary: false, shift: false, alt: false, code: "Backspace", key: "Backspace" }
  ],
  "note.editSelected": [
    { primary: false, shift: false, alt: false, code: "Enter", key: "Enter" }
  ]
});

export function cloneBindingList(list) {
  return (Array.isArray(list) ? list : []).map(normalizeBinding).filter(Boolean)
    .map(binding => ({ ...binding }));
}

/** True when two action scopes can receive the same key. */
export function scopesOverlap(a, b) {
  if (a === b) return true;
  if (a === "global" || b === "global") return true;
  return a === "canvas" && b === "canvas";
}

/**
 * Apply version-1 overrides to defaults. Unknown action ids are ignored for dispatch but left in
 * `unknownOverrides` so a caller can preserve them when writing the preference back.
 */
export function resolveActionBindings(defaults, rawPreferences) {
  const raw = rawPreferences && typeof rawPreferences === "object" ? rawPreferences : null;
  const version = Number.isInteger(raw?.version) ? raw.version : BINDINGS_VERSION;
  const unresolved = version === BINDINGS_VERSION && raw?.overrides && typeof raw.overrides === "object"
    ? raw.overrides : {};
  const result = {};
  const unknownOverrides = {};
  for (const [actionId, values] of Object.entries(defaults ?? {})) {
    const override = Object.hasOwn(unresolved, actionId) ? unresolved[actionId] : undefined;
    result[actionId] = override === undefined
      ? cloneBindingList(values)
      : cloneBindingList(override);
  }
  for (const [actionId, values] of Object.entries(unresolved)) {
    if (!Object.hasOwn(defaults ?? {}, actionId)) unknownOverrides[actionId] = values;
  }
  return { version, bindings: result, unknownOverrides, futureVersion: version !== BINDINGS_VERSION };
}

/** Validate and normalize a version-1 preference object without discarding unknown action ids. */
export function normalizePreferences(rawPreferences) {
  const raw = rawPreferences && typeof rawPreferences === "object" ? rawPreferences : {};
  if (Number.isInteger(raw.version) && raw.version !== BINDINGS_VERSION) return raw;
  const overrides = {};
  const source = raw.overrides && typeof raw.overrides === "object" ? raw.overrides : {};
  for (const [actionId, values] of Object.entries(source)) {
    if (typeof actionId !== "string" || !actionId) continue;
    if (!Array.isArray(values)) continue;
    overrides[actionId] = cloneBindingList(values);
  }
  return { version: BINDINGS_VERSION, overrides };
}

/** Build the next preference object from defaults, overrides and preserved unknown ids. */
export function preferencesWithOverrides(rawPreferences, overrides) {
  const raw = rawPreferences && typeof rawPreferences === "object" ? rawPreferences : {};
  if (Number.isInteger(raw.version) && raw.version !== BINDINGS_VERSION) return raw;
  return {
    version: BINDINGS_VERSION,
    overrides: Object.fromEntries(Object.entries(overrides ?? {})
      .map(([id, list]) => [id, cloneBindingList(list)]))
  };
}

/** Exact duplicate chords in overlapping scopes. Unknown/unbound actions are skipped. */
export function findDuplicateBindings(actions, bindings) {
  const list = (Array.isArray(actions) ? actions : [])
    .filter(action => action && typeof action.id === "string")
    .map(action => ({ id: action.id, scope: action.scope ?? "canvas" }));
  const duplicates = [];
  for (let i = 0; i < list.length; i++) {
    const left = list[i];
    for (let j = i + 1; j < list.length; j++) {
      const right = list[j];
      if (!scopesOverlap(left.scope, right.scope)) continue;
      for (const leftBinding of bindings?.[left.id] ?? []) {
        for (const rightBinding of bindings?.[right.id] ?? []) {
          if (bindingsEqual(leftBinding, rightBinding)) {
            duplicates.push({
              binding: { ...leftBinding },
              actionIds: [left.id, right.id]
            });
          }
        }
      }
    }
  }
  return duplicates;
}
