// Crumbs/useCases — public contract surface for cross-module use-case access.
// Re-exports only from files within this folder. See docs/architecture/03-typescript-module.md §3.3.

export { acquireCrumbsTelemetry } from './acquireCrumbsTelemetry';
export { retireCrumbsProjectSessions } from './retireCrumbsProjectSessions';
export { commitCrumbsDeviceState } from './commitCrumbsDeviceState';
export { configureCrumbsSampleProjectAccess } from './configureCrumbsSampleProjectAccess';
export { ensureCrumbsInstanceFromProject } from './crumbsLifecycle/ensureCrumbsInstanceFromProject';
export { markCrumbsEngineAttached } from './crumbsLifecycle/markCrumbsEngineAttached';
export { retractEveryCrumbsEngineAttachment } from './crumbsLifecycle/retractEveryCrumbsEngineAttachment';
export { syncCrumbsNativeInstances } from './crumbsLifecycle/syncCrumbsNativeInstances';
export { hydrateCrumbsStateFromProject } from './hydrateCrumbsStateFromProject';
export { initCrumbsDeviceStatePersistence } from './initCrumbsDeviceStatePersistence';
export { reconcileCrumbsDeviceStatesFromProject } from './reconcileCrumbsDeviceStatesFromProject';
export { switchCrumbsMode } from './setCrumbsMode';
export { panicCrumbs } from './panicCrumbs';
export { prepareCrumbsEngine } from './prepareCrumbsEngine';
export { captureCrumbsEngine } from './captureCrumbsEngine';
