// Arrangement/useCases — public contract surface for cross-module use-case access.
// Re-exports only from files within this folder. See docs/architecture/03-typescript-module.md §3.3.

// ── Track ────────────────────────────────────────────────────────────────────

export { addTrack } from './addTrack';
export { setArrangementEventBus } from './arrangementEventBus';
export { hostedPluginProjectIdentity } from './hostedPluginProjectIdentity';
export { createTrack } from './createTrack';
export { getPlannedDisplayTrackState } from './getPlannedDisplayTrackState';
export { normalizeTrack } from './normalizeTrack';
export { nextDefaultTrackName } from './nextDefaultTrackName';
export { removeTrack } from './removeTrack';
export { describeTrackFlatten } from './describeTrackFlatten';
export { describeTrackRemoval } from './describeTrackRemoval';
export { renameTrack } from './renameTrack';
export { reserveNextTrackColorForCommand } from './reserveNextTrackColorForCommand';
export { getDeviceContractVersionForCommand } from './getDeviceContractVersionForCommand';
export { getDeviceManifestProtocolContract } from './getDeviceManifestProtocolContract';
export { getDeviceTypesForCommandDeviceIds } from './getDeviceTypesForCommandDeviceIds';
export { updateTrack } from './updateTrack';
export { getAllTracks } from './getAllTracks';
export { runtimeGraphTopology } from './runtimeGraphTopology';
export { getTrackById } from './getTrackById';
export { getSynthParamsForTrack } from './getSynthParamsForTrack';
export { getTrackStoreState } from './getTrackStoreState';
export { readAudioClipDuplicatePreview } from './clip/readAudioClipDuplicatePreview';
export { getAutomationDeviceDescriptor } from './getAutomationDeviceDescriptor';
export { getAutomationParameterUnavailableReason } from './getAutomationParameterUnavailableReason';
export { getDeviceAutomationUnavailableReason } from './getDeviceAutomationUnavailableReason';
export { acceptsExternalPluginAutomationParameter } from './acceptsExternalPluginAutomationParameter';
export { clampExternalPluginAutomationValue } from './clampExternalPluginAutomationValue';
export { getAutomationParameterRange } from './getAutomationParameterRange';
export { getAutomationParameterUnit } from './getAutomationParameterUnit';
export { getDeviceParameterRange } from './getDeviceParameterRange';
export { getEligibleDeviceParameterValues } from './getEligibleDeviceParameterValues';
export { hydrateTracksForProject } from './hydrateTracksForProject';
export { projectTrackToLiveStrip } from './projectTrackToLiveStrip';
export { restoreTrackSnapshot } from './restoreTrackSnapshot';
export { restoreTrackAtIndex } from './restoreTrackAtIndex';
export { restoreMarkerSnapshot } from './restoreMarkerSnapshot';
export { restoreArrangementMetadataSnapshot } from './restoreArrangementMetadataSnapshot';
export { setTrackState } from './setTrackState';
export { setTrackStoreState } from './setTrackStoreState';
export { resetArrangementStoresForProject } from './resetArrangementStoresForProject';
export { freezeTrack } from './freezeBounce/freezeTrack';
export { createTrackFreezeSourceSignature } from './freezeBounce/createTrackFreezeSourceSignature';
export { resolveBouncedClipEndBeat } from './freezeBounce/resolveBouncedClipEndBeat';
export { cancelFreezeTrack } from './freezeBounce/cancelFreezeTrack';
export { unfreezeTrack } from './freezeBounce/unfreezeTrack';
export { cleanupUnusedFreezeFiles } from './freezeBounce/cleanupUnusedFreezeFiles';
export { admitAgentRenderReceipt } from './freezeBounce/admitAgentRenderReceipt';
export { resolveAgentMeasurementTargets } from './resolveAgentMeasurementTargets';
export { renderAgentMeasurementTarget } from './renderAgentMeasurementTarget';
export { setTrackInput } from './setTrackInput';
export { rearmInputMonitoring } from './rearmInputMonitoring';
export { exportMidiClip } from './exportMidiClip';
export { importMidiFile } from './importMidiFile';
export { importAudioFile } from './importAudioFile';
export { collaborationAssetTransfer } from './collaborationAssetTransfer';
export { getLegacyTrimInverseReplayFailure } from './getLegacyTrimInverseReplayFailure';

