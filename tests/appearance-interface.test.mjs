import test from "node:test";
import assert from "node:assert/strict";

import { contrastRatio, gamutMap, hexToLab, toLch } from "../scripts/appearance/color.mjs";
import { resolveInterface } from "../scripts/appearance/resolve/interface.mjs";
import { TOKEN_PREFIX, bindRoot, resolveTokens } from "../scripts/appearance/interface.mjs";

const literal = value => ({ type: "literal", value });

function resolve(pathological = {}) {
  const roles = pathological.roles ?? {
    base: literal("#777777"),
    panel: literal("#777777"),
    raised: literal("#777777"),
    control: literal("#777777"),
    text: literal("#777777"),
    mutedText: literal("#777777"),
    border: literal("#777777"),
    accent: literal("#5a2f8f")
  };
  return resolveInterface({
    mode: pathological.mode ?? "dark",
    roles,
    semantic: pathological.semantic ?? {
      success: literal("#1f6b3a"),
      warning: literal("#7a4d00"),
      danger: literal("#8a1f18"),
      privateWorkspace: literal("#4b2b63")
    }
  }, {});
}

function fakeRoot(initial = {}) {
  const values = new Map(Object.entries(initial));
  const priorities = new Map();
  return {
    values,
    style: {
      getPropertyValue(name) { return values.get(name) ?? ""; },
      getPropertyPriority(name) { return priorities.get(name) ?? ""; },
      setProperty(name, value, priority = "") {
        values.set(name, String(value));
        priorities.set(name, priority);
      },
      removeProperty(name) {
        values.delete(name);
        priorities.delete(name);
      }
    }
  };
}

test("pathological text pairs are corrected per surface without rewriting requests", () => {
  const result = resolve();
  const tokens = result.value.tokens;
  assert.equal(result.value.roles.text, "#777777");
  assert.equal(result.value.roles.base, "#777777");

  for (const surface of ["base", "panel", "raised", "control"]) {
    assert.ok(contrastRatio(tokens.text, tokens[surface]) >= 4.5, `text on ${surface}`);
    assert.ok(contrastRatio(tokens.mutedText, tokens[surface]) >= 4.5, `muted on ${surface}`);
    assert.ok(contrastRatio(tokens.surfaceText[surface], tokens[surface]) >= 4.5, `variant on ${surface}`);
    assert.ok(contrastRatio(tokens.border, tokens[surface]) >= 3, `border on ${surface}`);
    assert.ok(contrastRatio(tokens.surfaceBorder[surface], tokens[surface]) >= 3, `border variant on ${surface}`);
    assert.ok(contrastRatio(tokens.surfaceFocus[surface], tokens[surface]) >= 3, `focus variant on ${surface}`);
  }
  assert.ok(contrastRatio(tokens.onAccent, tokens.accent) >= 4.5);
  assert.ok(result.diagnostics.some(entry => entry.code === "contrast-adjusted"));
  assert.ok(contrastRatio(tokens.selectedText, tokens.selected) >= 4.5);
  assert.notEqual(tokens.selected, tokens.focus);
  assert.notEqual(tokens.hover, tokens.pressed);
  assert.equal(tokens.alpha.hover, 0.08);
  assert.equal(tokens.alpha.selected, 0.2);
});

test("semantic fills and their on-colours meet the project ratio", () => {
  const result = resolve();
  const tokens = result.value.tokens;
  for (const role of ["success", "warning", "danger", "privateWorkspace"]) {
    assert.ok(contrastRatio(tokens[`on${role[0].toUpperCase()}${role.slice(1)}`], tokens.semantic[role]) >= 4.5, role);
  }
});

test("impossible multi-surface families report diagnostics and per-surface variants", () => {
  const result = resolve({
    roles: {
      base: literal("#000000"),
      panel: literal("#ffffff"),
      raised: literal("#000000"),
      control: literal("#ffffff"),
      text: literal("#777777"),
      mutedText: literal("#777777"),
      border: literal("#777777"),
      accent: literal("#777777")
    }
  });
  const tokens = result.value.tokens;
  assert.ok(result.diagnostics.some(entry => entry.code === "contrast-adjusted"));
  assert.ok(result.diagnostics.some(entry => entry.path === "/roles/text"));
  assert.notEqual(tokens.surfaceText.base, tokens.surfaceText.panel);
  assert.ok(contrastRatio(tokens.surfaceText.base, tokens.base) >= 4.5);
  assert.ok(contrastRatio(tokens.surfaceText.panel, tokens.panel) >= 4.5);
  assert.ok(contrastRatio(tokens.surfaceBorder.base, tokens.base) >= 3);
  assert.ok(contrastRatio(tokens.surfaceBorder.panel, tokens.panel) >= 3);
});

