import { isDirectWriteMode } from "../store/write-mode.mjs";
/** Apply the requested main background once; later explicit viewer choices stay persistent. */
export const WOOD_DEFAULT_SETTING='woodDefaultApplied';
export async function applyDefaultWood({settings,user,activeGM,appearance}={}) {
  const moduleId='fvtt-journalinator';
  if(settings.get(moduleId,WOOD_DEFAULT_SETTING)) return false;
  await settings.set(moduleId,'boardTheme','dark-wood');
  // In direct mode a GM writes the configured layout page locally and does not need a
  // separate active/online GM. Relay mode still limits the default to the active GM.
  const mayWriteShared = user?.isGM && (activeGM?.id===user.id || isDirectWriteMode());
  if(mayWriteShared && appearance?.settings && appearance?.definitions) {
    try {
      const target={kind:'shared-background'};
      const snapshot=await appearance.settings.read(target);
      if(!snapshot || !Number.isInteger(snapshot.revision)) return false;
      const savedBackground=snapshot.stored && typeof snapshot.stored==='object'
        ? snapshot.stored.background : undefined;
      if(savedBackground===undefined || savedBackground===null) {
        const definition=appearance.definitions.get('background','journalinator:background-dark-wood');
        if(!definition) return false;
        const result=await appearance.settings.apply({target,expectedRevision:snapshot.revision,
          patch:{set:{background:{...definition.defaults,definitionId:definition.id,picture:{enabled:false}}},unset:[]}});
        if(result?.ok!==true) return false;
      }
    } catch {
      // A refused/unavailable background write is retried on a later startup without
      // emitting a misleading startup warning; explicit user writes still report errors.
      return false;
    }
  }
  await settings.set(moduleId,WOOD_DEFAULT_SETTING,true);
  return true;
}