export { setTrackGain } from './setTrackGainPan/setTrackGain';
export { clampTrackGain } from './setTrackGainPan/clampTrackGain';
export { setTrackPan } from './setTrackGainPan/setTrackPan';
export { trackPanPayloadValidators } from './setTrackGainPan/trackPanPayloadValidators';
export { setTrackColor } from './setTrackGainPan/setTrackColor';
export { setTrackNotes } from './setTrackGainPan/setTrackNotes';

// ── Clip ─────────────────────────────────────────────────────────────────────

export { addClip } from './clip/addClip';
export { getNextAppActionClipId } from './clip/getNextAppActionClipId';
export { removeClip } from './clip/removeClip';
export { duplicateClip } from './clip/duplicateClip';
export { duplicateClipToNextBar } from './clip/duplicateClipToNextBar';
export { prepareDuplicateClipTargetId } from './clip/prepareDuplicateClipTargetId';
export { duplicateSelectedClipsForward } from './clip/duplicateSelectedClipsForward';
export { deleteClips } from './clip/deleteClips';
export { acceptGhostClip } from './clip/acceptGhostClip';
export { dismissGhostClip } from './clip/dismissGhostClip';
export { setClipAudioAssetStager } from './clip/setClipAudioAssetStager';
export { stageClipAudioAsset } from './clip/stageClipAudioAsset';
export { compileNewAudioTrackAction } from './compileNewAudioTrackAction';
export { retainedCreation } from './creationBatch';
export { updateClip } from './updateClip';
export { replaceClipAudioBuffer } from './replaceClipAudioBuffer';
export { relinkClipAudioSource } from './relinkClipAudioSource';
export { readRelinkAudioSourceEligibility } from './readRelinkAudioSourceEligibility';

// ── Clip Editing ──────────────────────────────────────────────────────────────

export { createAlternativeClips } from './clipEditing/createAlternativeClips';
export { normalizeClip } from './clipEditing/normalizeClip';
export { renameClip } from './clipEditing/renameClip';
export { reverseClip } from './clipEditing/reverseClip';
export { setClipColor } from './clipEditing/setClipColor';
export { setClipFade } from './clipEditing/setClipFade';
export { setClipFollowAction } from './clipEditing/setClipFollowAction';
export { CLIP_GAIN_CONTROL_LABELS, setClipGain } from './clipEditing/setClipGain';
export { splitClip } from './clipEditing/splitClip';
export { trimClipEnd } from './clipEditing/trimClipEnd';
export { trimClipStart } from './clipEditing/trimClipStart';
export { toggleInlineEditing } from './clipEditing/toggleInlineEditing';
export { resetOverride } from './clipEditing/resetOverride';
export { getGrooveOffsetAtBeat } from './groove/applyGrooveTemplate';
export { deleteTimeRange } from './clipEditing/deleteTimeRange';
export { glueClips } from './clipEditing/glueClips';
export { getGlueEligibleClipPairs } from './clipEditing/getGlueEligibleClipPairs';
export { getClipEndLimit } from './clipEditing/getClipEndLimit';
export { slipClipContent } from './clipEditing/slipClipContent';

export { setClipLoop } from './clipLoop/setClipLoop';

// ── Clip Gain Envelope ────────────────────────────────────────────────────────

export { addGainEnvelopePoint } from './clipGainEnvelope/addGainEnvelopePoint';
export { getClipGainEnvelope } from './clipGainEnvelope/getClipGainEnvelope';
export { getGainAtBeat } from './clipGainEnvelope/getGainAtBeat';
export { hydrateClipGainEnvelopes } from './clipGainEnvelope/hydrateClipGainEnvelopes';
export { hydrateClipWarpStates } from './warp/hydrateClipWarpStates';
export { removeGainEnvelopePoint } from './clipGainEnvelope/removeGainEnvelopePoint';
export { resetClipGainEnvelope } from './clipGainEnvelope/resetClipGainEnvelope';
export { toggleClipGainEnvelope } from './clipGainEnvelope/toggleClipGainEnvelope';
export { collectAudioBufferIdFields } from './collectAudioBufferIdFields';
export { isAudioBufferReferencedByUndoHistory } from './isAudioBufferReferencedByUndoHistory';
export { readUndoEntriesAudioBufferIds } from './readUndoEntriesAudioBufferIds';
export { readUndoHistoryAudioBufferIds } from './readUndoHistoryAudioBufferIds';