test("resolveTokens emits only the fixed --jn-ap-* namespace", () => {
  const result = resolve();
  const tokens = resolveTokens(result.value.interface ?? result.value);
  for (const [name, value] of Object.entries(tokens)) {
    assert.ok(name.startsWith(TOKEN_PREFIX), name);
    assert.equal(typeof value, "string");
  }
  assert.equal(tokens[`${TOKEN_PREFIX}base`], result.value.tokens.base);
  assert.equal(tokens[`${TOKEN_PREFIX}on-base`], result.value.tokens.onBase);
  assert.equal(tokens[`${TOKEN_PREFIX}surface-text-panel`], result.value.tokens.surfaceText.panel);
  assert.equal(tokens[`${TOKEN_PREFIX}semantic-success`], result.value.tokens.semantic.success);
  assert.equal(tokens[`${TOKEN_PREFIX}shadow-alpha`], String(result.value.tokens.shadow.alpha));
  assert.equal(tokens[`${TOKEN_PREFIX}alpha-hover`], "0.08");
  // resolveTokens also accepts the interface value directly.
  assert.deepEqual(resolveTokens(result.value), tokens);
});

test("bindRoot tracks ownership, removes obsolete properties and restores safely", () => {
  const root = fakeRoot({ [`${TOKEN_PREFIX}base`]: "#123456" });
  const binding = bindRoot(root, { tokens: { base: "#ff0000", text: "#ffffff" } });

  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}base`), "#ff0000");
  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}text`), "#ffffff");

  binding.update({ tokens: { base: "#00ff00" } });
  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}base`), "#00ff00");
  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}text`), "");

  binding.dispose();
  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}base`), "#123456");
  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}text`), "");
});

test("bindRoot never overwrites a later owner on dispose", () => {
  const root = fakeRoot();
  const binding = bindRoot(root, { tokens: { base: "#ff0000" } });
  root.style.setProperty(`${TOKEN_PREFIX}base`, "#abcdef");
  binding.dispose();
  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}base`), "#abcdef");
});

test("independent bindings restore in reverse ownership order", () => {
  const root = fakeRoot({ [`${TOKEN_PREFIX}base`]: "#111111" });
  const first = bindRoot(root, { tokens: { base: "#ff0000" } });
  const second = bindRoot(root, { tokens: { base: "#0000ff" } });

  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}base`), "#0000ff");
  second.dispose();
  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}base`), "#ff0000");
  first.dispose();
  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}base`), "#111111");
});

test("dispose is idempotent and update after dispose is a no-op", () => {
  const root = fakeRoot();
  const binding = bindRoot(root, { tokens: { base: "#ff0000" } });
  binding.dispose();
  binding.dispose();
  binding.update({ tokens: { base: "#00ff00" } });
  assert.equal(root.style.getPropertyValue(`${TOKEN_PREFIX}base`), "");
});

test("gamut mapping reduces chroma instead of clipping channels", () => {
  const source = { L: 0.55, a: 0.35, b: 0.30 };
  const mapped = gamutMap(source);
  assert.ok(toLch(mapped).C < toLch(source).C, "chroma must be reduced");
  assert.ok(Math.abs(toLch(mapped).h - toLch(source).h) < 1, "hue stays stable");
});

test("live light palettes use OKLab mode and a contrasting focus ring", () => {
  const result = resolveInterface({}, {
    registry: null,
    livePalettes: { viewer: { roles: { surface: "#c8c8c0", accent: "#8a5a2b" } } }
  }, {});
  const direct = resolveInterface({ live: { source: "viewer", surfaceRole: "surface", accentRole: "accent" } }, {
    registry: null,
    livePalettes: { viewer: { roles: { surface: "#c8c8c0", accent: "#8a5a2b" } } }
  }, {});
  assert.ok(hexToLab("#c8c8c0").L >= 0.64);
  assert.equal(direct.value.tokens.alpha.shadow, 0.18);
  assert.ok(contrastRatio(direct.value.tokens.focusOuter, direct.value.tokens.base) >= 3);
  assert.ok(result.value.tokens.focusOuter);
});
