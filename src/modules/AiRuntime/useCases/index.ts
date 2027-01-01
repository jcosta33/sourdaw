// Public contract surface for AiRuntime use cases.
// Re-exports only from within this module.

export { getAiOrganizationHandlers } from './getAiOrganizationHandlers';
export { explainMixHealthReport } from './explainMixHealthReport';
export { mixHealthAnalysis } from './mixHealthAnalysis';
export { beginMixAnalysis } from './beginMixAnalysis';
export { completeMixAnalysis } from './completeMixAnalysis';
export { failMixAnalysis } from './failMixAnalysis';
export { setVoiceStatus } from './setVoiceStatus';
export { setVoiceListeningStatus } from './setVoiceListeningStatus';
export { setVoiceTranscribingStatus } from './setVoiceTranscribingStatus';
export { toggleAiHistoryPanel } from './toggleAiHistoryPanel';
export { recordAiActionGroup } from './recordAiActionGroup';
export { initDiscardedUndoTracking } from './initDiscardedUndoTracking';

export { DEFAULT_WEBLLM_MODEL, WEBLLM_MODELS } from './aiRuntimeQueries/modelInfo';
export { chooseLocalModel } from './aiRuntimeQueries/chooseLocalModel';
export { listOfferedLocalModels } from './aiRuntimeQueries/listOfferedLocalModels';
export { readMachineMemory } from './aiRuntimeQueries/readMachineMemory';
export { HOSTED_REASONING_EFFORTS } from './aiRuntimeQueries/hostedReasoningEfforts';
export { HOSTED_ANTHROPIC_THINKING_MIN_BUDGET_TOKENS } from './aiRuntimeQueries/hostedAnthropicThinking';
export { listHostedAnthropicModels } from './aiRuntimeQueries/listHostedAnthropicModels';
export { getDefaultHostedAnthropicModel } from './aiRuntimeQueries/getDefaultHostedAnthropicModel';
export { isComplexPrompt } from './aiRuntimeQueries/isComplexPrompt';
export { getActiveModelId } from './aiRuntimeQueries/getActiveModelId';
export { streamCloudChatCompletion } from './aiRuntimeQueries/streamCloudChatCompletion';
export { generateWebLlmCompletion } from './aiRuntimeQueries/generateWebLlmCompletion';
export { searchPresets } from './aiRuntimeQueries/searchPresets';
export { getAvailablePresets } from './aiRuntimeQueries/getAvailablePresets';
export { resolvePresetActions } from './aiRuntimeQueries/resolvePresetActions';

export { configureCloudProvider } from './cloudApiManagement/configureCloudProvider';
export { getConfiguredCloudProvider } from './cloudApiManagement/getConfiguredCloudProvider';
export { removeCloudProvider } from './cloudApiManagement/removeCloudProvider';
export { isCloudAvailable } from './cloudApiManagement/isCloudAvailable';

export { getProjectContext } from './getProjectContext';
export { getAiRuntimeProtocolContracts } from './getAiRuntimeProtocolContracts';
export { getAgentCapabilityCatalog } from './getAgentCapabilityCatalog';
export { getRuntimeActionTypes } from './getRuntimeActionTypes';
export { assertCanonicalLlmActionStrategies } from './assertCanonicalLlmActionStrategies';

export { resolveBackend } from './llmOrchestration/backendResolution/helpers';
export { isLlmAvailable } from './llmOrchestration/backendResolution/isLlmAvailable';
export { setAiBackendPreference } from './llmOrchestration/backendResolution/setAiBackendPreference';
export { retryBrowserAiCapabilityCheck } from './retryBrowserAiCapabilityCheck';

export { generateToolCalls } from './llmOrchestration/generateToolCalls';
export { getMidiNoteGenerationToolSchemas } from './getMidiNoteGenerationToolSchemas';
export { requireMidiNoteGenerationToolCall } from './requireMidiNoteGenerationToolCall';

export { initEngine } from './llmOrchestration/lifecycle/initEngine';
export { unloadEngine } from './llmOrchestration/lifecycle/unloadEngine';

export { notifyAiChange } from './notifyAiChange';
export { describePlannedAction } from './describePlannedAction';

export { submitAdmittedPromptRequest } from './submitAdmittedPromptRequest';