// ── Clipboard ─────────────────────────────────────────────────────────────────

export { copySelectedClip } from './clipboard/copySelectedClip';
export { copySelectedNotes } from './clipboard/copySelectedNotes';
export { copyPianoRollNotes } from './clipboard/copyPianoRollNotes';
export { getCopiedPianoRollNotes } from './clipboard/getCopiedPianoRollNotes';
export { cutSelectedClip } from './clipboard/cutSelectedClip';
export { pasteClip } from './clipboard/pasteClip';
export { pasteNotes } from './clipboard/pasteNotes';

// ── Clip Selection ────────────────────────────────────────────────────────────

export { selectClip } from './clipSelection/selectClip';
export { selectClipWithFocus } from './clipSelection/selectClipWithFocus';
export { setClipSelection } from './clipSelection/setClipSelection';
export { toggleClipInSelection } from './clipSelection/toggleClipInSelection';
export { selectAllClips } from './clipSelection/selectAllClips';
export { clearClipSelection } from './clipSelection/clearClipSelection';
export { setMarqueeSelection } from './clipSelection/setMarqueeSelection';
export { revealClip } from './revealClip';
export { revealTimelineSpan } from './revealTimelineSpan';

// ── Device Selection ──────────────────────────────────────────────────────────

export { selectDevice } from './deviceSelection/selectDevice';
export { clearDeviceSelection } from './deviceSelection/clearDeviceSelection';

// ── Timeline Interactions ─────────────────────────────────────────────────────

export { cancelActiveTimelineGesture } from './timelineInteractions/cancelActiveTimelineGesture';

// ── Comping ───────────────────────────────────────────────────────────────────

export { addTake } from './comping/addTake';
export { addTakeLane } from './comping/addTakeLane';
export { captureRetiredTakeLanes } from './comping/captureRetiredTakeLanes';
export { flattenComp } from './comping/flattenComp';
export { migrateTrimmedClipPassTakes } from './comping/migrateTrimmedClipPassTakes';
export { restoreTakesForClip } from './comping/restoreTakesForClip';
export { selectTake } from './comping/selectTake';
export { setCompRegion } from './comping/setCompRegion';
export { removeCompRegion } from './comping/removeCompRegion';
export { resolveClipsWithComping } from './resolveComping';
export { prepareTempoAudioSources } from './prepareTempoAudioSources';
export { applyTempoAudioSources } from './applyTempoAudioSources';
export { canApplyTempoAudioSources } from './canApplyTempoAudioSources';

export { createCompGroup } from './groupComping/compGroupOperations/createCompGroup';

// ── Adjustment Layer ──────────────────────────────────────────────────────────

export { restoreAdjustmentLayerSnapshot } from './adjustmentLayer/restoreAdjustmentLayerSnapshot';
export { getActiveLayersAtBeat } from './adjustmentLayer/getActiveLayersAtBeat';
export { getLayerCount } from './adjustmentLayer/getLayerCount';

// Engine-only transient preview (never mutates trackStore).
export { previewMidiFxParam } from './device/previewMidiFxParam';

// Mutation writers stay private to the registered handlers so every public edit
// passes through the atomic freeze-staleness and undo boundary.

// ── Device ────────────────────────────────────────────────────────────────────

