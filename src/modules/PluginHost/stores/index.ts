// Public contract surface for cross-module store access; re-exports only from files in this folder.

export type { PluginScanState } from './pluginScanStore';
export { pluginScanStore, defaultPluginScanState } from './pluginScanStore';
export type { ExternalPluginActivationState, ExternalPluginActivationStatus } from './externalPluginActivationStore';
export { externalPluginActivationStore, defaultExternalPluginActivationState } from './externalPluginActivationStore';
export type { ExternalPluginRestoreFailureState } from './externalPluginRestoreFailureStore';
export {
    externalPluginRestoreFailureStore,
    defaultExternalPluginRestoreFailureState,
} from './externalPluginRestoreFailureStore';
export type { PluginGuiState, PluginGuiStatus } from './pluginGuiStore';
export { pluginGuiStore, defaultPluginGuiState } from './pluginGuiStore';
export type {
    ExternalPluginParameter,
    ExternalPluginParameterSnapshot,
    ExternalPluginParameterState,
} from './externalPluginParameterStore';
export {
    externalPluginParameterStore,
    defaultExternalPluginParameterState,
    readExternalPluginParameterReadIssue,
} from './externalPluginParameterStore';
export type { ExternalPluginTailState } from './externalPluginTailStore';
export { externalPluginTailStore, defaultExternalPluginTailState } from './externalPluginTailStore';
export type { PluginSafeStartPolicy, PluginSafeStartState } from './pluginSafeStartStore';
export { pluginSafeStartStore, defaultPluginSafeStartState } from './pluginSafeStartStore';
