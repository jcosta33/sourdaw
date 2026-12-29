import { type AppAction, type AppActionType } from '#/utils/handlerContract';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

export function keepRecordedPayload(action: AppAction): AppAction {
    return action;
}

// A public history reversion can record restoration-only hints. Macro playback uses the fresh
// command law against today's clip and rows; its handler captures that execution for its own
// exact Undo and Redo.
function dropSlipRestorationHints(action: ActionOf<'slipClipContent'>): AppAction {
    delete action.payload.midiRowCoordinates;
    delete action.payload.rowLiftBeats;
    delete action.payload.loopOriginBeat;
    return action;
}

function dropTrimRestorationHints(action: ActionOf<'trimClipStart'>): AppAction {
    delete action.payload.midiRowCoordinates;
    delete action.payload.audioOffsetBeats;
    delete action.payload.midiOffsetBeats;
    delete action.payload.loopOriginBeat;
    return action;
}

// The recorded reversed buffer id names audio the first reversed clip, its copies and its undo
// history still point at: replaying it would re-cache different audio under that id. Clearing it
// lets the command layer mint a fresh buffer id for the replay.
function dropRecordedReversedBufferId(action: ActionOf<'reverseClip'>): AppAction {
    delete action.payload.reversedBufferId;
    return action;
}

// The recorded plan names the ids the recorded gesture created and the project it read; the
// handler keeps a carried plan and refuses it once stale. A replay is a new gesture, so clear the
// plan and let the handler plan it against the project as it now is.
function dropSplitPlan(action: ActionOf<'splitClip'>): AppAction {
    delete action.payload.resolvedBeat;
    delete action.payload.targetNoteIds;
    return action;
}

// The recorded plan names the clips and notes the recorded gesture created against the project it
// read; a replay is a new gesture, so clear it and let admission plan it against the project as it
// now is.
function dropGlobalTimeReplayPlan(action: ActionOf<'deleteTime'> | ActionOf<'duplicateTimeRange'>): AppAction {
    delete action.payload.replayPlan;
    return action;
}

function dropGluePlan(action: ActionOf<'glueClips'>): AppAction {
    delete action.payload.expected;
    delete action.payload.replacement;
    return action;
}

function dropStripSilencePlan(action: ActionOf<'stripSilence'>): AppAction {
    delete action.payload.expected;
    delete action.payload.replacement;
    return action;
}

// As above: the recorded plan names the recorded slices and the source it detected; a replay plans
// again against the project as it now is.
function dropTransientPlan(action: ActionOf<'quantizeTransients'>): AppAction {
    delete action.payload.plan;
    return action;
}

// The recorded template and note revision belong to the recorded gesture; a replay extracts again
// from the clip's notes as they now are.
function dropGrooveRevision(action: ActionOf<'extractGroove'>): AppAction {
    const { clipId, templateId, sourceName, subdivision } = action.payload;
    return { type: 'extractGroove', payload: { clipId, templateId, sourceName, subdivision } };
}

// A reverted section or marker removal records a slot and neighbour anchors that belong to the
// list it was recorded against, so replay appends like a fresh public request.
function dropRecordedListSlot(action: ActionOf<'addSection'> | ActionOf<'addMarker'>): AppAction {
    delete action.payload.index;
    delete action.payload.beforeId;
    delete action.payload.afterId;
    return action;
}

// Recorded note ids stay on the clip written during recording; replaying them duplicates ids
// across clips (conflicting with uniqueness checks on later edits) or collides inside the same
// clip. Clearing them lets materializeCommandArguments mint fresh ids for the replay.
function dropAddNotesIds(action: ActionOf<'addNotes'>): AppAction {
    return {
        type: 'addNotes',
        payload: {
            ...action.payload,
            notes: action.payload.notes.map(({ id: _droppedId, ...withoutId }) => withoutId),
        },
    };
}