export { executeAddDeviceAction } from './device/executeAddDeviceAction';
export { isExternalPluginDeviceType } from './device/externalPluginDeviceType';
export { reconcileExternalPluginStatesFromProject } from './device/reconcileExternalPluginStatesFromProject';
export { getAddedDeviceParameterValues } from './device/getAddedDeviceParameterValues';
export { executeRemoveDeviceAction } from './device/executeRemoveDeviceAction';
export { bypassDevice } from './device/bypassDevice';
export { compileReorderDevicesAction } from './device/compileReorderDevicesAction';
export { compileSendLevelAction } from './device/sendManagement/compileSendLevelAction';
export { compileSendPreFaderAction } from './device/sendManagement/compileSendPreFaderAction';
export { listSendDestinations } from './device/sendManagement/listSendDestinations';
export { commitSendEdit } from './device/sendManagement/commitSendEdit';
export { commitSendLevel } from './device/sendManagement/commitSendLevel';
export { ensureSendTargetLiveStrip } from './device/sendManagement/ensureSendTargetLiveStrip';
export { createDeviceParameterControl } from './device/setDeviceParameter/createDeviceParameterControl';
export { setDeviceParameter } from './device/setDeviceParameter/setDeviceParameter';
export { planStoredLinkedParameterWrites } from './device/setDeviceParameter/planStoredLinkedParameterWrites';
export { persistBridgedDeviceParameter } from './device/setDeviceParameter/persistBridgedDeviceParameter';
export { persistDevicePatch } from './device/setDeviceParameter/persistDevicePatch';

export { deleteTime } from './timeOperations/deleteTime';
export { getLastClipEndBeat } from './getLastClipEndBeat';
export { getCommittedLastClipEndBeat } from './getCommittedLastClipEndBeat';
export { duplicateTimeRange } from './timeOperations/duplicateTimeRange';
export { insertTime } from './timeOperations/insertTime';
export { executeUndoableDuplicateTimeRange } from './timeOperations/executeUndoableDuplicateTimeRange';
export { executeUndoableInsertTime } from './timeOperations/executeUndoableInsertTime';
export { setTimeOperationDependencies } from './timeOperations/timeOperationDependencies';
export { setVcaRuntimeProjectionDependencies } from './vca/vcaRuntimeProjectionDependencies';

export { addMarker } from './marker/markerOperations/addMarker';
export { removeMarker } from './marker/markerOperations/removeMarker';
export { setMarkerColor } from './marker/markerOperations/setMarkerColor';
export { addSection } from './marker/sectionOperations/addSection';
export { removeSection } from './marker/sectionOperations/removeSection';
export { renameSection } from './marker/sectionOperations/renameSection';
export { resolveMusicalRange } from './marker/sectionOperations/resolveMusicalRange';

export { getMixerSnapshots } from './mixerSnapshot/operations/getMixerSnapshots';

// ── Preset ────────────────────────────────────────────────────────────────────

export { compileLoadPresetActions } from './preset/compileLoadPresetActions';
export { getUserPresets } from './preset/presetStorage/getUserPresets';
export { getAgentPresetDiscoveryManifest } from './getAgentPresetDiscoveryManifest';
export { saveCurrentAsPreset } from './preset/presetStorage/saveCurrentAsPreset';
export { deleteUserPreset } from './preset/presetStorage/deleteUserPreset';
export { saveUserPreset } from './preset/presetStorage/saveUserPreset';

export { armTrack } from './recording/armTrack';
export { commitRecording } from './recording/commitRecording';
export { discardRecording } from './recording/discardRecording';
export { placeRecordingClipStart } from './recording/placeRecordingClipStart';
export { stageRecordingTake } from './recording/stageRecordingTake';
export { observeRecordingPassEntry } from './recording/observeRecordingPassEntry';
export { admitRecordingCaptureClock } from './recording/admitRecordingCaptureClock';
export { prepareRecoveredRecording } from './recording/prepareRecoveredRecording';
export { startRecording } from './recording/startRecording';
export { stopRecording } from './recording/stopRecording';
export { takeOwnsRecordingRoot } from './recording/takeOwnsRecordingRoot';
export { recordingMidiSourceBeatAt } from './recording/recordingMidiSourceBeatAt';
export { admitRecordingMidiNoteOn } from './recording/admitRecordingMidiNoteOn';
export { isRecordingMidiInputExcluded } from './recording/isRecordingMidiInputExcluded';
export { captureRecordingCommitRetirement } from './recording/captureRecordingCommitRetirement';
export { admitRecordingMidiExpression } from './recording/admitRecordingMidiExpression';
export { admitRecordingMidiNoteOff } from './recording/admitRecordingMidiNoteOff';
export { findOpenRecordingMidiAdmission } from './recording/findOpenRecordingMidiAdmission';
export { findOpenRecordingMidiMemberAdmission } from './recording/findOpenRecordingMidiMemberAdmission';
export { retireRecordingMidiAdmission } from './recording/retireRecordingMidiAdmission';
export { getRecordingMidiAdmission } from './recording/getRecordingMidiAdmission';

