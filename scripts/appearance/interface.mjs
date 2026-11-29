/**
 * Fixed `--jn-ap-*` token emission and explicit-root binding.
 *
 * This is a thin adapter over `resolve/interface.mjs`: token values are already
 * contrast-corrected there. Binding never discovers roots, styles the document
 * or touches legacy `--jn-*` tokens. `dispose` restores a property only while
 * the value is still the one this binder wrote.
 */
export const TOKEN_PREFIX = "--jn-ap-";

/**
 * Shared token contract consumed by `resolveTokens` and by published-interface
 * validation. Keep these lists complete: they are the full set of tokens the
 * interface binder expects a resolved interface to provide.
 */
export const CORE_TOKENS = Object.freeze([
  "base", "panel", "raised", "control", "text", "mutedText", "border", "accent",
  "onBase", "onPanel", "onRaised", "onControl", "onAccent",
  "onSuccess", "onWarning", "onDanger", "onPrivateWorkspace",
  "hover", "pressed", "selected", "selectedText", "focus", "focusOuter",
  "disabledText", "disabledFill"
]);

export const SURFACE_TOKENS = Object.freeze(["base", "panel", "raised", "control"]);
export const ALPHA_TOKENS = Object.freeze([
  "hover", "pressed", "selected", "disabledText", "disabledFill", "shadow", "backdrop"
]);

const kebab = value => String(value).replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
const tokenName = suffix => `${TOKEN_PREFIX}${suffix}`;

function tokensFrom(input) {
  if (!input || typeof input !== "object") return {};
  if (input.tokens && typeof input.tokens === "object") return input.tokens;
  if (input.value?.tokens && typeof input.value.tokens === "object") return input.value.tokens;
  if (input.value?.interface?.tokens && typeof input.value.interface.tokens === "object") {
    return input.value.interface.tokens;
  }
  if (input.interface?.tokens && typeof input.interface.tokens === "object") {
    return input.interface.tokens;
  }
  return input;
}

function put(tokens, suffix, value) {
  if (typeof value === "string" && value) tokens[tokenName(suffix)] = value;
  else if (typeof value === "number" && Number.isFinite(value)) tokens[tokenName(suffix)] = String(value);
}

/**
 * Flattens a resolved interface value (or its token object) to fixed CSS custom
 * property names. Unknown keys never become arbitrary CSS.
 */
export function resolveTokens(resolvedInterface) {
  const tokens = tokensFrom(resolvedInterface);
  const output = {};

  for (const key of CORE_TOKENS) put(output, kebab(key), tokens[key]);

  for (const [role, value] of Object.entries(tokens.semantic ?? {})) {
    put(output, `semantic-${kebab(role)}`, value);
  }
  for (const key of SURFACE_TOKENS) {
    put(output, `surface-text-${kebab(key)}`, tokens.surfaceText?.[key]);
    put(output, `surface-muted-${kebab(key)}`, tokens.surfaceMuted?.[key]);
    put(output, `surface-border-${kebab(key)}`, tokens.surfaceBorder?.[key]);
    put(output, `surface-focus-${kebab(key)}`, tokens.surfaceFocus?.[key]);
  }

  put(output, "shadow-color", tokens.shadow?.color);
  put(output, "shadow-alpha", tokens.shadow?.alpha);
  put(output, "backdrop-color", tokens.backdrop?.color);
  put(output, "backdrop-alpha", tokens.backdrop?.alpha);

  for (const key of ALPHA_TOKENS) put(output, `alpha-${kebab(key)}`, tokens.alpha?.[key]);

  return Object.freeze(output);
}

function styleOf(root) {
  const style = root?.style ?? root;
  if (!style || typeof style.setProperty !== "function" || typeof style.getPropertyValue !== "function") {
    throw new TypeError("bindRoot requires an element or CSSStyleDeclaration");
  }
  return style;
}

/**
 * Writes tokens to an explicitly supplied root and returns owned lifecycle
 * helpers. Obsolete owned properties are removed/restored on update; disposal
 * only restores properties whose current value still equals this binder's last
 * write, so a later owner is never clobbered.
 */
export function bindRoot(root, resolvedInterface) {
  const style = styleOf(root);
  const owned = new Map();
  let disposed = false;

  const read = name => style.getPropertyValue(name) ?? "";
  const priority = name => (typeof style.getPropertyPriority === "function"
    ? style.getPropertyPriority(name) ?? ""
    : "");

  function restore(name, record) {
    if (read(name) !== record.last) return;
    if (record.original) style.setProperty(name, record.original, record.priority);
    else style.removeProperty(name);
  }

  function apply(input) {
    if (disposed) return;
    const tokens = resolveTokens(input);
    const next = new Set(Object.keys(tokens));

    for (const [name, record] of [...owned]) {
      if (next.has(name)) continue;
      restore(name, record);
      owned.delete(name);
    }

    for (const [name, value] of Object.entries(tokens)) {
      let record = owned.get(name);
      if (!record) {
        record = { original: read(name), priority: priority(name), last: null };
        owned.set(name, record);
      }
      style.setProperty(name, value, "");
      record.last = value;
    }
  }

  apply(resolvedInterface);

  return {
    update(nextResolvedInterface) {
      apply(nextResolvedInterface);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const [name, record] of owned) restore(name, record);
      owned.clear();
    },
    get disposed() { return disposed; }
  };
}
