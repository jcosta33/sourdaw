import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { reconcileRoutingAfterRemoval } from '../../services/reconcileRoutingAfterRemoval';
import { projectTrackRoutingAction, type TrackRoutingAction } from '../projectTrackRoutingAction';

import { hasUnprojectedAudioSourceWrite } from './hasUnprojectedAudioSourceWrite';
import { movesLiveCapturedClipState } from './movesLiveCapturedClipState';
import { projectClipFieldEdit } from './projectClipFieldEdit';
import { type ClipFieldReplayContext } from './projectClipFields';
import { projectClipRestore } from './projectClipRestore';
import { projectDuplicate } from './projectDuplicate';
import { projectPreparedSplit } from './projectPreparedSplit';
import { projectRelinkAudioSourceTracks } from './projectRelinkAudioSourceTracks';
import { projectRemoval } from './projectRemoval';
import { projectSplitReplay } from './projectSplitReplay';
import { projectTempoAction } from './projectTempoAction';
import { projectTrackRestore } from './projectTrackRestore';
import { type ShiftedOwnerState } from './ShiftedOwnerState';
import { tracksWithProjectedClips } from './tracksWithProjectedClips';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

function keepState(_action: unknown, state: ShiftedOwnerState): ShiftedOwnerState {
    return state;
}

function projectRelink(action: ActionOf<'relinkClipAudioSources'>, state: ShiftedOwnerState): ShiftedOwnerState | null {
    if (!state.tracks) {
        return null;
    }
    const tracks = projectRelinkAudioSourceTracks(state.tracks, [action]);
    if (!tracks) {
        return null;
    }
    return {
        ...state,
        tracks,
        clips: tracks.flatMap((track) => track.clips.map((clip) => ({ owningTrackId: track.id, clip }))),
    };
}

function projectDiscard(
    action: Extract<AppAction, { type: 'discardDuplicatedClip' }>,
    state: ShiftedOwnerState
): ShiftedOwnerState | null {
    const clipId = action.payload.clipId;
    if (!state.clips.some((owner) => owner.clip.id === clipId)) {
        return null;
    }
    return {
        ...state,
        clips: state.clips.filter((owner) => owner.clip.id !== clipId),
        lanes: state.lanes.filter((lane) => lane.clipId !== clipId),
    };
}

function projectTrackRouting(action: TrackRoutingAction, state: ShiftedOwnerState): ShiftedOwnerState {
    if (!state.tracks) {
        return state;
    }
    const track = state.tracks.find((candidate) => candidate.id === action.payload.trackId);
    if (!track) {
        return state;
    }
    const projected = structuredClone(track);
    projectTrackRoutingAction(action, projected);
    return {
        ...state,
        tracks: state.tracks.map((candidate) => (candidate.id === track.id ? projected : candidate)),
    };
}

function filterRemovedTrackRows(
    state: ShiftedOwnerState,
    trackId: string
): Pick<ShiftedOwnerState, 'clips' | 'lanes' | 'takeLanes'> {
    return {
        clips: state.clips.filter((owner) => owner.owningTrackId !== trackId),
        lanes: state.lanes.filter((lane) => lane.trackId !== trackId),
        takeLanes: state.takeLanes.filter((lane) => lane.trackId !== trackId),
    };
}

function hasRowsForTrack(state: ShiftedOwnerState, trackId: string): boolean {
    return (
        state.clips.some((owner) => owner.owningTrackId === trackId) ||
        state.lanes.some((lane) => lane.trackId === trackId) ||
        state.takeLanes.some((lane) => lane.trackId === trackId)
    );
}

function projectTrackRemoval(action: ActionOf<'removeTrack'>, state: ShiftedOwnerState): ShiftedOwnerState {
    const trackId = action.payload.trackId;
    if (!state.tracks) {
        if (!hasRowsForTrack(state, trackId)) {
            return state;
        }
        return { ...state, ...filterRemovedTrackRows(state, trackId) };
    }
    const removedTrack = state.tracks.find((track) => track.id === trackId);
    if (!removedTrack) {
        return state;
    }
    const remainingTracks = state.tracks.filter((track) => track.id !== trackId).map((track) => structuredClone(track));
    const reconciled = reconcileRoutingAfterRemoval({
        removedTrackId: trackId,
        removedOutputId: removedTrack.outputId,
        remainingTracks,
    });
    return {
        ...state,
        tracks: reconciled.tracks,
        ...filterRemovedTrackRows(state, trackId),
    };
}