export { captureArrangementToScratchPad } from './scratchPad/captureCommit/captureArrangementToScratchPad';
export { createScratchPadCaptureSectionIds } from './scratchPad/captureCommit/createScratchPadCaptureSectionIds';
export { isScratchPadCaptureSectionIds } from './scratchPad/captureCommit/isScratchPadCaptureSectionIds';
export { commitScratchPadToArrangement } from './scratchPad/captureCommit/commitScratchPadToArrangement';
export { clearScratchPad } from './scratchPad/scratchPadCrud/clearScratchPad';

// ── Toggle Track State ────────────────────────────────────────────────────────

export { clearSolos } from './toggleTrackState/clearSolos';
export { applySoloLogic } from './toggleTrackState/applySoloLogic';
export { groupTracks } from './toggleTrackState/groupTracks';
export { muteTrack } from './toggleTrackState/muteTrack';
export { selectTrack } from './toggleTrackState/selectTrack';
export { setAutomationMode } from './toggleTrackState/setAutomationMode';
export { commitTrackOutput } from './toggleTrackState/commitTrackOutput';
export { listTrackOutputDestinations } from './toggleTrackState/listTrackOutputDestinations';
export { TRACK_OUTPUT_ROUTING_LABELS } from './toggleTrackState/trackOutputRoutingLabels';
export { soloTrack } from './toggleTrackState/soloTrack';
export { soloTrackExclusive } from './toggleTrackState/soloTrackExclusive';
export { toggleChordTrackFollow } from './toggleTrackState/toggleChordTrackFollow';
export { toggleInputMonitoring } from './toggleTrackState/toggleInputMonitoring';
export { toggleSoloSafe } from './toggleTrackState/toggleSoloSafe';
export { toggleVariationLanes } from './toggleTrackState/toggleVariationLanes';

// ── Solo Mode ─────────────────────────────────────────────────────────────────

export { setSoloMode } from './soloMode/setSoloMode';
export { syncSoloModePreference } from './soloMode/syncSoloModePreference';
export { readSilentReasons } from './readSilentReasons';

// ── Timeline Editing ──────────────────────────────────────────────────────────

export { toggleRippleEditing } from './timelineEditing/toggleRippleEditing';
export { setSnapValue } from './timelineEditing/setSnapValue';
export { setAutomationSubLanes } from './timelineEditing/setAutomationSubLanes';
export { setShowHiddenTracks } from './timelineEditing/setShowHiddenTracks';
export { getInlineAutomationLaneIds } from './getInlineAutomationLaneIds';
export { getTracksShownInViews } from './getTracksShownInViews';
export { getHiddenTrackIds } from './getHiddenTrackIds';
export { getOutermostCollapsedFolderIds } from './getOutermostCollapsedFolderIds';
export { selectTrackRevealingHidden } from './toggleTrackState/selectTrackRevealingHidden';

// ── Track View / Zoom ─────────────────────────────────────────────────────────

export { zoomTracksVertical } from './trackZoom';
export { initTimelineViewReconciliation } from './initTimelineViewReconciliation';
export { detectVariationLaneEnabling } from './detectVariationLaneEnabling';
export { hasVariationLanes } from './hasVariationLanes';
export { getAlternativeClips } from './getAlternativeClips';
export { getHeldClips } from './getHeldClips';
export { getTimelineSurfaceMinimumHeight } from './getTimelineSurfaceMinimumHeight';
export { getTimelineHorizontalContentWidth } from './getTimelineHorizontalContentWidth';
export { restoreTimelineWorkingView } from './projectWorkingView';
export { resetTimelineWorkingView } from './resetTimelineWorkingView';
export { scrollTimelineViewportFromWheel } from './scrollTimelineViewportFromWheel';
export { scrollTimelineViewportHorizontallyFromWheel } from './scrollTimelineViewportHorizontallyFromWheel';
export { setTimelineHorizontalScrollbarScrollX } from './setTimelineHorizontalScrollbarScrollX';
export { toggleTimelineAutoScroll } from './toggleTimelineAutoScroll';
export { zoomTimelineBy } from './zoomTimelineBy';

