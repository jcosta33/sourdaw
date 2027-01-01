import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { projectMidiNoteWrite } from '../midiNoteTransforms/projectMidiNoteWrite';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

export type ProjectedMidiSnapshot = {
    notes: { present: boolean; value: readonly unknown[] };
    controlChanges: { present: boolean; value: readonly unknown[] };
    pitchBends: { present: boolean; value: readonly unknown[] };
};

function unchangedSnapshot(_action: unknown, _clipId: string, snapshot: ProjectedMidiSnapshot): ProjectedMidiSnapshot {
    return snapshot;
}

function afterNoteWrite(
    action: ActionOf<'addNotes' | 'editMidiNotes' | 'restoreMidiClipNotes'>,
    clipId: string,
    snapshot: ProjectedMidiSnapshot
): ProjectedMidiSnapshot {
    const notes = projectMidiNoteWrite(action, clipId, snapshot.notes);
    return notes && notes !== snapshot.notes ? { ...snapshot, notes } : snapshot;
}

function afterRemoveClip(
    action: ActionOf<'removeClip'>,
    clipId: string,
    snapshot: ProjectedMidiSnapshot
): ProjectedMidiSnapshot {
    if (action.payload.clipId !== clipId) {
        return snapshot;
    }
    return {
        notes: { present: false, value: [] },
        controlChanges: { present: false, value: [] },
        pitchBends: { present: false, value: [] },
    };
}

function afterRestoreClip(
    action: ActionOf<'restoreClip'>,
    clipId: string,
    snapshot: ProjectedMidiSnapshot
): ProjectedMidiSnapshot {
    if (action.payload.clipId !== clipId) {
        return snapshot;
    }
    const payload = action.payload;
    let notes = snapshot.notes;
    let controlChanges = snapshot.controlChanges;
    let pitchBends = snapshot.pitchBends;
    if (payload.midiNotesSnapshot !== null) {
        notes = { present: true, value: payload.midiNotesSnapshot };
    }
    if (payload.midiCcSnapshot !== null) {
        controlChanges = { present: true, value: payload.midiCcSnapshot };
    }
    if (payload.midiPitchBendSnapshot !== null) {
        pitchBends = { present: true, value: payload.midiPitchBendSnapshot };
    }
    return { notes, controlChanges, pitchBends };
}

function afterRestoreClipSplitState(
    action: ActionOf<'restoreClipSplitState'>,
    clipId: string,
    snapshot: ProjectedMidiSnapshot
): ProjectedMidiSnapshot {
    let projected = snapshot;
    if (action.payload.clipId === clipId) {
        projected = action.payload.replacement.sourceMidi;
    }
    if (action.payload.rightClipId === clipId) {
        projected = action.payload.replacement.rightMidi;
    }
    return projected;
}

