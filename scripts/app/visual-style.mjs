import { projectLegacyNote } from "../appearance/legacy.mjs";
/** Local presentation only. Switching styles never rewrites notes or appearance settings. */
export const VISUAL_STYLE_SETTING = 'visualStyle';
export const CANVAS_COLOR_SETTING = 'canvasColor';
export const CANVAS_COLORS = Object.freeze({
  dark: '#1b1b1d', blue: '#151e2f', slate: '#242832', violet: '#221b2c', green: '#17251f'
});
export function readCanvasColor() {
  try { const id=game.settings.get('fvtt-journalinator',CANVAS_COLOR_SETTING);return Object.hasOwn(CANVAS_COLORS,id)?id:'dark'; }
  catch {return 'dark';}
}
export function applyCanvasColor(root,id=readCanvasColor()) {
  if(!root?.dataset)return;
  const selected=Object.hasOwn(CANVAS_COLORS,id)?id:'dark';
  for(const owned of [root,...root.querySelectorAll('[data-jn-visual-style],.journalinator-root,.jn-canvas')]) {
    owned.dataset.jnCanvasColor=selected;
    owned.style.setProperty('--jn-canvas-color',CANVAS_COLORS[selected]);
    if(owned.matches('.jn-canvas')) {
      owned.style.removeProperty('background-color');
      owned.style.removeProperty('background-image');
      for(const layer of owned.querySelectorAll('.jn-background')) layer.style.removeProperty('display');
    }
    owned.dataset.jnCanvasGrid = String(readCanvasGrid());
  }
  for(const button of root.querySelectorAll('[data-jn-canvas-color-choice]')) {
    button.setAttribute('aria-pressed',String(button.dataset.jnCanvasColorChoice===selected));
  }
}
export function readCanvasGrid() {
  try { return game.settings.get('fvtt-journalinator', 'canvasGrid') ?? true; }
  catch { return true; }
}
export async function setVisualTheme(id, doc) {
  const selected = normalizeVisualStyle(id);
  await game.settings.set('fvtt-journalinator', VISUAL_STYLE_SETTING, selected);
  for (const root of doc.querySelectorAll('[data-jn-visual-style]')) applyVisualStyle(root, selected);
  globalThis.Hooks?.callAll?.('journalinatorVisualThemeChanged', selected);
}
export async function setCanvasGrid(enabled, doc) {
  await game.settings.set('fvtt-journalinator', 'canvasGrid', Boolean(enabled));
  for (const root of doc.querySelectorAll('[data-jn-visual-style]')) applyVisualStyle(root);
}
export const VISUAL_STYLES = Object.freeze(['fantasy', 'standard']);
export function normalizeVisualStyle(id) {
  if (id === 'obsidian') return 'standard';
  if (id === 'amber') return 'fantasy';
  return VISUAL_STYLES.includes(id) ? id : 'fantasy';
}
export function readVisualStyle() {
  try { return normalizeVisualStyle(game.settings.get('fvtt-journalinator', VISUAL_STYLE_SETTING)); }
  catch { return 'fantasy'; }
}
export function applyVisualStyle(root, id = readVisualStyle()) {
  if (!root?.dataset) return;
  const style = normalizeVisualStyle(id);
  // Every owned nested root must change too: a stale inner root used to keep Classic active.
  for (const owned of [root, ...root.querySelectorAll('[data-jn-visual-style],.journalinator-root,.jn-canvas')]) {
    owned.dataset.jnVisualStyle = style;
  }
  applyCanvasColor(root);
  for (const button of root.querySelectorAll('[data-jn-visual-style-choice]')) {
    const active = button.dataset.jnVisualStyleChoice === root.dataset.jnVisualStyle;
    button.setAttribute('aria-pressed', String(active));
    button.classList.toggle('on', active);
  }
}

/** Theme the inherited paper colours, preserving per-note material choices and stored data. */
export function themeNoteAppearance(note, system, style = readVisualStyle()) {
  if (!note || style !== 'standard') return note;
  const legacy = projectLegacyNote(system ?? {}).material;
  const material = { ...note.material };
  const hex = value => String(typeof value === 'string' ? value : value?.value ?? '').toLowerCase();
  const same = (a, b) => hex(a) === hex(b);
  const inheritedPaper = same(material.color, legacy.color) && !material.image?.enabled && !material.texture?.enabled;
  if (inheritedPaper) {
    material.color = '#2b2d35';
    if (same(material.ink, legacy.ink)) material.ink = '#dcdce0';
  }
  return { ...note, material, presentationTheme:'standard', key:`${note.key ?? ''}:standard:${JSON.stringify(material)}` };
}
