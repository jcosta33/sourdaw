// Public contract surface for PluginHost use-case access across modules.
// Re-exports only from within this module.

export { registerBuiltinFaustDSP } from './faustEngine/builtinDSP';
export { HAMMOND_B3_DRAWBAR_FOOTAGES } from './faustEngine/hammondB3DrawbarFootages';

export { registerFaustDSP } from './faustEngine/registerFaustDSP';
export { compileFaustDSP } from './faustEngine/compileFaustDSP';
export { createFaustNode } from './faustEngine/createFaustNode';
export { isFaustModule } from './faustEngine/isFaustModule';
export { getFaustModuleLatencyMs } from './faustEngine/getFaustModuleLatencyMs';
export { isFaustInstrumentModule } from './faustEngine/isFaustInstrumentModule';

export { getPluginHostHandlers } from './getPluginHostHandlers';

export { listClapAuxOutputs } from './pluginLifecycle/listClapAuxOutputs';
export { listVst3AuxOutputs } from './pluginLifecycle/listVst3AuxOutputs';
export { loadPlugin } from './pluginLifecycle/loadPlugin';
export { unloadPlugin } from './pluginLifecycle/unloadPlugin';
export { unloadPluginCarryingLiveState } from './pluginLifecycle/unloadPluginCarryingLiveState';
export { unloadPluginsBeforeProjectSwitch } from './pluginLifecycle/unloadPluginsBeforeProjectSwitch';
export { settleProjectSwitchPluginTeardown } from './pluginLifecycle/settleProjectSwitchPluginTeardown';
export { forgetRetiredPluginInstances } from './pluginLifecycle/forgetRetiredPluginInstances';
export { readExternalPluginStatesBeforeEngineRetire } from './pluginLifecycle/readExternalPluginStatesBeforeEngineRetire';
export { openPluginGui } from './pluginLifecycle/openPluginGui';
export { closePluginGui } from './pluginLifecycle/closePluginGui';
export { watchPluginStateDirty } from './pluginLifecycle/watchPluginStateDirty';
// The edit shape stays private: a foreign module derives it from this callable,
// which is the module contract, rather than from a type the use case owns.
export { observeExternalPluginParameterEdits } from './pluginLifecycle/observeExternalPluginParameterEdits';
// The report shape stays private too, for the same reason: a foreign module
// derives it from the sink it registers.
export { registerReleasedStripReportSink } from './pluginLifecycle/registerReleasedStripReportSink';
export { setPluginParameter } from './pluginLifecycle/setPluginParameter';
export { editExternalPluginParameter } from './pluginLifecycle/editExternalPluginParameter';
export { refreshExternalPluginParameters } from './pluginLifecycle/refreshExternalPluginParameters';
export { formatExternalPluginParameterValue } from './pluginLifecycle/formatExternalPluginParameterValue';
export { refreshExternalPluginTails } from './pluginLifecycle/refreshExternalPluginTails';
export { setPluginBypass } from './pluginLifecycle/setPluginBypass';
export { readPluginState } from './pluginLifecycle/readPluginState';
export { captureExternalPluginAttachment } from './pluginLifecycle/captureExternalPluginAttachment';
export { readExternalPluginStateForCapture } from './pluginLifecycle/readExternalPluginStateForCapture';
export { restorePluginState } from './pluginLifecycle/restorePluginState';
export { activateExternalPlugin } from './pluginLifecycle/activateExternalPlugin';
export { disarmPluginSafeStartForNextSwitch } from './pluginLifecycle/disarmPluginSafeStartForNextSwitch';
export { enableSafeStartExternalPlugin } from './pluginLifecycle/enableSafeStartExternalPlugin';
export { setPluginSafeStartPolicy } from './pluginLifecycle/setPluginSafeStartPolicy';
export { reconcileExternalPluginState } from './pluginLifecycle/reconcileExternalPluginState';
export { recordAcceptedExternalPluginState } from './pluginLifecycle/recordAcceptedExternalPluginState';
export { clearExternalPluginRestoreFailure } from './pluginLifecycle/clearExternalPluginRestoreFailure';
export { hasUnresolvedExternalPluginRestoreFailure } from './pluginLifecycle/hasUnresolvedExternalPluginRestoreFailure';
export { markExternalPluginEngineAttached } from './pluginLifecycle/markExternalPluginEngineAttached';
export { shouldWarnExternalPluginRestoreFailure } from './pluginLifecycle/shouldWarnExternalPluginRestoreFailure';
export { clearLoadedExternalPlugins } from './pluginLifecycle/clearLoadedExternalPlugins';
export { resetExternalPluginRuntimeForGraphRebuild } from './pluginLifecycle/resetExternalPluginRuntimeForGraphRebuild';
export { beginProjectSessionPluginRetirement } from './pluginLifecycle/beginProjectSessionPluginRetirement';

export { findPluginByName } from './pluginScan/queries';
export { findSupportedPlugin } from './pluginScan/findSupportedPlugin';
export { findScannedPluginForDevice } from './pluginScan/findScannedPluginForDevice';
export { buildPortablePluginId } from './pluginScan/buildPortablePluginId';
export { resolvePluginEditorCapability } from './pluginScan/resolvePluginEditorCapability';
export { SUPPORTED_PLUGIN_FORMATS, isSupportedPluginFormat } from './pluginScan/supportedPluginFormats';
export { getExternalPluginContractVersionForCommand } from './pluginScan/getExternalPluginContractVersionForCommand';
export { getAgentDeviceFactoryManifest } from './getAgentDeviceFactoryManifest';

export { startPluginScan } from './pluginScan/scanning/startPluginScan';
export { cancelPluginScan } from './pluginScan/scanning/cancelPluginScan';
export { addPluginFolder } from './pluginScan/scanning/addPluginFolder';
export { removePluginFolder } from './pluginScan/scanning/removePluginFolder';
export { refreshPluginFolderGrants } from './pluginScan/scanning/refreshPluginFolderGrants';
export { removeScanPath } from './pluginScan/scanning/removeScanPath';

export { observeExternalPluginEditorTouches } from './pluginLifecycle/observeExternalPluginEditorTouches';
export { isExternalPluginEditorActivationCurrent } from './pluginLifecycle/isExternalPluginEditorActivationCurrent';