// Every action type states how the prefix projects it: a new action does not compile until it does.
const projectClipActionByActionType: {
    readonly [Type in AppActionType]: (
        action: ActionOf<Type>,
        state: ShiftedOwnerState,
        trackIds: readonly string[],
        replayContext?: ClipFieldReplayContext
    ) => ShiftedOwnerState | null;
} = {
    importStemSet: keepState,
    discardImportedStemSet: keepState,
    addTrack: keepState,
    removeTrack: projectTrackRemoval,
    discardCreatedTrack: keepState,
    restoreTrack: projectTrackRestore,
    restoreClip: projectClipRestore,
    discardDuplicatedClip: projectDiscard,
    removeAllTracks: keepState,
    renameTrack: keepState,
    createTrackAlternative: keepState,
    switchTrackAlternative: keepState,
    renameTrackAlternative: keepState,
    deleteTrackAlternative: keepState,
    selectTrack: keepState,
    muteTrack: keepState,
    soloTrack: keepState,
    selectTake: keepState,
    replaceOriginalMidiTakeRow: keepState,
    replaceOriginalMidiBaseRow: keepState,
    toggleSoloSafe: keepState,
    setSoloSafe: keepState,
    restoreSoloSafe: keepState,
    armTrack: keepState,
    freezeTrack: keepState,
    unfreezeTrack: keepState,
    restoreFreezeState: keepState,
    flattenTrack: keepState,
    bounceInPlace: keepState,
    reorderTrack: keepState,
    setTempo: projectTempoAction,
    restoreTempoEdit: projectTempoAction,
    editTempoMap: keepState,
    restoreTempoMapEdit: keepState,
    setTimeSignature: keepState,
    setPlayback: keepState,
    togglePlayback: keepState,
    stopPlayback: keepState,
    toggleRecording: keepState,
    setMasterGain: keepState,
    restoreMasterGain: keepState,
    toggleLoop: keepState,
    toggleMetronome: keepState,
    setMetronomeVolume: keepState,
    setLoopRegion: keepState,
    setLoopEnabled: keepState,
    setMetronomeEnabled: keepState,
    restoreLoopRegion: keepState,
    restoreTimeSignatureChanges: keepState,
    addClip: keepState,
    moveClip: keepState,
    restoreClipPlacement: keepState,
    duplicateClip: keepState,
    duplicateClipToNextBar: keepState,
    duplicateTrack: keepState,
    removeClip: projectRemoval,
    renameClip: projectClipFieldEdit,
    splitClip: projectPreparedSplit,
    restoreClipSplitState: projectSplitReplay,
    trimClipStart: projectClipFieldEdit,
    trimClipEnd: projectClipFieldEdit,
    restoreAudioClipStartTrim: keepState,
    restoreAudioClipSlip: keepState,
    slipClipContent: projectClipFieldEdit,
    drawClip: keepState,
    discardDrawnClip: keepState,
    restoreDrawnClip: keepState,
    duplicateClipAt: projectDuplicate,
    moveClips: keepState,
    restoreClipMoves: keepState,
    addDevice: keepState,
    bypassDevice: keepState,
    removeDevice: keepState,
    restoreDevice: keepState,
    reorderDevices: keepState,
    setDeviceParameter: keepState,
    setExternalPluginState: keepState,
    setDeviceState: keepState,
    setFermenterPatch: keepState,
    setLevainIdentity: keepState,
    setGrandBouleDeviceState: keepState,
    setToasterFactoryKit: keepState,
    setToasterMasterGain: keepState,
    setBacteriaFactoryPatch: keepState,
    setCrustFactoryPreset: keepState,
    setGlutenFactoryPreset: keepState,
    setGrinderFactoryPreset: keepState,
    setProofPatchSelection: keepState,
    createBus: keepState,
    createFolder: keepState,
    setSend: projectTrackRouting,
    setWorkspaceMode: keepState,
    openPreferencesDialog: keepState,
    openMixer: keepState,
    closeMixer: keepState,
    toggleSidebar: keepState,
    toggleInspector: keepState,
    toggleChatPanel: keepState,
    setTrackInput: keepState,
    restoreTrackInput: keepState,
    setEditingTool: keepState,
    setMarqueeSelection: keepState,
    addMarker: keepState,
    removeMarker: keepState,
    setMarkerColor: keepState,
    addSection: keepState,
    removeSection: keepState,
    renameSection: keepState,
    renameMarker: keepState,
    moveMarker: keepState,
    moveSection: keepState,
    resizeSection: keepState,
    setSectionColor: keepState,
    reorderSection: keepState,
    navigateSection: keepState,
    rehearseSection: keepState,
    restoreSectionBeats: keepState,
    setClipGainEnvelope: keepState,
    toggleClipGainEnvelope: keepState,
    addGainEnvelopePoint: keepState,
    removeGainEnvelopePoint: keepState,
    resetClipGainEnvelope: keepState,
    addModulator: keepState,
    removeModulator: keepState,
    updateModulator: keepState,
    addMapping: keepState,
    removeMapping: keepState,
    addAutomationLane: keepState,
    automateSendRange: keepState,
    automateSendRanges: keepState,
    removeSendAutomationRanges: keepState,
    renderProjectSections: keepState,
    removeRenderedProjectSections: keepState,
    automateTrackGainRange: keepState,
    automateParameterRange: keepState,
    removeTrackGainAutomationRange: keepState,
    removeSendAutomationRange: keepState,
    removeAutomationLane: keepState,
    setAutomationLaneEnabled: keepState,
    addAutomationPoint: keepState,
    insertAutomationLanePoints: keepState,
    quantizeNotes: keepState,
    editMidiNotes: keepState,
    removeShortMidiOverlaps: keepState,
    createDrumPreviewBranches: keepState,
    deleteDrumPreviewBranches: keepState,
    pruneUnreachableYeastRacks: keepState,
    copyMidiArticulations: keepState,
    restoreMidiClipNotes: keepState,
    quantizeNoteLengths: keepState,
    transposeNotes: keepState,
    humanizeNotes: keepState,
    invertNotes: keepState,
    retrogradeNotes: keepState,
    scaleVelocities: keepState,
    scaleAllVelocities: keepState,
    setAllVelocities: keepState,
    setTrackGain: keepState,
    setTrackPan: keepState,
    setTrackColor: keepState,
    copyClip: keepState,
    cutClip: keepState,
    pasteClip: keepState,
    setClipFade: projectClipFieldEdit,
    importMidiFile: keepState,
    normalizeClip: keepState,
    relinkClipAudioSources: projectRelink,
    reverseClip: keepState,
    setClipDenoiseAudio: keepState,
    restoreReversedClip: keepState,
    glueClips: keepState,
    restoreClipGlueState: keepState,
    setCompRegion: keepState,
    removeCompRegion: keepState,
    restoreCompRegionInterval: keepState,
    nudgeClip: projectClipFieldEdit,
    crossfadeClips: keepState,
    restoreCrossfadeClips: keepState,
    setClipGain: projectClipFieldEdit,
    setClipColor: projectClipFieldEdit,
    setClipFollowAction: projectClipFieldEdit,
    lockClip: projectClipFieldEdit,
    consolidateSelection: keepState,
    bounceSelection: keepState,
    seekPlayhead: keepState,
    setPunchIn: keepState,
    setPunchOut: keepState,
    setPunchEnabled: keepState,
    restorePunchRegion: keepState,
    togglePunch: keepState,
    toggleCountIn: keepState,
    setCountInBars: keepState,
    togglePreRoll: keepState,
    setPreRollBars: keepState,
    zoomTracksVertical: keepState,
    addTimeSignatureChange: keepState,
    removeTimeSignatureChange: keepState,
    setTrackOutput: projectTrackRouting,
    addSend: projectTrackRouting,
    removeSend: projectTrackRouting,
    removeAutomationPoint: keepState,
    setAutomationMode: keepState,
    hideTrack: keepState,
    disableTrack: keepState,
    restoreTrackDisabled: keepState,
    setTrackHeight: keepState,
    setSnapValue: keepState,
    zoomToFit: keepState,
    zoomToSelection: keepState,
    exportProject: keepState,
    saveProject: keepState,
    newProject: keepState,
    importAudioFile: keepState,
    exportMidi: keepState,
    foldTrack: keepState,
    groupTracks: keepState,
    ungroupTracks: keepState,
    scaleAutomation: keepState,
    stretchAutomation: keepState,
    invertAutomation: keepState,
    reverseAutomation: keepState,
    thinAutomation: keepState,
    quantizeAutomation: keepState,
    restoreAutomationLanePoints: keepState,
    recordHostedParameterTouch: keepState,
    restoreAutomationPointPresence: keepState,
    loadPreset: keepState,
    restorePresetDeviceChain: keepState,
    savePreset: keepState,
    generateDrumPattern: keepState,
    generateMelody: keepState,
    generateChordProgression: keepState,
    setClipLoop: keepState,
    restoreClipLoop: keepState,
    setClipLoopLength: keepState,
    restoreClipLoopLength: keepState,
    createGrooveTemplate: keepState,
    renameGrooveTemplate: keepState,
    editMixerSnapshot: keepState,
    applyMixerSnapshot: keepState,
    restoreGrooveTemplateName: keepState,
    deleteGrooveTemplate: keepState,
    restoreDeletedGrooveTemplate: keepState,
    assignGrooveTemplate: keepState,
    restoreGrooveAssignment: keepState,
    extractGroove: keepState,
    applyGroove: keepState,
    setClipStretchMode: keepState,
    setClipStretchRatio: keepState,
    restoreClipStretchState: keepState,
    fitClipToBeats: keepState,
    analyzeMix: keepState,
    autoFixMix: keepState,
    enableMpe: keepState,
    disableMpe: keepState,
    getLatencyReport: keepState,
    createCollabSession: keepState,
    joinCollabSession: keepState,
    leaveCollabSession: keepState,
    scanPlugins: keepState,
    loadExternalPlugin: keepState,
    audioToMidi: keepState,
    commitPitchEdit: keepState,
    restoreClipFileId: keepState,
    muteClip: projectClipFieldEdit,
    clearSolos: keepState,
    restoreTrackSoloStates: keepState,
    setTrackNotes: keepState,
    deleteTime: keepState,
    insertTime: keepState,
    duplicateTimeRange: keepState,
    restoreTimeOperationState: keepState,
    restoreTrackHeights: keepState,
    restoreTrackGroupMemberships: keepState,
    restoreTracks: keepState,
    restoreTrackClipStates: keepState,
    discardCreatedTracks: keepState,
    discardCreatedCompGroup: keepState,
    restoreTrackAlternativeState: keepState,
    restoreScratchPadState: keepState,
    stripSilence: keepState,
    restoreStripSilenceState: keepState,
    detectTempo: keepState,
    detectKey: keepState,
    consolidateAllTracks: keepState,
    arpeggiate: keepState,
    addSidechainRoute: keepState,
    removeSidechainRoute: keepState,
    bounceToNewTrack: keepState,
    saveTrackTemplate: keepState,
    loadTrackTemplate: keepState,
    deleteTrackTemplate: keepState,
    createProjectFromTemplate: keepState,
    setProductionBrief: keepState,
    repairProjectData: keepState,
    setProjectPanLaw: keepState,
    setProjectTuning: keepState,
    setTrackVca: keepState,
    setMidiOutput: projectTrackRouting,
    clearMidiOutput: projectTrackRouting,
    restoreMidiOutput: projectTrackRouting,
    addNotes: keepState,
    completeMidi: keepState,
    variationMidi: keepState,
    generateBassline: keepState,
    replayGeneratedMidi: keepState,
    autoOrganizeProject: keepState,
    addChordEvent: keepState,
    moveChordEvent: keepState,
    updateChordEvent: keepState,
    removeChordEvent: keepState,
    toggleChordTrack: keepState,
    clearChordTrack: keepState,
    restoreChordTrackState: keepState,
    clearAllMidiMappings: keepState,
    completeMidiLearn: keepState,
    removeMidiMapping: keepState,
    restoreMidiLearnMappings: keepState,
    setSetlist: keepState,
    toggleScratchPad: keepState,
    captureScratchPad: keepState,
    commitScratchPad: keepState,
    clearScratchPad: keepState,
    removeScratchPadSection: keepState,
    renameScratchPadSection: keepState,
    reorderScratchPadSection: keepState,
    setScratchPadSectionColor: keepState,
    createPatternInstance: keepState,
    detachPatternInstance: keepState,
    restorePatternInstanceLink: keepState,
    startMacroRecording: keepState,
    stopMacroRecording: keepState,
    playMacro: keepState,
    deleteMacro: keepState,
    renameMacro: keepState,
    undo: keepState,
    redo: keepState,
    toggleUndoTree: keepState,
    labelUndoBranch: keepState,
    detectSongStructure: keepState,
    createProjectVersion: keepState,
    restoreProjectVersion: keepState,
    createVersionBranch: keepState,
    generateFill: keepState,
    generateAllTransitions: keepState,
    compareToReference: keepState,
    toggleControlRoomMono: keepState,
    toggleControlRoomDim: keepState,
    setAuditionOutput: keepState,
    switchMonitor: keepState,
    getMentorTips: keepState,
    searchSamples: keepState,
    createCompGroup: keepState,
    togglePunchRecording: keepState,
    editLoopStationSlot: keepState,
    toggleLoopRecord: keepState,
    triggerScene: keepState,
    nextSetlistItem: keepState,
    previousSetlistItem: keepState,
    createAdjustmentLayer: keepState,
    removeAdjustmentLayer: keepState,
    toggleAdjustmentLayer: keepState,
    setLayerParameter: keepState,
    setLayerMix: keepState,
    addAdjustmentRegion: keepState,
    removeAdjustmentRegion: keepState,
    moveAdjustmentRegion: keepState,
    setLayerFades: keepState,
    setLayerAffectedTracks: keepState,
    setLayerInsertionIndex: keepState,
    restoreAdjustmentLayerMutation: keepState,
    detectTransients: keepState,
    quantizeTransients: keepState,
    openElasticEditor: keepState,
    closeElasticEditor: keepState,
    elasticSetSensitivity: keepState,
    elasticAddMarker: keepState,
    elasticRemoveMarker: keepState,
    elasticToggleMarkerLock: keepState,
    elasticSetTool: keepState,
    toggleNodeView: keepState,
    setClapAuxReturn: keepState,
    setControlSurface: keepState,
    addCvOutput: keepState,
    removeCvOutput: keepState,
    connectPush: keepState,
    disconnectPush: keepState,
    exportDawProject: keepState,
    importDawProject: keepState,
    loadRaveModel: keepState,
    setRaveBlend: keepState,
    enableWarping: keepState,
    setClipWarpState: keepState,
    setWarpAlgorithm: keepState,
    setWarpPitchShift: keepState,
    setYeastProcessorParam: keepState,
    setYeastArpPattern: keepState,
    setYeastProcessorBypass: keepState,
    addYeastProcessor: keepState,
    removeYeastProcessor: keepState,
    reorderYeastProcessor: keepState,
    commitRecording: keepState,
    discardRecording: keepState,
    restoreRecording: keepState,
    appendOverdubControllers: keepState,
    addMidiFx: keepState,
    removeMidiFx: keepState,
    bypassMidiFx: keepState,
    updateMidiFxParam: keepState,
    removeOverdubControllers: keepState,
};

function lookup<Type extends AppActionType>(
    action: ActionOf<Type>,
    state: ShiftedOwnerState,
    trackIds: readonly string[],
    replayContext?: ClipFieldReplayContext
): ShiftedOwnerState | null {
    if (!Object.hasOwn(projectClipActionByActionType, action.type)) {
        return keepState(action, state);
    }
    return projectClipActionByActionType[action.type](action, state, trackIds, replayContext);
}

export function projectClipAction(
    state: ShiftedOwnerState,
    action: AppAction,
    trackIds: readonly string[],
    replayContext?: ClipFieldReplayContext
): ShiftedOwnerState | null {
    if (hasUnprojectedAudioSourceWrite(action, state)) {
        // Geometry-only guards cannot claim a complete source model.
        state = { ...state, tracks: null };
    }
    state = { ...state, tracks: tracksWithProjectedClips(state) };
    if (movesLiveCapturedClipState(action, state)) {
        // The prefix carries no stored rows or clip lanes, so no later action may plan from the clip this leaves.
        state = { ...state, tracks: null };
    }
    return lookup(action, state, trackIds, replayContext);
}
