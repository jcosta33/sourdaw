import { adjustmentLayerHandlers } from '../handlers/batchFeature/adjustmentLayerHandlers';
import { handleDiscardCreatedCompGroup } from '../handlers/batchFeature/discardCreatedCompGroup';
import { handleCreateCompGroup } from '../handlers/batchFeature/handleCreateCompGroup';
import { clipHandlers } from '../handlers/clip/clipHandlers';
import { handleDetectTransients } from '../handlers/clip/handleDetectTransients';
import { handleRestoreAudioClipSlip } from '../handlers/clip/handleRestoreAudioClipSlip';
import { handleRestoreAudioClipStartTrim } from '../handlers/clip/handleRestoreAudioClipStartTrim';
import { handleRestoreTimeOperationState } from '../handlers/clip/handleRestoreTimeOperationState';
import { handleRestoreTrackClipStates } from '../handlers/clip/handleRestoreTrackClipStates';
import { handleAddGainEnvelopePoint } from '../handlers/clipGainEnvelope/handleAddGainEnvelopePoint';
import { handleRemoveGainEnvelopePoint } from '../handlers/clipGainEnvelope/handleRemoveGainEnvelopePoint';
import { handleResetClipGainEnvelope } from '../handlers/clipGainEnvelope/handleResetClipGainEnvelope';
import { handleSetClipGainEnvelope } from '../handlers/clipGainEnvelope/handleSetClipGainEnvelope';
import { handleToggleClipGainEnvelope } from '../handlers/clipGainEnvelope/handleToggleClipGainEnvelope';
import {
    handleElasticAddMarker,
    handleElasticRemoveMarker,
    handleElasticToggleMarkerLock,
} from '../handlers/clipStretch/handleElasticMarkerEdits';
import { handleEnableWarping } from '../handlers/clipStretch/handleEnableWarping';
import { handleFitClipToBeats } from '../handlers/clipStretch/handleFitClipToBeats';
import { handleRestoreClipStretchState } from '../handlers/clipStretch/handleRestoreClipStretchState';
import { handleSetClipStretchMode } from '../handlers/clipStretch/handleSetClipStretchMode';
import { handleSetClipStretchRatio } from '../handlers/clipStretch/handleSetClipStretchRatio';
import { handleSetClipWarpState } from '../handlers/clipStretch/handleSetClipWarpState';
import { handleRemoveCompRegion } from '../handlers/comping/handleRemoveCompRegion';
import { handleRestoreCompRegionInterval } from '../handlers/comping/handleRestoreCompRegionInterval';
import { handleSetCompRegion } from '../handlers/comping/handleSetCompRegion';
import { handleAddDevice } from '../handlers/device/handleAddDevice';
import { handleAddMidiFx } from '../handlers/device/handleAddMidiFx';
import { handleAddSend } from '../handlers/device/handleAddSend';
import { handleAddSidechainRoute } from '../handlers/device/handleAddSidechainRoute';
import { handleBypassDevice } from '../handlers/device/handleBypassDevice';
import { handleBypassMidiFx } from '../handlers/device/handleBypassMidiFx';
import { handleLoadExternalPlugin } from '../handlers/device/handleLoadExternalPlugin';
import { handleRemoveDevice } from '../handlers/device/handleRemoveDevice';
import { handleRemoveMidiFx } from '../handlers/device/handleRemoveMidiFx';
import { handleRemoveSend } from '../handlers/device/handleRemoveSend';
import { handleRemoveSidechainRoute } from '../handlers/device/handleRemoveSidechainRoute';
import { handleReorderDevices } from '../handlers/device/handleReorderDevices';
import { handleRestoreDevice } from '../handlers/device/handleRestoreDevice';
import { handleSetDeviceParameter } from '../handlers/device/handleSetDeviceParameter';
import { handleSetDeviceState } from '../handlers/device/handleSetDeviceState';
import { handleSetExternalPluginState } from '../handlers/device/handleSetExternalPluginState';
import { handleSetSend } from '../handlers/device/handleSetSend';
import { handleUpdateMidiFxParam } from '../handlers/device/handleUpdateMidiFxParam';
import { handleAddMarker } from '../handlers/marker/handleAddMarker';
import { handleAddSection } from '../handlers/marker/handleAddSection';
import { handleMoveMarker } from '../handlers/marker/handleMoveMarker';
import { handleMoveSection } from '../handlers/marker/handleMoveSection';
import { handleRemoveMarker } from '../handlers/marker/handleRemoveMarker';
import { handleRemoveSection } from '../handlers/marker/handleRemoveSection';
import { handleRenameMarker } from '../handlers/marker/handleRenameMarker';
import { handleRenameSection } from '../handlers/marker/handleRenameSection';
import { handleReorderSection } from '../handlers/marker/handleReorderSection';
import { handleResizeSection } from '../handlers/marker/handleResizeSection';
import { handleRestoreSectionBeats } from '../handlers/marker/handleRestoreSectionBeats';
import { handleSetMarkerColor } from '../handlers/marker/handleSetMarkerColor';
import { handleSetSectionColor } from '../handlers/marker/handleSetSectionColor';
import { handleCreatePatternInstance } from '../handlers/patternInstance/handleCreatePatternInstance';
import { handleDetachPatternInstance } from '../handlers/patternInstance/handleDetachPatternInstance';
import { handleRestorePatternInstanceLink } from '../handlers/patternInstance/handleRestorePatternInstanceLink';
import { handleLoadPreset, handleRestorePresetDeviceChain } from '../handlers/preset/handleLoadPreset';
import { handleSavePreset } from '../handlers/preset/handleSavePreset';
import { handleCommitRecording } from '../handlers/recording/handleCommitRecording';
import { handleDiscardRecording } from '../handlers/recording/handleDiscardRecording';
import { handleRestoreRecording } from '../handlers/recording/handleRestoreRecording';
import { handleRestoreClip } from '../handlers/restore/handleRestoreClip';
import { handleRestoreTrack } from '../handlers/restore/handleRestoreTrack';
import { handleClearScratchPad } from '../handlers/scratchPad/handleClearScratchPad';
import { handleCommitScratchPad } from '../handlers/scratchPad/handleCommitScratchPad';
import { handleRemoveScratchPadSection } from '../handlers/scratchPad/handleRemoveScratchPadSection';
import { handleRenameScratchPadSection } from '../handlers/scratchPad/handleRenameScratchPadSection';
import { handleReorderScratchPadSection } from '../handlers/scratchPad/handleReorderScratchPadSection';
import { handleRestoreScratchPadState } from '../handlers/scratchPad/handleRestoreScratchPadState';
import { handleSetScratchPadSectionColor } from '../handlers/scratchPad/handleSetScratchPadSectionColor';
import { handleReplaceOriginalMidiTakeRow } from '../handlers/takeLane/replaceOriginalMidiTakeRow';
import { handleSelectTake } from '../handlers/takeLane/selectTake';
import { handleDeleteTrackTemplate } from '../handlers/template/handleDeleteTrackTemplate';
import { handleLoadTrackTemplate } from '../handlers/template/handleLoadTrackTemplate';
import { handleSaveTrackTemplate } from '../handlers/template/handleSaveTrackTemplate';
import { handleArmTrack } from '../handlers/track/armTrack';
import { handleBounceInPlace } from '../handlers/track/bounceInPlace';
import { handleBounceToNewTrack } from '../handlers/track/bounceToNewTrack';
import { handleClearSolos } from '../handlers/track/clearSolos';
import { handleCreateFolder } from '../handlers/track/createFolder';
import { handleDisableTrack } from '../handlers/track/disableTrack';
import { handleDiscardCreatedTrack } from '../handlers/track/discardCreatedTrack';
import { handleDiscardCreatedTracks } from '../handlers/track/discardCreatedTracks';
import { handleDuplicateTrack } from '../handlers/track/duplicateTrack';
import { handleFlattenTrack } from '../handlers/track/flattenTrack';
import { handleFoldTrack } from '../handlers/track/foldTrack';
import { handleFreezeTrack } from '../handlers/track/freezeTrack';
import { handleGroupTracks } from '../handlers/track/groupTracks';
import { handleAddTrack } from '../handlers/track/handleAddTrack';
import { handleClearMidiOutput } from '../handlers/track/handleClearMidiOutput';
import { handleConsolidateAllTracks } from '../handlers/track/handleConsolidateAllTracks';
import { handleCreateBus } from '../handlers/track/handleCreateBus';
import { handleDiscardImportedStemSet, handleImportStemSet } from '../handlers/track/handleImportStemSet';
import { handleRemoveAllTracks } from '../handlers/track/handleRemoveAllTracks';
import { handleRemoveTrack } from '../handlers/track/handleRemoveTrack';
import { handleSetMidiOutput } from '../handlers/track/handleSetMidiOutput';
import { handleSetTrackColor } from '../handlers/track/handleSetTrackColor';
import { handleSetTrackGain } from '../handlers/track/handleSetTrackGain';
import { handleSetTrackInput } from '../handlers/track/handleSetTrackInput';
import { handleSetTrackPan } from '../handlers/track/handleSetTrackPan';
import { handleHideTrack } from '../handlers/track/hideTrack';
import { handleMuteTrack } from '../handlers/track/muteTrack';
import { handleRenameTrack } from '../handlers/track/renameTrack';
import { handleReorderTrack } from '../handlers/track/reorderTrack';
import { handleRestoreFreezeState } from '../handlers/track/restoreFreezeState';
import { handleRestoreMidiOutput } from '../handlers/track/restoreMidiOutput';
import { handleRestoreSoloSafe } from '../handlers/track/restoreSoloSafe';
import { handleRestoreTrackDisabled } from '../handlers/track/restoreTrackDisabled';
import { handleRestoreTrackGroupMemberships } from '../handlers/track/restoreTrackGroupMemberships';
import { handleRestoreTrackHeights } from '../handlers/track/restoreTrackHeights';
import { handleRestoreTrackInput } from '../handlers/track/restoreTrackInput';
import { handleRestoreTracks } from '../handlers/track/restoreTracks';
import { handleRestoreTrackSoloStates } from '../handlers/track/restoreTrackSoloStates';
import { handleSelectTrack } from '../handlers/track/selectTrack';
import { handleSetAutomationMode } from '../handlers/track/setAutomationMode';
import { handleSetSoloSafe } from '../handlers/track/setSoloSafe';
import { handleSetTrackHeight } from '../handlers/track/setTrackHeight';
import { handleSetTrackNotes } from '../handlers/track/setTrackNotes';
import { handleSetTrackOutput } from '../handlers/track/setTrackOutput';
import { handleSoloTrack } from '../handlers/track/soloTrack';
import { handleToggleSoloSafe } from '../handlers/track/toggleSoloSafe';
import { handleUnfreezeTrack } from '../handlers/track/unfreezeTrack';
import { handleUngroupTracks } from '../handlers/track/ungroupTracks';
import { handleZoomTracksVertical } from '../handlers/track/zoomTracksVertical';
import { handleCreateTrackAlternative } from '../handlers/trackAlternative/handleCreateTrackAlternative';
import { handleDeleteTrackAlternative } from '../handlers/trackAlternative/handleDeleteTrackAlternative';
import { handleRenameTrackAlternative } from '../handlers/trackAlternative/handleRenameTrackAlternative';
import { handleRestoreTrackAlternativeState } from '../handlers/trackAlternative/handleRestoreTrackAlternativeState';
import { handleSwitchTrackAlternative } from '../handlers/trackAlternative/handleSwitchTrackAlternative';
import { handleAssignToVca } from '../handlers/vca/handleAssignToVca';
import { handleCreateVcaGroup } from '../handlers/vca/handleCreateVcaGroup';
import { handleRemoveFromVca } from '../handlers/vca/handleRemoveFromVca';
import { handleRestoreLegacyVcaState } from '../handlers/vca/handleRestoreLegacyVcaState';
import { handleSetVcaGain } from '../handlers/vca/handleSetVcaGain';