// ── VCA ───────────────────────────────────────────────────────────────────────

export { getEffectiveGain } from './vca/getEffectiveGain';
export { setTrackVca } from './vca/setTrackVca';

export { enableWarp } from './warp/enableWarp';
export { disableWarp } from './warp/disableWarp';
export { setStretchMode } from './warp/setStretchMode';
export { getStretchModeInfo, STRETCH_MODES } from './warp/getStretchModeInfo';
export { addManualWarpMarker } from './warp/addManualWarpMarker';
export { removeWarpMarker } from './warp/removeWarpMarker';
export { removeWarpMarkers } from './warp/removeWarpMarkers';
export { toggleWarpMarkerLock } from './warp/toggleWarpMarkerLock';
export { commitWarpMarkerBeatDrag } from './warp/commitWarpMarkerBeatDrag';

export { interpolateAutomationValue } from './automationQueries/interpolateAutomationValue';
export { getAutomationRegions } from './automationQueries/getAutomationRegions';
export { getMarkerState } from './timelineQueries';
export { detectAndApplySongStructure } from './detectAndApplySongStructure';
export { detectSongStructure } from './detectSongStructure';
export { getFactoryPresets } from './soundPresetLibrary';
// Published because the composition root registers the factory presets device modules ship.
export { deviceFactoryPresetSources } from './deviceFactoryPresetSources';
export { stripSilence } from './stripSilence';
export { readTransientQuantizeOutcome } from './readTransientQuantizeOutcome';
export { getBuiltinPlugins } from './getBuiltinPlugins';
export { getPlatformPlugins } from './getPlatformPlugins';
export { getPluginById } from './getPluginById';
export { isReverbDeviceType } from './isReverbDeviceType';
export { clampDeviceParameterValue } from './clampDeviceParameterValue';
export { quantiseDeviceParameterValue } from './quantiseDeviceParameterValue';
export { derivedDeviceParameterValue } from './derivedDeviceParameterValue';
export { getValueWhenDeviceParameterIsAbsent } from './getValueWhenDeviceParameterIsAbsent';
export { linkedDeviceParameterValues } from './linkedDeviceParameterValues';
export { keptLinkedDeviceParameterValues } from './keptLinkedDeviceParameterValues';
export { isDeviceParameterAutomatable } from './isDeviceParameterAutomatable';
export { getAgentBuiltinDeviceFactoryManifest } from './getAgentBuiltinDeviceFactoryManifest';
export { getMixRecipeCatalog } from './getMixRecipeCatalog';

// ── Command handler access ────────────────────────────────────────────────────

export { getArrangementHandlers } from './getArrangementHandlers';
export { setDeviceState } from './device/setDeviceState';
export { applyDevicePatchState } from './device/applyDevicePatchState';
export { matchesDevicePatchState } from './device/matchesDevicePatchState';
export { getPlannedDevicePatchState } from './device/getPlannedDevicePatchState';
export { captureDevicePatchCommitValidation } from './device/captureDevicePatchCommitValidation';
export { getDevicePatchOwnerIncarnation } from './device/getDevicePatchOwnerIncarnation';
export { getSongStructureHandlers } from './getSongStructureHandlers';
export { initStalenessDetection } from './freezeBounce/initStalenessDetection';
export { isImportedStemSetApplied } from './stemImport/isImportedStemSetApplied';

export { hasAutomaticRecordingMidiCapture } from './recording/hasAutomaticRecordingMidiCapture';
export { changesTrackOutsideDevicePlan } from './device/changesTrackOutsideDevicePlan';

export { trackLoopOwnership } from './trackLoopOwnership';

export { setDeviceStateCopiers } from './device/deviceStateCopiers';
export { setDeviceStateFactories } from './device/deviceCreationState';

export { updateKneadClipAudio } from './updateKneadClipAudio';
export { updateKneadClipState } from './updateKneadClipState';
export { findClipWriteRefusal } from './findClipWriteRefusal';

export { beginDeviceParameterPreview } from './device/setDeviceParameter/beginDeviceParameterPreview';

export { createMappedDeviceParameterGesture } from './device/setDeviceParameter/beginMappedDeviceParameterGesture';

export { hydrateMixerSnapshots } from './mixerSnapshot/hydrateMixerSnapshots';
