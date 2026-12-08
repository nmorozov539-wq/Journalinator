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
      const standard=owned.dataset.jnVisualStyle==='standard';
      if(standard) {
        owned.style.setProperty('background-color',CANVAS_COLORS[selected],'important');
        owned.style.setProperty('background-image','none','important');
      } else {
        owned.style.removeProperty('background-color');
        owned.style.removeProperty('background-image');
      }
      // The canonical painter is an independent screen-space layer. Suppress it too,
      // including when a persistent canvas is mounted after the app root was styled.
      for(const layer of owned.querySelectorAll('.jn-background')) {
        if(standard)layer.style.setProperty('display','none','important');
        else layer.style.removeProperty('display');
      }
    }
  }
  for(const button of root.querySelectorAll('[data-jn-canvas-color-choice]')) {
    button.setAttribute('aria-pressed',String(button.dataset.jnCanvasColorChoice===selected));
  }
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
export function canvasColorPicker({t,escape,tooltipAttrs}) {
  const label=t('JN.CanvasColor.Title');
  return `<details class="jn-toolbar-dropdown journalinator-canvas-color journalinator-theme" aria-label="${escape(label)}">
    <summary class="jn-toolbar-icon" ${tooltipAttrs(label)}><i class="fa-solid fa-palette" aria-hidden="true"></i></summary>
    <div class="jn-toolbar-panel jn-canvas-color-panel" role="group" aria-label="${escape(label)}">
      ${Object.entries(CANVAS_COLORS).map(([id,color])=>`<button type="button" class="jn-canvas-color-choice" data-jn-canvas-color-choice="${id}" aria-pressed="${readCanvasColor()===id}"><span class="jn-canvas-color-swatch" style="background-color:${color}" aria-hidden="true"></span><span>${escape(t(`JN.CanvasColor.${id}`))}</span></button>`).join('')}
    </div></details>`;
}
export function visualStylePicker({ t, escape, tooltipAttrs }) {
  const label = t('JN.VisualStyle.Title');
  return `<details class="jn-toolbar-dropdown journalinator-visual-style" aria-label="${escape(label)}">
    <summary class="jn-toolbar-icon" ${tooltipAttrs(label)}><i class="fa-solid fa-paintbrush" aria-hidden="true"></i></summary>
    <div class="jn-toolbar-panel jn-visual-style-panel" role="group" aria-label="${escape(label)}">
      ${VISUAL_STYLES.map(id => `<button type="button" class="jn-visual-style-choice" data-jn-visual-style-choice="${id}" aria-pressed="${readVisualStyle() === id}"><span class="jn-style-sample jn-style-sample-${id}" aria-hidden="true"><i></i></span><span>${escape(t(id === 'standard' ? 'JN.VisualStyle.Standard' : 'JN.VisualStyle.Fantasy'))}</span></button>`).join('')}
    </div></details>`;
}
const bound = new WeakSet();
export function bindVisualStylePicker(root,{onStyleChange}={}) {
  applyVisualStyle(root);
  for(const button of root.querySelectorAll('[data-jn-canvas-color-choice]')) {
    if(bound.has(button))continue;bound.add(button);
    button.addEventListener('click',async event=>{
      event.preventDefault();event.stopPropagation();
      const id=button.dataset.jnCanvasColorChoice;if(!Object.hasOwn(CANVAS_COLORS,id))return;
      try {
        await game.settings.set('fvtt-journalinator',CANVAS_COLOR_SETTING,id);
        applyCanvasColor(root,id);
        for(const owned of root.ownerDocument.querySelectorAll('[data-jn-visual-style]')) {
          if(!root.contains(owned)&&owned!==root)applyCanvasColor(owned,id);
        }
        button.closest('details').open=false;
        button.closest('details').querySelector('summary')?.focus({preventScroll:true});
      }catch(error){console.error('Journalinator: canvas colour selection failed',error);}
    });
  }
  for (const button of root.querySelectorAll('[data-jn-visual-style-choice]')) {
    if (bound.has(button)) continue;
    bound.add(button);
    button.addEventListener('click', async event => {
      event.preventDefault();event.stopPropagation();
      const id = button.dataset.jnVisualStyleChoice;
      if (!VISUAL_STYLES.includes(id)) return;
      try {
        await game.settings.set('fvtt-journalinator', VISUAL_STYLE_SETTING, id);
        applyVisualStyle(root, id);
        // Detached Journalinator pickers/dialogs carry their own tokens outside the app root.
        for (const owned of root.ownerDocument.querySelectorAll('[data-jn-visual-style]')) {
          if (!root.contains(owned) && owned !== root) applyVisualStyle(owned, id);
        }
        button.closest('details').open = false;
        button.closest('details').querySelector('summary')?.focus({ preventScroll: true });
        await onStyleChange?.(id);
      } catch (error) { console.error('Journalinator: style selection failed', error); }
    });
  }
}