/** Clears what a recorded gesture captured that a replay must recompute against today's project. */
export const macroReplayPayloadResetByActionType: {
    readonly [Type in AppActionType]: (action: ActionOf<Type>) => AppAction;
} = {
    importStemSet: keepRecordedPayload,
    discardImportedStemSet: keepRecordedPayload,
    addTrack: keepRecordedPayload,
    removeTrack: keepRecordedPayload,
    discardCreatedTrack: keepRecordedPayload,
    restoreTrack: keepRecordedPayload,
    restoreClip: keepRecordedPayload,
    discardDuplicatedClip: keepRecordedPayload,
    removeAllTracks: keepRecordedPayload,
    renameTrack: keepRecordedPayload,
    createTrackAlternative: keepRecordedPayload,
    switchTrackAlternative: keepRecordedPayload,
    renameTrackAlternative: keepRecordedPayload,
    deleteTrackAlternative: keepRecordedPayload,
    selectTrack: keepRecordedPayload,
    muteTrack: keepRecordedPayload,
    soloTrack: keepRecordedPayload,
    selectTake: keepRecordedPayload,
    replaceOriginalMidiTakeRow: keepRecordedPayload,
    replaceOriginalMidiBaseRow: keepRecordedPayload,
    toggleSoloSafe: keepRecordedPayload,
    setSoloSafe: keepRecordedPayload,
    restoreSoloSafe: keepRecordedPayload,
    armTrack: keepRecordedPayload,
    freezeTrack: keepRecordedPayload,
    unfreezeTrack: keepRecordedPayload,
    restoreFreezeState: keepRecordedPayload,
    flattenTrack: keepRecordedPayload,
    bounceInPlace: keepRecordedPayload,
    reorderTrack: keepRecordedPayload,
    setTempo: keepRecordedPayload,
    restoreTempoEdit: keepRecordedPayload,
    editTempoMap: keepRecordedPayload,
    restoreTempoMapEdit: keepRecordedPayload,
    setTimeSignature: keepRecordedPayload,
    setPlayback: keepRecordedPayload,
    togglePlayback: keepRecordedPayload,
    stopPlayback: keepRecordedPayload,
    toggleRecording: keepRecordedPayload,
    setMasterGain: keepRecordedPayload,
    restoreMasterGain: keepRecordedPayload,
    toggleLoop: keepRecordedPayload,
    toggleMetronome: keepRecordedPayload,
    setMetronomeVolume: keepRecordedPayload,
    setLoopRegion: keepRecordedPayload,
    setLoopEnabled: keepRecordedPayload,
    setMetronomeEnabled: keepRecordedPayload,
    restoreLoopRegion: keepRecordedPayload,
    restoreTimeSignatureChanges: keepRecordedPayload,
    addClip: keepRecordedPayload,
    moveClip: keepRecordedPayload,
    restoreClipPlacement: keepRecordedPayload,
    duplicateClip: keepRecordedPayload,
    duplicateClipToNextBar: keepRecordedPayload,
    duplicateTrack: keepRecordedPayload,
    removeClip: keepRecordedPayload,
    renameClip: keepRecordedPayload,
    splitClip: dropSplitPlan,
    restoreClipSplitState: keepRecordedPayload,
    trimClipStart: dropTrimRestorationHints,
    trimClipEnd: keepRecordedPayload,
    restoreAudioClipStartTrim: keepRecordedPayload,
    restoreAudioClipSlip: keepRecordedPayload,
    slipClipContent: dropSlipRestorationHints,
    drawClip: keepRecordedPayload,
    discardDrawnClip: keepRecordedPayload,
    restoreDrawnClip: keepRecordedPayload,
    duplicateClipAt: keepRecordedPayload,
    moveClips: keepRecordedPayload,
    restoreClipMoves: keepRecordedPayload,
    addDevice: keepRecordedPayload,
    bypassDevice: keepRecordedPayload,
    removeDevice: keepRecordedPayload,
    restoreDevice: keepRecordedPayload,
    reorderDevices: keepRecordedPayload,
    setDeviceParameter: keepRecordedPayload,
    setExternalPluginState: keepRecordedPayload,
    setDeviceState: keepRecordedPayload,
    setFermenterPatch: keepRecordedPayload,
    setLevainIdentity: keepRecordedPayload,
    setGrandBouleDeviceState: keepRecordedPayload,
    setToasterFactoryKit: keepRecordedPayload,
    setToasterMasterGain: keepRecordedPayload,
    setBacteriaFactoryPatch: keepRecordedPayload,
    setCrustFactoryPreset: keepRecordedPayload,
    setGlutenFactoryPreset: keepRecordedPayload,
    setGrinderFactoryPreset: keepRecordedPayload,
    setProofPatchSelection: keepRecordedPayload,
    createBus: keepRecordedPayload,
    createFolder: keepRecordedPayload,
    setSend: keepRecordedPayload,
    setWorkspaceMode: keepRecordedPayload,
    openPreferencesDialog: keepRecordedPayload,
    openMixer: keepRecordedPayload,
    closeMixer: keepRecordedPayload,
    toggleSidebar: keepRecordedPayload,
    toggleInspector: keepRecordedPayload,
    toggleChatPanel: keepRecordedPayload,
    setTrackInput: keepRecordedPayload,
    restoreTrackInput: keepRecordedPayload,
    setEditingTool: keepRecordedPayload,
    setMarqueeSelection: keepRecordedPayload,
    addMarker: dropRecordedListSlot,
    removeMarker: keepRecordedPayload,
    setMarkerColor: keepRecordedPayload,
    addSection: dropRecordedListSlot,
    removeSection: keepRecordedPayload,
    renameSection: keepRecordedPayload,
    renameMarker: keepRecordedPayload,
    moveMarker: keepRecordedPayload,
    moveSection: keepRecordedPayload,
    resizeSection: keepRecordedPayload,
    setSectionColor: keepRecordedPayload,
    reorderSection: keepRecordedPayload,
    navigateSection: keepRecordedPayload,
    rehearseSection: keepRecordedPayload,
    restoreSectionBeats: keepRecordedPayload,
    setClipGainEnvelope: keepRecordedPayload,
    toggleClipGainEnvelope: keepRecordedPayload,
    addGainEnvelopePoint: keepRecordedPayload,
    removeGainEnvelopePoint: keepRecordedPayload,
    resetClipGainEnvelope: keepRecordedPayload,
    addModulator: keepRecordedPayload,
    removeModulator: keepRecordedPayload,
    updateModulator: keepRecordedPayload,
    addMapping: keepRecordedPayload,
    removeMapping: keepRecordedPayload,
    addAutomationLane: keepRecordedPayload,
    automateSendRange: keepRecordedPayload,
    automateSendRanges: keepRecordedPayload,
    removeSendAutomationRanges: keepRecordedPayload,
    renderProjectSections: keepRecordedPayload,
    removeRenderedProjectSections: keepRecordedPayload,
    automateTrackGainRange: keepRecordedPayload,
    automateParameterRange: keepRecordedPayload,
    removeTrackGainAutomationRange: keepRecordedPayload,
    removeSendAutomationRange: keepRecordedPayload,
    removeAutomationLane: keepRecordedPayload,
    setAutomationLaneEnabled: keepRecordedPayload,
    addAutomationPoint: keepRecordedPayload,
    insertAutomationLanePoints: keepRecordedPayload,
    quantizeNotes: keepRecordedPayload,
    editMidiNotes: keepRecordedPayload,
    removeShortMidiOverlaps: keepRecordedPayload,
    createDrumPreviewBranches: keepRecordedPayload,
    deleteDrumPreviewBranches: keepRecordedPayload,
    copyMidiArticulations: keepRecordedPayload,
    restoreMidiClipNotes: keepRecordedPayload,
    quantizeNoteLengths: keepRecordedPayload,
    transposeNotes: keepRecordedPayload,
    humanizeNotes: keepRecordedPayload,
    invertNotes: keepRecordedPayload,
    retrogradeNotes: keepRecordedPayload,
    scaleVelocities: keepRecordedPayload,
    scaleAllVelocities: keepRecordedPayload,
    setAllVelocities: keepRecordedPayload,
    setTrackGain: keepRecordedPayload,
    setTrackPan: keepRecordedPayload,
    setTrackColor: keepRecordedPayload,
    copyClip: keepRecordedPayload,
    cutClip: keepRecordedPayload,
    pasteClip: keepRecordedPayload,
    setClipFade: keepRecordedPayload,
    importMidiFile: keepRecordedPayload,
    normalizeClip: keepRecordedPayload,
    relinkClipAudioSources: keepRecordedPayload,
    setClipDenoiseAudio: keepRecordedPayload,
    reverseClip: dropRecordedReversedBufferId,
    restoreReversedClip: keepRecordedPayload,
    glueClips: dropGluePlan,
    restoreClipGlueState: keepRecordedPayload,
    setCompRegion: keepRecordedPayload,
    removeCompRegion: keepRecordedPayload,
    restoreCompRegionInterval: keepRecordedPayload,
    nudgeClip: keepRecordedPayload,
    crossfadeClips: keepRecordedPayload,
    restoreCrossfadeClips: keepRecordedPayload,
    setClipGain: keepRecordedPayload,
    setClipColor: keepRecordedPayload,
    lockClip: keepRecordedPayload,
    consolidateSelection: keepRecordedPayload,
    bounceSelection: keepRecordedPayload,
    seekPlayhead: keepRecordedPayload,
    setPunchIn: keepRecordedPayload,
    setPunchOut: keepRecordedPayload,
    setPunchEnabled: keepRecordedPayload,
    restorePunchRegion: keepRecordedPayload,
    togglePunch: keepRecordedPayload,
    toggleCountIn: keepRecordedPayload,
    setCountInBars: keepRecordedPayload,
    togglePreRoll: keepRecordedPayload,
    setPreRollBars: keepRecordedPayload,
    zoomTracksVertical: keepRecordedPayload,
    addTimeSignatureChange: keepRecordedPayload,
    removeTimeSignatureChange: keepRecordedPayload,
    setTrackOutput: keepRecordedPayload,
    addSend: keepRecordedPayload,
    removeSend: keepRecordedPayload,
    removeAutomationPoint: keepRecordedPayload,
    setAutomationMode: keepRecordedPayload,
    hideTrack: keepRecordedPayload,
    disableTrack: keepRecordedPayload,
    restoreTrackDisabled: keepRecordedPayload,
    setTrackHeight: keepRecordedPayload,
    setSnapValue: keepRecordedPayload,
    zoomToFit: keepRecordedPayload,
    zoomToSelection: keepRecordedPayload,
    exportProject: keepRecordedPayload,
    saveProject: keepRecordedPayload,
    newProject: keepRecordedPayload,
    importAudioFile: keepRecordedPayload,
    exportMidi: keepRecordedPayload,
    foldTrack: keepRecordedPayload,
    groupTracks: keepRecordedPayload,
    ungroupTracks: keepRecordedPayload,
    scaleAutomation: keepRecordedPayload,
    stretchAutomation: keepRecordedPayload,
    invertAutomation: keepRecordedPayload,
    reverseAutomation: keepRecordedPayload,
    thinAutomation: keepRecordedPayload,
    quantizeAutomation: keepRecordedPayload,
    restoreAutomationLanePoints: keepRecordedPayload,
    restoreAutomationPointPresence: keepRecordedPayload,
    loadPreset: keepRecordedPayload,
    restorePresetDeviceChain: keepRecordedPayload,
    savePreset: keepRecordedPayload,
    generateDrumPattern: keepRecordedPayload,
    generateMelody: keepRecordedPayload,
    generateChordProgression: keepRecordedPayload,
    setClipLoop: keepRecordedPayload,
    restoreClipLoop: keepRecordedPayload,
    setClipLoopLength: keepRecordedPayload,
    restoreClipLoopLength: keepRecordedPayload,
    createGrooveTemplate: keepRecordedPayload,
    renameGrooveTemplate: keepRecordedPayload,
    editMixerSnapshot: keepRecordedPayload,
    applyMixerSnapshot: keepRecordedPayload,
    restoreGrooveTemplateName: keepRecordedPayload,
    deleteGrooveTemplate: keepRecordedPayload,
    restoreDeletedGrooveTemplate: keepRecordedPayload,
    assignGrooveTemplate: keepRecordedPayload,
    restoreGrooveAssignment: keepRecordedPayload,
    extractGroove: dropGrooveRevision,
    applyGroove: keepRecordedPayload,
    setClipStretchMode: keepRecordedPayload,
    setClipStretchRatio: keepRecordedPayload,
    restoreClipStretchState: keepRecordedPayload,
    fitClipToBeats: keepRecordedPayload,
    analyzeMix: keepRecordedPayload,
    autoFixMix: keepRecordedPayload,
    enableMpe: keepRecordedPayload,
    disableMpe: keepRecordedPayload,
    getLatencyReport: keepRecordedPayload,
    createCollabSession: keepRecordedPayload,
    joinCollabSession: keepRecordedPayload,
    leaveCollabSession: keepRecordedPayload,
    scanPlugins: keepRecordedPayload,
    loadExternalPlugin: keepRecordedPayload,
    audioToMidi: keepRecordedPayload,
    commitPitchEdit: keepRecordedPayload,
    restoreClipFileId: keepRecordedPayload,
    muteClip: keepRecordedPayload,
    clearSolos: keepRecordedPayload,
    restoreTrackSoloStates: keepRecordedPayload,
    setTrackNotes: keepRecordedPayload,
    deleteTime: dropGlobalTimeReplayPlan,
    insertTime: keepRecordedPayload,
    duplicateTimeRange: dropGlobalTimeReplayPlan,
    restoreTimeOperationState: keepRecordedPayload,
    restoreTrackHeights: keepRecordedPayload,
    restoreTrackGroupMemberships: keepRecordedPayload,
    restoreTracks: keepRecordedPayload,
    restoreTrackClipStates: keepRecordedPayload,
    discardCreatedTracks: keepRecordedPayload,
    discardCreatedCompGroup: keepRecordedPayload,
    restoreTrackAlternativeState: keepRecordedPayload,
    restoreScratchPadState: keepRecordedPayload,
    stripSilence: dropStripSilencePlan,
    restoreStripSilenceState: keepRecordedPayload,
    detectTempo: keepRecordedPayload,
    detectKey: keepRecordedPayload,
    consolidateAllTracks: keepRecordedPayload,
    arpeggiate: keepRecordedPayload,
    addSidechainRoute: keepRecordedPayload,
    removeSidechainRoute: keepRecordedPayload,
    bounceToNewTrack: keepRecordedPayload,
    saveTrackTemplate: keepRecordedPayload,
    loadTrackTemplate: keepRecordedPayload,
    deleteTrackTemplate: keepRecordedPayload,
    createProjectFromTemplate: keepRecordedPayload,
    setProductionBrief: keepRecordedPayload,
    repairProjectData: keepRecordedPayload,
    setProjectTuning: keepRecordedPayload,
    setMidiOutput: keepRecordedPayload,
    setTrackVca: keepRecordedPayload,
    clearMidiOutput: keepRecordedPayload,
    restoreMidiOutput: keepRecordedPayload,
    addNotes: dropAddNotesIds,
    completeMidi: keepRecordedPayload,
    variationMidi: keepRecordedPayload,
    generateBassline: keepRecordedPayload,
    replayGeneratedMidi: keepRecordedPayload,
    autoOrganizeProject: keepRecordedPayload,
    addChordEvent: keepRecordedPayload,
    moveChordEvent: keepRecordedPayload,
    updateChordEvent: keepRecordedPayload,
    removeChordEvent: keepRecordedPayload,
    toggleChordTrack: keepRecordedPayload,
    clearChordTrack: keepRecordedPayload,
    restoreChordTrackState: keepRecordedPayload,
    clearAllMidiMappings: keepRecordedPayload,
    completeMidiLearn: keepRecordedPayload,
    removeMidiMapping: keepRecordedPayload,
    restoreMidiLearnMappings: keepRecordedPayload,
    toggleScratchPad: keepRecordedPayload,
    captureScratchPad: keepRecordedPayload,
    commitScratchPad: keepRecordedPayload,
    clearScratchPad: keepRecordedPayload,
    removeScratchPadSection: keepRecordedPayload,
    renameScratchPadSection: keepRecordedPayload,
    reorderScratchPadSection: keepRecordedPayload,
    setScratchPadSectionColor: keepRecordedPayload,
    createPatternInstance: keepRecordedPayload,
    detachPatternInstance: keepRecordedPayload,
    restorePatternInstanceLink: keepRecordedPayload,
    startMacroRecording: keepRecordedPayload,
    stopMacroRecording: keepRecordedPayload,
    playMacro: keepRecordedPayload,
    deleteMacro: keepRecordedPayload,
    renameMacro: keepRecordedPayload,
    undo: keepRecordedPayload,
    redo: keepRecordedPayload,
    toggleUndoTree: keepRecordedPayload,
    labelUndoBranch: keepRecordedPayload,
    detectSongStructure: keepRecordedPayload,
    createProjectVersion: keepRecordedPayload,
    restoreProjectVersion: keepRecordedPayload,
    createVersionBranch: keepRecordedPayload,
    generateFill: keepRecordedPayload,
    generateAllTransitions: keepRecordedPayload,
    compareToReference: keepRecordedPayload,
    toggleControlRoomMono: keepRecordedPayload,
    toggleControlRoomDim: keepRecordedPayload,
    setAuditionOutput: keepRecordedPayload,
    switchMonitor: keepRecordedPayload,
    getMentorTips: keepRecordedPayload,
    searchSamples: keepRecordedPayload,
    createCompGroup: keepRecordedPayload,
    togglePunchRecording: keepRecordedPayload,
    toggleLoopRecord: keepRecordedPayload,
    triggerScene: keepRecordedPayload,
    nextSetlistItem: keepRecordedPayload,
    previousSetlistItem: keepRecordedPayload,
    createAdjustmentLayer: keepRecordedPayload,
    removeAdjustmentLayer: keepRecordedPayload,
    toggleAdjustmentLayer: keepRecordedPayload,
    setLayerParameter: keepRecordedPayload,
    setLayerMix: keepRecordedPayload,
    addAdjustmentRegion: keepRecordedPayload,
    removeAdjustmentRegion: keepRecordedPayload,
    moveAdjustmentRegion: keepRecordedPayload,
    setLayerFades: keepRecordedPayload,
    setLayerAffectedTracks: keepRecordedPayload,
    setLayerInsertionIndex: keepRecordedPayload,
    restoreAdjustmentLayerMutation: keepRecordedPayload,
    detectTransients: keepRecordedPayload,
    quantizeTransients: dropTransientPlan,
    openElasticEditor: keepRecordedPayload,
    closeElasticEditor: keepRecordedPayload,
    elasticSetSensitivity: keepRecordedPayload,
    elasticAddMarker: keepRecordedPayload,
    elasticRemoveMarker: keepRecordedPayload,
    elasticToggleMarkerLock: keepRecordedPayload,
    elasticSetTool: keepRecordedPayload,
    toggleNodeView: keepRecordedPayload,
    setClapAuxReturn: keepRecordedPayload,
    setControlSurface: keepRecordedPayload,
    addCvOutput: keepRecordedPayload,
    removeCvOutput: keepRecordedPayload,
    connectPush: keepRecordedPayload,
    disconnectPush: keepRecordedPayload,
    exportDawProject: keepRecordedPayload,
    importDawProject: keepRecordedPayload,
    loadRaveModel: keepRecordedPayload,
    setRaveBlend: keepRecordedPayload,
    enableWarping: keepRecordedPayload,
    setClipWarpState: keepRecordedPayload,
    setWarpAlgorithm: keepRecordedPayload,
    setWarpPitchShift: keepRecordedPayload,
    setYeastProcessorParam: keepRecordedPayload,
    setYeastArpPattern: keepRecordedPayload,
    setYeastProcessorBypass: keepRecordedPayload,
    addYeastProcessor: keepRecordedPayload,
    removeYeastProcessor: keepRecordedPayload,
    reorderYeastProcessor: keepRecordedPayload,
    commitRecording: keepRecordedPayload,
    discardRecording: keepRecordedPayload,
    restoreRecording: keepRecordedPayload,
    appendOverdubControllers: keepRecordedPayload,
    removeOverdubControllers: keepRecordedPayload,
};