export { configureAgentResourceLimits } from './configureAgentResourceLimits';

export { injectVoicePromptDraft } from './injectVoicePromptDraft';
export { injectPromptDraft } from './injectPromptDraft';
export { onPromptDraft } from './onPromptDraft';
export { onVoicePromptDraft } from './onVoicePromptDraft';
export { createVoicePromptDraftAdmission } from './voicePromptDraftAdmission';

export { runAiActionWithToast } from './runAiActionWithToast';

export { isVoiceInputAvailable } from './voiceInput/isVoiceInputAvailable';
export { initializeVoiceInputAvailability } from './voiceInput/initializeVoiceInputAvailability';
export { downloadWhisperModel } from './voiceInput/downloadWhisperModel';
export { toggleVoiceInput } from './voiceToggle/toggleVoiceInput';
export { setVoiceToggleEventBus } from './voiceToggle/voiceToggleEventBus';
export { getAgentExecutionModeAuthority } from './getAgentExecutionModeAuthority';
export { getAgentExecutionModeFailure } from './getAgentExecutionModeFailure';
export { resolveAgentExecutionMode } from './resolveAgentExecutionMode';
export { recoverInterruptedAgentRuns } from './agentRunRecovery';
export { recoverAgentRunPendingEffects } from './recoverAgentRunPendingEffects';
export { recoverRetainedSectionRenderEffects } from './recoverRetainedSectionRenderEffects';
export { agentRunWorkLease } from './agentRunWorkLease';
export { normalizeAgentFailure } from './agentErrorAndSaga';
export { admitAgentRetry } from './admitAgentRetry';
export { admitBoundedAgentCorrection } from './admitBoundedAgentCorrection';
export { createAgentSagaStep } from './createAgentSagaStep';
export { agentRunControls } from './getAgentRunControlProjection';
export { agentRunCancellation } from './cancelAgentRun';
export { cancelActiveAgentRuns } from './cancelActiveAgentRuns';
export { confirmPendingChatActions } from './confirmPendingChatActions';
export { cancelPendingChatActions } from './cancelPendingChatActions';
export { getAgentApprovalView } from './getAgentApprovalView';
export { reproposePendingChatActions } from './reproposePendingChatActions';
export { revertAiActionGroup } from './aiHistoryActions';
export { agentChangeComparison, getAgentChangeComparisonView } from './agentChangeComparison';
export { getProviderRouteView } from './getProviderRouteView';
export { deleteAgentRunArtifacts } from './deleteAgentRunArtifacts';
export { deleteAgentRun } from './deleteAgentRun';
export { getAgentRunSagaProjection } from './getAgentRunSagaProjection';
export { projectAgentRunTelemetry } from './projectAgentRunTelemetry';
export { projectAgentRunDiagnostics } from './projectAgentRunDiagnostics';
export { settleRetainedSectionRenderManualReview } from './settleRetainedSectionRenderManualReview';
export { selectRetainedSectionRenderManualReviews } from './selectRetainedSectionRenderManualReviews';
export { loadAgentReference } from './agentReferenceMeasurement/loadAgentReference';
export { clearAgentReference } from './agentReferenceMeasurement/clearAgentReference';
export { auditionAgentCatalogCandidate } from './agentCatalogAudition/auditionAgentCatalogCandidate';
export { applyAgentAuditionCandidate } from './agentCatalogAudition/applyAgentAuditionCandidate';
export { resolveAgentPreviewDomains } from './agentDomainPreview/resolveAgentPreviewDomains';
export { resolveAgentDomainPreviewSupport } from './agentDomainPreview/resolveAgentDomainPreviewSupport';
export { buildAgentDomainPreviews } from './agentDomainPreview/buildAgentDomainPreviews';
export { startMeasuredPreviewAudition } from './startMeasuredPreviewAudition';
export { stopMeasuredPreviewAudition } from './stopMeasuredPreviewAudition';
export { getMeasuredPreviewAuditionView } from './getMeasuredPreviewAuditionView';

export { getPendingMidiClipPreviewSource } from './getPendingMidiClipPreviewSource';
export { getPendingAudioClipPreviewSource } from './getPendingAudioClipPreviewSource';
export { getPendingGainAutomationPreviewSource } from './getPendingGainAutomationPreviewSource';