function readRowId(row: unknown): string | undefined {
    if (typeof row !== 'object' || row === null) {
        return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(row, 'id');
    return typeof descriptor?.value === 'string' ? descriptor.value : undefined;
}

function appendBucketRows(
    bucket: { present: boolean; value: readonly unknown[] },
    appended: readonly { readonly id: string }[]
): { present: boolean; value: readonly unknown[] } {
    if (appended.length === 0) {
        return bucket;
    }
    const existingIds = new Set(bucket.value.map(readRowId).filter((id): id is string => id !== undefined));
    const toAdd = appended.filter((row) => !existingIds.has(row.id));
    if (toAdd.length === 0) {
        return bucket;
    }
    return { present: true, value: [...bucket.value, ...toAdd] };
}

function removeBucketRows(
    bucket: { present: boolean; value: readonly unknown[] },
    ids: readonly string[],
    listExisted: boolean
): { present: boolean; value: readonly unknown[] } {
    if (!bucket.present || ids.length === 0) {
        return bucket;
    }
    const idSet = new Set(ids);
    const kept = bucket.value.filter((row) => {
        const id = readRowId(row);
        return id === undefined || !idSet.has(id);
    });
    if (kept.length === bucket.value.length) {
        return bucket;
    }
    if (kept.length === 0 && !listExisted) {
        return { present: false, value: [] };
    }
    return { present: true, value: kept };
}

function afterAppendOverdubControllers(
    action: ActionOf<'appendOverdubControllers'>,
    clipId: string,
    snapshot: ProjectedMidiSnapshot
): ProjectedMidiSnapshot {
    let notes = snapshot.notes;
    let controlChanges = snapshot.controlChanges;
    let pitchBends = snapshot.pitchBends;
    for (const clip of action.payload.clips) {
        if (clip.clipId !== clipId) {
            continue;
        }
        if (clip.notes) {
            notes = appendBucketRows(notes, clip.notes);
        }
        controlChanges = appendBucketRows(controlChanges, clip.cc);
        pitchBends = appendBucketRows(pitchBends, clip.pitchBend);
    }
    if (notes === snapshot.notes && controlChanges === snapshot.controlChanges && pitchBends === snapshot.pitchBends) {
        return snapshot;
    }
    return { notes, controlChanges, pitchBends };
}

function afterRemoveOverdubControllers(
    action: ActionOf<'removeOverdubControllers'>,
    clipId: string,
    snapshot: ProjectedMidiSnapshot
): ProjectedMidiSnapshot {
    let notes = snapshot.notes;
    let controlChanges = snapshot.controlChanges;
    let pitchBends = snapshot.pitchBends;
    for (const clip of action.payload.clips) {
        if (clip.clipId !== clipId) {
            continue;
        }
        if (clip.noteIds && clip.noteIds.length > 0) {
            notes = removeBucketRows(notes, clip.noteIds, clip.notesListExisted ?? true);
        }
        controlChanges = removeBucketRows(controlChanges, clip.ccIds, clip.ccListExisted);
        pitchBends = removeBucketRows(pitchBends, clip.pitchBendIds, clip.pitchBendListExisted);
    }
    if (notes === snapshot.notes && controlChanges === snapshot.controlChanges && pitchBends === snapshot.pitchBends) {
        return snapshot;
    }
    return { notes, controlChanges, pitchBends };
}

// Every action type states how it changes one clip's MIDI data: a new action does not compile until it does.
const midiSnapshotByActionType: {
    readonly [Type in AppActionType]: (
        action: ActionOf<Type>,
        clipId: string,
        snapshot: ProjectedMidiSnapshot
    ) => ProjectedMidiSnapshot;
} = {
    importStemSet: unchangedSnapshot,
    discardImportedStemSet: unchangedSnapshot,
    addTrack: unchangedSnapshot,
    removeTrack: unchangedSnapshot,
    discardCreatedTrack: unchangedSnapshot,
    restoreTrack: unchangedSnapshot,
    restoreClip: afterRestoreClip,
    discardDuplicatedClip: unchangedSnapshot,
    removeAllTracks: unchangedSnapshot,
    renameTrack: unchangedSnapshot,
    createTrackAlternative: unchangedSnapshot,
    switchTrackAlternative: unchangedSnapshot,
    renameTrackAlternative: unchangedSnapshot,
    deleteTrackAlternative: unchangedSnapshot,
    selectTrack: unchangedSnapshot,
    muteTrack: unchangedSnapshot,
    soloTrack: unchangedSnapshot,
    selectTake: unchangedSnapshot,
    replaceOriginalMidiTakeRow: unchangedSnapshot,
    replaceOriginalMidiBaseRow: unchangedSnapshot,
    toggleSoloSafe: unchangedSnapshot,
    setSoloSafe: unchangedSnapshot,
    restoreSoloSafe: unchangedSnapshot,
    armTrack: unchangedSnapshot,
    freezeTrack: unchangedSnapshot,
    unfreezeTrack: unchangedSnapshot,
    restoreFreezeState: unchangedSnapshot,
    flattenTrack: unchangedSnapshot,
    bounceInPlace: unchangedSnapshot,
    reorderTrack: unchangedSnapshot,
    setTempo: unchangedSnapshot,
    restoreTempoEdit: unchangedSnapshot,
    editTempoMap: unchangedSnapshot,
    restoreTempoMapEdit: unchangedSnapshot,
    setTimeSignature: unchangedSnapshot,
    setPlayback: unchangedSnapshot,
    togglePlayback: unchangedSnapshot,
    stopPlayback: unchangedSnapshot,
    toggleRecording: unchangedSnapshot,
    setMasterGain: unchangedSnapshot,
    restoreMasterGain: unchangedSnapshot,
    toggleLoop: unchangedSnapshot,
    toggleMetronome: unchangedSnapshot,
    setMetronomeVolume: unchangedSnapshot,
    setLoopRegion: unchangedSnapshot,
    setLoopEnabled: unchangedSnapshot,
    setMetronomeEnabled: unchangedSnapshot,
    restoreLoopRegion: unchangedSnapshot,
    restoreTimeSignatureChanges: unchangedSnapshot,
    addClip: unchangedSnapshot,
    moveClip: unchangedSnapshot,
    restoreClipPlacement: unchangedSnapshot,
    duplicateClip: unchangedSnapshot,
    duplicateClipToNextBar: unchangedSnapshot,
    duplicateTrack: unchangedSnapshot,
    removeClip: afterRemoveClip,
    renameClip: unchangedSnapshot,
    splitClip: unchangedSnapshot,
    restoreClipSplitState: afterRestoreClipSplitState,
    trimClipStart: unchangedSnapshot,
    trimClipEnd: unchangedSnapshot,
    restoreAudioClipStartTrim: unchangedSnapshot,
    restoreAudioClipSlip: unchangedSnapshot,
    slipClipContent: unchangedSnapshot,
    drawClip: unchangedSnapshot,
    discardDrawnClip: unchangedSnapshot,
    restoreDrawnClip: unchangedSnapshot,
    duplicateClipAt: unchangedSnapshot,
    moveClips: unchangedSnapshot,
    restoreClipMoves: unchangedSnapshot,
    addDevice: unchangedSnapshot,
    bypassDevice: unchangedSnapshot,
    removeDevice: unchangedSnapshot,
    restoreDevice: unchangedSnapshot,
    reorderDevices: unchangedSnapshot,
    setDeviceParameter: unchangedSnapshot,
    setExternalPluginState: unchangedSnapshot,
    setDeviceState: unchangedSnapshot,
    setFermenterPatch: unchangedSnapshot,
    setLevainIdentity: unchangedSnapshot,
    setGrandBouleDeviceState: unchangedSnapshot,
    setToasterFactoryKit: unchangedSnapshot,
    setToasterMasterGain: unchangedSnapshot,
    setBacteriaFactoryPatch: unchangedSnapshot,
    setCrustFactoryPreset: unchangedSnapshot,
    setGlutenFactoryPreset: unchangedSnapshot,
    setGrinderFactoryPreset: unchangedSnapshot,
    setProofPatchSelection: unchangedSnapshot,
    createBus: unchangedSnapshot,
    createFolder: unchangedSnapshot,
    setSend: unchangedSnapshot,
    setWorkspaceMode: unchangedSnapshot,
    openPreferencesDialog: unchangedSnapshot,
    openMixer: unchangedSnapshot,
    closeMixer: unchangedSnapshot,
    toggleSidebar: unchangedSnapshot,
    toggleInspector: unchangedSnapshot,
    toggleChatPanel: unchangedSnapshot,
    setTrackInput: unchangedSnapshot,
    restoreTrackInput: unchangedSnapshot,
    setEditingTool: unchangedSnapshot,
    setMarqueeSelection: unchangedSnapshot,
    addMarker: unchangedSnapshot,
    removeMarker: unchangedSnapshot,
    setMarkerColor: unchangedSnapshot,
    addSection: unchangedSnapshot,
    removeSection: unchangedSnapshot,
    renameSection: unchangedSnapshot,
    renameMarker: unchangedSnapshot,
    moveMarker: unchangedSnapshot,
    moveSection: unchangedSnapshot,
    resizeSection: unchangedSnapshot,
    setSectionColor: unchangedSnapshot,
    reorderSection: unchangedSnapshot,
    navigateSection: unchangedSnapshot,
    rehearseSection: unchangedSnapshot,
    restoreSectionBeats: unchangedSnapshot,
    setClipGainEnvelope: unchangedSnapshot,
    toggleClipGainEnvelope: unchangedSnapshot,
    addGainEnvelopePoint: unchangedSnapshot,
    removeGainEnvelopePoint: unchangedSnapshot,
    resetClipGainEnvelope: unchangedSnapshot,
    addModulator: unchangedSnapshot,
    removeModulator: unchangedSnapshot,
    updateModulator: unchangedSnapshot,
    addMapping: unchangedSnapshot,
    removeMapping: unchangedSnapshot,
    addAutomationLane: unchangedSnapshot,
    automateSendRange: unchangedSnapshot,
    automateSendRanges: unchangedSnapshot,
    removeSendAutomationRanges: unchangedSnapshot,
    renderProjectSections: unchangedSnapshot,
    removeRenderedProjectSections: unchangedSnapshot,
    automateTrackGainRange: unchangedSnapshot,
    automateParameterRange: unchangedSnapshot,
    removeTrackGainAutomationRange: unchangedSnapshot,
    removeSendAutomationRange: unchangedSnapshot,
    removeAutomationLane: unchangedSnapshot,
    setAutomationLaneEnabled: unchangedSnapshot,
    addAutomationPoint: unchangedSnapshot,
    insertAutomationLanePoints: unchangedSnapshot,
    quantizeNotes: unchangedSnapshot,
    removeShortMidiOverlaps: unchangedSnapshot,
    createDrumPreviewBranches: unchangedSnapshot,
    deleteDrumPreviewBranches: unchangedSnapshot,
    pruneUnreachableYeastRacks: unchangedSnapshot,
    copyMidiArticulations: unchangedSnapshot,
    restoreMidiClipNotes: afterNoteWrite,
    quantizeNoteLengths: unchangedSnapshot,
    transposeNotes: unchangedSnapshot,
    humanizeNotes: unchangedSnapshot,
    invertNotes: unchangedSnapshot,
    retrogradeNotes: unchangedSnapshot,
    scaleVelocities: unchangedSnapshot,
    scaleAllVelocities: unchangedSnapshot,
    setAllVelocities: unchangedSnapshot,
    setTrackGain: unchangedSnapshot,
    setTrackPan: unchangedSnapshot,
    setTrackColor: unchangedSnapshot,
    copyClip: unchangedSnapshot,
    cutClip: unchangedSnapshot,
    pasteClip: unchangedSnapshot,
    setClipFade: unchangedSnapshot,
    importMidiFile: unchangedSnapshot,
    normalizeClip: unchangedSnapshot,
    relinkClipAudioSources: unchangedSnapshot,
    setClipDenoiseAudio: unchangedSnapshot,
    reverseClip: unchangedSnapshot,
    restoreReversedClip: unchangedSnapshot,
    glueClips: unchangedSnapshot,
    restoreClipGlueState: unchangedSnapshot,
    setCompRegion: unchangedSnapshot,
    removeCompRegion: unchangedSnapshot,
    restoreCompRegionInterval: unchangedSnapshot,
    nudgeClip: unchangedSnapshot,
    crossfadeClips: unchangedSnapshot,
    restoreCrossfadeClips: unchangedSnapshot,
    setClipGain: unchangedSnapshot,
    setClipColor: unchangedSnapshot,
    setClipFollowAction: unchangedSnapshot,
    lockClip: unchangedSnapshot,
    consolidateSelection: unchangedSnapshot,
    bounceSelection: unchangedSnapshot,
    seekPlayhead: unchangedSnapshot,
    setPunchIn: unchangedSnapshot,
    setPunchOut: unchangedSnapshot,
    setPunchEnabled: unchangedSnapshot,
    restorePunchRegion: unchangedSnapshot,
    togglePunch: unchangedSnapshot,
    toggleCountIn: unchangedSnapshot,
    setCountInBars: unchangedSnapshot,
    togglePreRoll: unchangedSnapshot,
    setPreRollBars: unchangedSnapshot,
    zoomTracksVertical: unchangedSnapshot,
    addTimeSignatureChange: unchangedSnapshot,
    removeTimeSignatureChange: unchangedSnapshot,
    setTrackOutput: unchangedSnapshot,
    addSend: unchangedSnapshot,
    removeSend: unchangedSnapshot,
    removeAutomationPoint: unchangedSnapshot,
    setAutomationMode: unchangedSnapshot,
    hideTrack: unchangedSnapshot,
    disableTrack: unchangedSnapshot,
    restoreTrackDisabled: unchangedSnapshot,
    setTrackHeight: unchangedSnapshot,
    setSnapValue: unchangedSnapshot,
    zoomToFit: unchangedSnapshot,
    zoomToSelection: unchangedSnapshot,
    exportProject: unchangedSnapshot,
    saveProject: unchangedSnapshot,
    newProject: unchangedSnapshot,
    importAudioFile: unchangedSnapshot,
    exportMidi: unchangedSnapshot,
    foldTrack: unchangedSnapshot,
    groupTracks: unchangedSnapshot,
    ungroupTracks: unchangedSnapshot,
    scaleAutomation: unchangedSnapshot,
    stretchAutomation: unchangedSnapshot,
    invertAutomation: unchangedSnapshot,
    reverseAutomation: unchangedSnapshot,
    thinAutomation: unchangedSnapshot,
    quantizeAutomation: unchangedSnapshot,
    restoreAutomationLanePoints: unchangedSnapshot,
    recordHostedParameterTouch: unchangedSnapshot,
    restoreAutomationPointPresence: unchangedSnapshot,
    loadPreset: unchangedSnapshot,
    restorePresetDeviceChain: unchangedSnapshot,
    savePreset: unchangedSnapshot,
    generateDrumPattern: unchangedSnapshot,
    generateMelody: unchangedSnapshot,
    generateChordProgression: unchangedSnapshot,
    setClipLoop: unchangedSnapshot,
    restoreClipLoop: unchangedSnapshot,
    setClipLoopLength: unchangedSnapshot,
    restoreClipLoopLength: unchangedSnapshot,
    createGrooveTemplate: unchangedSnapshot,
    renameGrooveTemplate: unchangedSnapshot,
    editMixerSnapshot: unchangedSnapshot,
    applyMixerSnapshot: unchangedSnapshot,
    restoreGrooveTemplateName: unchangedSnapshot,
    deleteGrooveTemplate: unchangedSnapshot,
    restoreDeletedGrooveTemplate: unchangedSnapshot,
    assignGrooveTemplate: unchangedSnapshot,
    restoreGrooveAssignment: unchangedSnapshot,
    extractGroove: unchangedSnapshot,
    applyGroove: unchangedSnapshot,
    setClipStretchMode: unchangedSnapshot,
    setClipStretchRatio: unchangedSnapshot,
    restoreClipStretchState: unchangedSnapshot,
    fitClipToBeats: unchangedSnapshot,
    analyzeMix: unchangedSnapshot,
    autoFixMix: unchangedSnapshot,
    enableMpe: unchangedSnapshot,
    disableMpe: unchangedSnapshot,
    getLatencyReport: unchangedSnapshot,
    createCollabSession: unchangedSnapshot,
    joinCollabSession: unchangedSnapshot,
    leaveCollabSession: unchangedSnapshot,
    scanPlugins: unchangedSnapshot,
    loadExternalPlugin: unchangedSnapshot,
    audioToMidi: unchangedSnapshot,
    commitPitchEdit: unchangedSnapshot,
    restoreClipFileId: unchangedSnapshot,
    muteClip: unchangedSnapshot,
    clearSolos: unchangedSnapshot,
    restoreTrackSoloStates: unchangedSnapshot,
    setTrackNotes: unchangedSnapshot,
    deleteTime: unchangedSnapshot,
    insertTime: unchangedSnapshot,
    duplicateTimeRange: unchangedSnapshot,
    restoreTimeOperationState: unchangedSnapshot,
    restoreTrackHeights: unchangedSnapshot,
    restoreTrackGroupMemberships: unchangedSnapshot,
    restoreTracks: unchangedSnapshot,
    restoreTrackClipStates: unchangedSnapshot,
    discardCreatedTracks: unchangedSnapshot,
    discardCreatedCompGroup: unchangedSnapshot,
    restoreTrackAlternativeState: unchangedSnapshot,
    restoreScratchPadState: unchangedSnapshot,
    stripSilence: unchangedSnapshot,
    restoreStripSilenceState: unchangedSnapshot,
    detectTempo: unchangedSnapshot,
    detectKey: unchangedSnapshot,
    consolidateAllTracks: unchangedSnapshot,
    arpeggiate: unchangedSnapshot,
    addSidechainRoute: unchangedSnapshot,
    removeSidechainRoute: unchangedSnapshot,
    bounceToNewTrack: unchangedSnapshot,
    saveTrackTemplate: unchangedSnapshot,
    loadTrackTemplate: unchangedSnapshot,
    deleteTrackTemplate: unchangedSnapshot,
    createProjectFromTemplate: unchangedSnapshot,
    setProductionBrief: unchangedSnapshot,
    repairProjectData: unchangedSnapshot,
    setProjectPanLaw: unchangedSnapshot,
    setProjectTuning: unchangedSnapshot,
    setMidiOutput: unchangedSnapshot,
    setTrackVca: unchangedSnapshot,
    clearMidiOutput: unchangedSnapshot,
    restoreMidiOutput: unchangedSnapshot,
    addNotes: afterNoteWrite,
    editMidiNotes: afterNoteWrite,
    completeMidi: unchangedSnapshot,
    variationMidi: unchangedSnapshot,
    generateBassline: unchangedSnapshot,
    replayGeneratedMidi: unchangedSnapshot,
    autoOrganizeProject: unchangedSnapshot,
    addChordEvent: unchangedSnapshot,
    moveChordEvent: unchangedSnapshot,
    updateChordEvent: unchangedSnapshot,
    removeChordEvent: unchangedSnapshot,
    toggleChordTrack: unchangedSnapshot,
    clearChordTrack: unchangedSnapshot,
    restoreChordTrackState: unchangedSnapshot,
    clearAllMidiMappings: unchangedSnapshot,
    completeMidiLearn: unchangedSnapshot,
    removeMidiMapping: unchangedSnapshot,
    restoreMidiLearnMappings: unchangedSnapshot,
    setSetlist: unchangedSnapshot,
    toggleScratchPad: unchangedSnapshot,
    captureScratchPad: unchangedSnapshot,
    commitScratchPad: unchangedSnapshot,
    clearScratchPad: unchangedSnapshot,
    removeScratchPadSection: unchangedSnapshot,
    renameScratchPadSection: unchangedSnapshot,
    reorderScratchPadSection: unchangedSnapshot,
    setScratchPadSectionColor: unchangedSnapshot,
    createPatternInstance: unchangedSnapshot,
    detachPatternInstance: unchangedSnapshot,
    restorePatternInstanceLink: unchangedSnapshot,
    startMacroRecording: unchangedSnapshot,
    stopMacroRecording: unchangedSnapshot,
    playMacro: unchangedSnapshot,
    deleteMacro: unchangedSnapshot,
    renameMacro: unchangedSnapshot,
    undo: unchangedSnapshot,
    redo: unchangedSnapshot,
    toggleUndoTree: unchangedSnapshot,
    labelUndoBranch: unchangedSnapshot,
    detectSongStructure: unchangedSnapshot,
    createProjectVersion: unchangedSnapshot,
    restoreProjectVersion: unchangedSnapshot,
    createVersionBranch: unchangedSnapshot,
    generateFill: unchangedSnapshot,
    generateAllTransitions: unchangedSnapshot,
    compareToReference: unchangedSnapshot,
    toggleControlRoomMono: unchangedSnapshot,
    toggleControlRoomDim: unchangedSnapshot,
    setAuditionOutput: unchangedSnapshot,
    switchMonitor: unchangedSnapshot,
    getMentorTips: unchangedSnapshot,
    searchSamples: unchangedSnapshot,
    createCompGroup: unchangedSnapshot,
    togglePunchRecording: unchangedSnapshot,
    editLoopStationSlot: unchangedSnapshot,
    toggleLoopRecord: unchangedSnapshot,
    triggerScene: unchangedSnapshot,
    nextSetlistItem: unchangedSnapshot,
    previousSetlistItem: unchangedSnapshot,
    createAdjustmentLayer: unchangedSnapshot,
    removeAdjustmentLayer: unchangedSnapshot,
    toggleAdjustmentLayer: unchangedSnapshot,
    setLayerParameter: unchangedSnapshot,
    setLayerMix: unchangedSnapshot,
    addAdjustmentRegion: unchangedSnapshot,
    removeAdjustmentRegion: unchangedSnapshot,
    moveAdjustmentRegion: unchangedSnapshot,
    setLayerFades: unchangedSnapshot,
    setLayerAffectedTracks: unchangedSnapshot,
    setLayerInsertionIndex: unchangedSnapshot,
    restoreAdjustmentLayerMutation: unchangedSnapshot,
    detectTransients: unchangedSnapshot,
    quantizeTransients: unchangedSnapshot,
    openElasticEditor: unchangedSnapshot,
    closeElasticEditor: unchangedSnapshot,
    elasticSetSensitivity: unchangedSnapshot,
    elasticAddMarker: unchangedSnapshot,
    elasticRemoveMarker: unchangedSnapshot,
    elasticToggleMarkerLock: unchangedSnapshot,
    elasticSetTool: unchangedSnapshot,
    toggleNodeView: unchangedSnapshot,
    setClapAuxReturn: unchangedSnapshot,
    setControlSurface: unchangedSnapshot,
    addCvOutput: unchangedSnapshot,
    removeCvOutput: unchangedSnapshot,
    connectPush: unchangedSnapshot,
    disconnectPush: unchangedSnapshot,
    exportDawProject: unchangedSnapshot,
    importDawProject: unchangedSnapshot,
    loadRaveModel: unchangedSnapshot,
    setRaveBlend: unchangedSnapshot,
    enableWarping: unchangedSnapshot,
    setClipWarpState: unchangedSnapshot,
    setWarpAlgorithm: unchangedSnapshot,
    setWarpPitchShift: unchangedSnapshot,
    setYeastProcessorParam: unchangedSnapshot,
    setYeastArpPattern: unchangedSnapshot,
    setYeastProcessorBypass: unchangedSnapshot,
    addYeastProcessor: unchangedSnapshot,
    removeYeastProcessor: unchangedSnapshot,
    reorderYeastProcessor: unchangedSnapshot,
    commitRecording: unchangedSnapshot,
    discardRecording: unchangedSnapshot,
    restoreRecording: unchangedSnapshot,
    appendOverdubControllers: afterAppendOverdubControllers,
    addMidiFx: unchangedSnapshot,
    removeMidiFx: unchangedSnapshot,
    bypassMidiFx: unchangedSnapshot,
    updateMidiFxParam: unchangedSnapshot,
    removeOverdubControllers: afterRemoveOverdubControllers,
};

function lookup<Type extends AppActionType>(
    action: ActionOf<Type>,
    clipId: string,
    snapshot: ProjectedMidiSnapshot
): ProjectedMidiSnapshot {
    return midiSnapshotByActionType[action.type](action, clipId, snapshot);
}

/** One clip's MIDI data as it stands after an earlier batch action ran. */
export function projectMidiSnapshotThroughAction(
    action: AppAction,
    clipId: string,
    snapshot: ProjectedMidiSnapshot
): ProjectedMidiSnapshot {
    return lookup(action, clipId, snapshot);
}