/**
 * Merges Arrangement handler maps for Command. Does **not** call `createHandler` here.
 *
 * Return type is inferred — TypeScript builds the precise object literal type
 * where every entry keeps its `ActionHandler<Extract<AppAction, …>>` shape.
 */
export function getArrangementHandlers() {
    return {
        createPatternInstance: handleCreatePatternInstance,
        detachPatternInstance: handleDetachPatternInstance,
        restorePatternInstanceLink: handleRestorePatternInstanceLink,
        importStemSet: handleImportStemSet,
        discardImportedStemSet: handleDiscardImportedStemSet,
        addTrack: handleAddTrack,
        removeTrack: handleRemoveTrack,
        removeAllTracks: handleRemoveAllTracks,
        renameTrack: handleRenameTrack,
        selectTrack: handleSelectTrack,
        muteTrack: handleMuteTrack,
        soloTrack: handleSoloTrack,
        setSoloSafe: handleSetSoloSafe,
        armTrack: handleArmTrack,
        freezeTrack: handleFreezeTrack,
        unfreezeTrack: handleUnfreezeTrack,
        flattenTrack: handleFlattenTrack,
        bounceInPlace: handleBounceInPlace,
        duplicateTrack: handleDuplicateTrack,
        discardCreatedTrack: handleDiscardCreatedTrack,
        reorderTrack: handleReorderTrack,
        setTrackGain: handleSetTrackGain,
        setTrackPan: handleSetTrackPan,
        setTrackColor: handleSetTrackColor,
        createBus: handleCreateBus,
        createFolder: handleCreateFolder,
        hideTrack: handleHideTrack,
        disableTrack: handleDisableTrack,
        setTrackHeight: handleSetTrackHeight,
        setTrackOutput: handleSetTrackOutput,
        setMidiOutput: handleSetMidiOutput,
        clearMidiOutput: handleClearMidiOutput,
        setAutomationMode: handleSetAutomationMode,
        foldTrack: handleFoldTrack,
        groupTracks: handleGroupTracks,
        ungroupTracks: handleUngroupTracks,
        toggleSoloSafe: handleToggleSoloSafe,
        setTrackNotes: handleSetTrackNotes,
        setTrackInput: handleSetTrackInput,
        clearSolos: handleClearSolos,
        restoreSoloSafe: handleRestoreSoloSafe,
        restoreTrackSoloStates: handleRestoreTrackSoloStates,
        restoreTrackDisabled: handleRestoreTrackDisabled,
        restoreMidiOutput: handleRestoreMidiOutput,
        restoreTrackInput: handleRestoreTrackInput,
        restoreFreezeState: handleRestoreFreezeState,
        restoreTrackGroupMemberships: handleRestoreTrackGroupMemberships,
        restoreTrackHeights: handleRestoreTrackHeights,
        restoreTracks: handleRestoreTracks,
        discardCreatedTracks: handleDiscardCreatedTracks,
        restoreTimeOperationState: handleRestoreTimeOperationState,
        restoreTrackClipStates: handleRestoreTrackClipStates,
        detectTransients: handleDetectTransients,
        restoreScratchPadState: handleRestoreScratchPadState,
        discardCreatedCompGroup: handleDiscardCreatedCompGroup,
        selectTake: handleSelectTake,
        replaceOriginalMidiTakeRow: handleReplaceOriginalMidiTakeRow,
        restoreTrackAlternativeState: handleRestoreTrackAlternativeState,
        zoomTracksVertical: handleZoomTracksVertical,
        addMarker: handleAddMarker,
        removeMarker: handleRemoveMarker,
        setMarkerColor: handleSetMarkerColor,
        renameMarker: handleRenameMarker,
        moveMarker: handleMoveMarker,
        addSection: handleAddSection,
        removeSection: handleRemoveSection,
        renameSection: handleRenameSection,
        moveSection: handleMoveSection,
        resizeSection: handleResizeSection,
        setSectionColor: handleSetSectionColor,
        reorderSection: handleReorderSection,
        restoreSectionBeats: handleRestoreSectionBeats,
        setClipGainEnvelope: handleSetClipGainEnvelope,
        toggleClipGainEnvelope: handleToggleClipGainEnvelope,
        addGainEnvelopePoint: handleAddGainEnvelopePoint,
        removeGainEnvelopePoint: handleRemoveGainEnvelopePoint,
        resetClipGainEnvelope: handleResetClipGainEnvelope,
        clearScratchPad: handleClearScratchPad,
        removeScratchPadSection: handleRemoveScratchPadSection,
        renameScratchPadSection: handleRenameScratchPadSection,
        reorderScratchPadSection: handleReorderScratchPadSection,
        setScratchPadSectionColor: handleSetScratchPadSectionColor,
        commitScratchPad: handleCommitScratchPad,
        consolidateAllTracks: handleConsolidateAllTracks,
        bounceToNewTrack: handleBounceToNewTrack,
        createTrackAlternative: handleCreateTrackAlternative,
        switchTrackAlternative: handleSwitchTrackAlternative,
        renameTrackAlternative: handleRenameTrackAlternative,
        deleteTrackAlternative: handleDeleteTrackAlternative,
        saveTrackTemplate: handleSaveTrackTemplate,
        loadTrackTemplate: handleLoadTrackTemplate,
        deleteTrackTemplate: handleDeleteTrackTemplate,
        createVcaGroup: handleCreateVcaGroup,
        assignToVca: handleAssignToVca,
        removeFromVca: handleRemoveFromVca,
        setVcaGain: handleSetVcaGain,
        restoreLegacyVcaState: handleRestoreLegacyVcaState,
        enableWarping: handleEnableWarping,
        setClipWarpState: handleSetClipWarpState,
        elasticAddMarker: handleElasticAddMarker,
        elasticRemoveMarker: handleElasticRemoveMarker,
        elasticToggleMarkerLock: handleElasticToggleMarkerLock,
        setClipStretchMode: handleSetClipStretchMode,
        setClipStretchRatio: handleSetClipStretchRatio,
        restoreClipStretchState: handleRestoreClipStretchState,
        restoreAudioClipStartTrim: handleRestoreAudioClipStartTrim,
        restoreAudioClipSlip: handleRestoreAudioClipSlip,
        fitClipToBeats: handleFitClipToBeats,
        loadPreset: handleLoadPreset,
        restorePresetDeviceChain: handleRestorePresetDeviceChain,
        savePreset: handleSavePreset,
        restoreTrack: handleRestoreTrack,
        restoreClip: handleRestoreClip,
        commitRecording: handleCommitRecording,
        discardRecording: handleDiscardRecording,
        restoreRecording: handleRestoreRecording,
        addDevice: handleAddDevice,
        addMidiFx: handleAddMidiFx,
        removeMidiFx: handleRemoveMidiFx,
        bypassMidiFx: handleBypassMidiFx,
        updateMidiFxParam: handleUpdateMidiFxParam,
        loadExternalPlugin: handleLoadExternalPlugin,
        bypassDevice: handleBypassDevice,
        removeDevice: handleRemoveDevice,
        reorderDevices: handleReorderDevices,
        restoreDevice: handleRestoreDevice,
        setDeviceParameter: handleSetDeviceParameter,
        setExternalPluginState: handleSetExternalPluginState,
        setDeviceState: handleSetDeviceState,
        setSend: handleSetSend,
        addSend: handleAddSend,
        removeSend: handleRemoveSend,
        addSidechainRoute: handleAddSidechainRoute,
        removeSidechainRoute: handleRemoveSidechainRoute,
        createCompGroup: handleCreateCompGroup,
        ...adjustmentLayerHandlers,
        ...clipHandlers,
        setCompRegion: handleSetCompRegion,
        removeCompRegion: handleRemoveCompRegion,
        restoreCompRegionInterval: handleRestoreCompRegionInterval,
    };
}
