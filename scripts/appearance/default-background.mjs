/** Apply the requested main background once; later explicit viewer choices stay persistent. */
export const WOOD_DEFAULT_SETTING='woodDefaultApplied';
export async function applyDefaultWood({settings,user,activeGM,appearance}={}) {
  const moduleId='fvtt-journalinator';
  if(settings.get(moduleId,WOOD_DEFAULT_SETTING)) return false;
  await settings.set(moduleId,'boardTheme','dark-wood');
  if(user?.isGM && activeGM?.id===user.id && appearance?.settings && appearance?.definitions) {
    const target={kind:'shared-background'};
    const snapshot=appearance.settings.read(target);
    const definition=appearance.definitions.get('background','journalinator:background-dark-wood');
    if(!definition || !Number.isInteger(snapshot?.revision)) return false;
    const result=await appearance.settings.apply({target,expectedRevision:snapshot.revision,
      patch:{set:{background:{...definition.defaults,definitionId:definition.id,picture:{enabled:false}}},unset:[]}});
    if(result?.ok!==true) return false;
  }
  await settings.set(moduleId,WOOD_DEFAULT_SETTING,true);
  return true;
}
