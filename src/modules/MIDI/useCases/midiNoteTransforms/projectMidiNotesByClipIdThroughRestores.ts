import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { type MidiNotesSnapshot } from '../../events/midiAppActions';
import { type MidiNote } from '../../models/MidiNote';
import { midiStore } from '../../stores/midiStore';
import { cloneMidiNoteForAdmission } from '../../transformers/cloneMidiNoteForAdmission';
import { copyMidiArticulationsToNotes } from '../../transformers/copyMidiArticulationsToNotes';
import { humanizeMidiNotes } from '../../transformers/humanizeMidiNotes';
import { invertMidiNotes } from '../../transformers/invertMidiNotes';
import { isMidiNoteSnapshot } from '../../transformers/isMidiNoteSnapshot';
import { mapMidiVelocitiesByCurve } from '../../transformers/mapMidiVelocitiesByCurve';
import { midiNotesEqual } from '../../transformers/midiNotesEqual';
import { quantizeMidiNoteLengths } from '../../transformers/quantizeMidiNoteLengths';
import { quantizeMidiNotes } from '../../transformers/quantizeMidiNotes';
import { retrogradeMidiNotes } from '../../transformers/retrogradeMidiNotes';
import { scaleMidiVelocities } from '../../transformers/scaleMidiVelocities';
import { setMidiVelocities } from '../../transformers/setMidiVelocities';
import { transposeMidiNotes } from '../../transformers/transposeMidiNotes';

import { projectArpeggiateNotes } from './projectArpeggiateNotes';
import { projectMidiNoteWrite } from './projectMidiNoteWrite';
import { projectShortMidiOverlapRemoval } from './projectShortMidiOverlapRemoval';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

/**
 * The removal snapshot carries the store's full note objects under the narrow
 * `MidiNotesSnapshot` declaration — the same contract-versus-runtime gap
 * `handleRestoreTrack` bridges when it replays the bucket through
 * `restoreMidiClipData`, which validates every row and would refuse a
 * note-less stub. Cloning keeps every field, which the guard's serialization
 * compares.
 */
function cloneSnapshotNotes(notes: MidiNotesSnapshot): MidiNote[] {
    const notesWithAllFields = notes as readonly MidiNote[];
    return notesWithAllFields.map((note) => structuredClone(note));
}

function noNotesProjection(): void {
    return undefined;
}

function projectNotes(
    action: ActionOf<'addNotes' | 'editMidiNotes' | 'restoreMidiClipNotes'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const { clipId } = action.payload;
    const projected = projectMidiNoteWrite(action, clipId, {
        present: Object.hasOwn(notesByClipId, clipId),
        value: notesByClipId[clipId] ?? [],
    });
    if (projected?.present && isMidiNoteSnapshot(projected.value)) {
        notesByClipId[clipId] = projected.value;
    } else if (projected?.present === false) {
        delete notesByClipId[clipId];
    }
}

function projectScaleVelocities(action: ActionOf<'scaleVelocities'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    const { curve, minVelocity = 1, maxVelocity = 127 } = action.payload;
    notesByClipId[action.payload.clipId] = mapMidiVelocitiesByCurve({ notes, curve, minVelocity, maxVelocity });
}

/** A humanize whose seed is not yet minted draws unpredictably, so it projects no change; its describe mints the seed first. */
function projectHumanizeNotes(action: ActionOf<'humanizeNotes'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    const { amount, velocityAmount = amount, seed } = action.payload;
    if (!notes || seed === undefined) {
        return;
    }
    notesByClipId[action.payload.clipId] = humanizeMidiNotes(notes, amount, velocityAmount, seed);
}

function projectTransposeNotes(action: ActionOf<'transposeNotes'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = transposeMidiNotes({
        notes,
        semitones: action.payload.semitones,
        noteIds: action.payload.noteIds,
    });
}

function projectQuantizeNotes(action: ActionOf<'quantizeNotes'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = quantizeMidiNotes({
        notes,
        gridSize: action.payload.gridSize,
        strength: action.payload.strength,
        swing: action.payload.swing,
        noteIds: action.payload.noteIds,
    });
}

function projectQuantizeNoteLengths(
    action: ActionOf<'quantizeNoteLengths'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = quantizeMidiNoteLengths({
        notes,
        gridSize: action.payload.gridSize,
        noteIds: action.payload.noteIds,
    });
}

function projectInvertNotes(action: ActionOf<'invertNotes'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = invertMidiNotes(notes);
}

function projectRetrogradeNotes(action: ActionOf<'retrogradeNotes'>, notesByClipId: Record<string, MidiNote[]>): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = retrogradeMidiNotes(notes);
}

function projectScaleAllVelocities(
    action: ActionOf<'scaleAllVelocities'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = scaleMidiVelocities({ notes, factor: action.payload.factor });
}

function projectSetAllVelocities(
    action: ActionOf<'setAllVelocities'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes) {
        return;
    }
    notesByClipId[action.payload.clipId] = setMidiVelocities({ notes, velocity: action.payload.velocity });
}

function projectRemoveShortMidiOverlaps(
    action: ActionOf<'removeShortMidiOverlaps'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const notes = notesByClipId[action.payload.clipId];
    if (!notes || !midiNotesEqual(notes, action.payload.expectedNotes)) {
        return;
    }
    const projected = projectShortMidiOverlapRemoval({
        notes,
        tempo: action.payload.expectedTempo,
        maximumOverlapMs: action.payload.maximumOverlapMs,
    });
    if (projected) {
        notesByClipId[action.payload.clipId] = projected.notes;
    }
}

function projectCopyMidiArticulations(
    action: ActionOf<'copyMidiArticulations'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const { sourceClipId, targetClipId, expectedSourceNotes, expectedTargetNotes, notePairs } = action.payload;
    const sourceNotes = notesByClipId[sourceClipId];
    const targetNotes = notesByClipId[targetClipId];
    if (
        !sourceNotes ||
        !targetNotes ||
        !midiNotesEqual(sourceNotes, expectedSourceNotes) ||
        !midiNotesEqual(targetNotes, expectedTargetNotes)
    ) {
        return;
    }
    const nextTargetNotes = copyMidiArticulationsToNotes({ sourceNotes, targetNotes, notePairs });
    if (nextTargetNotes) {
        notesByClipId[targetClipId] = nextTargetNotes;
    }
}

function projectRestoreTrack(action: ActionOf<'restoreTrack'>, notesByClipId: Record<string, MidiNote[]>): void {
    // `restoreMidiClipData` replaces each bucket it replays, so the
    // snapshot's buckets become the projected state for their clip ids.
    for (const [clipId, notes] of Object.entries(action.payload.midiNotesByClipId)) {
        notesByClipId[clipId] = cloneSnapshotNotes(notes);
    }
}

function projectRestoreClip(action: ActionOf<'restoreClip'>, notesByClipId: Record<string, MidiNote[]>): void {
    // `restoreMidiClipData` replaces the bucket when the removal captured
    // one and leaves the clip's notes alone when it captured none.
    if (action.payload.midiNotesSnapshot !== null) {
        notesByClipId[action.payload.clipId] = cloneSnapshotNotes(action.payload.midiNotesSnapshot);
    }
}

function projectAppendOverdubControllers(
    action: ActionOf<'appendOverdubControllers'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    for (const clip of action.payload.clips) {
        if (!clip.notes || clip.notes.length === 0) {
            continue;
        }
        const existing = notesByClipId[clip.clipId] ?? [];
        const existingIds = new Set(existing.map((note) => note.id));
        const toAppend = clip.notes
            .filter((note) => !existingIds.has(note.id))
            .map((note) => cloneMidiNoteForAdmission(note));
        if (toAppend.length > 0) {
            notesByClipId[clip.clipId] = [...existing, ...toAppend];
        }
    }
}

function projectRemoveOverdubControllers(
    action: ActionOf<'removeOverdubControllers'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    for (const clip of action.payload.clips) {
        if (!clip.noteIds || clip.noteIds.length === 0) {
            continue;
        }
        const existing = notesByClipId[clip.clipId];
        if (!existing) {
            continue;
        }
        const ids = new Set(clip.noteIds);
        const kept = existing.filter((note) => !ids.has(note.id));
        if (kept.length === existing.length) {
            continue;
        }
        if (kept.length === 0 && clip.notesListExisted === false) {
            delete notesByClipId[clip.clipId];
        } else {
            notesByClipId[clip.clipId] = kept;
        }
    }
}

// Every action type states how it changes the notes buckets: a new action does not compile until it does.
const notesProjectionByActionType: {
    readonly [Type in AppActionType]: (action: ActionOf<Type>, notesByClipId: Record<string, MidiNote[]>) => void;
} = {
    importStemSet: noNotesProjection,
    discardImportedStemSet: noNotesProjection,
    addTrack: noNotesProjection,
    removeTrack: noNotesProjection,
    discardCreatedTrack: noNotesProjection,
    restoreTrack: projectRestoreTrack,
    restoreClip: projectRestoreClip,
    discardDuplicatedClip: noNotesProjection,
    removeAllTracks: noNotesProjection,
    renameTrack: noNotesProjection,
    createTrackAlternative: noNotesProjection,
    switchTrackAlternative: noNotesProjection,
    renameTrackAlternative: noNotesProjection,
    deleteTrackAlternative: noNotesProjection,
    selectTrack: noNotesProjection,
    muteTrack: noNotesProjection,
    soloTrack: noNotesProjection,
    selectTake: noNotesProjection,
    replaceOriginalMidiTakeRow: noNotesProjection,
    replaceOriginalMidiBaseRow: noNotesProjection,
    toggleSoloSafe: noNotesProjection,
    setSoloSafe: noNotesProjection,
    restoreSoloSafe: noNotesProjection,
    armTrack: noNotesProjection,
    freezeTrack: noNotesProjection,
    unfreezeTrack: noNotesProjection,
    restoreFreezeState: noNotesProjection,
    flattenTrack: noNotesProjection,
    bounceInPlace: noNotesProjection,
    reorderTrack: noNotesProjection,
    setTempo: noNotesProjection,
    restoreTempoEdit: noNotesProjection,
    editTempoMap: noNotesProjection,
    restoreTempoMapEdit: noNotesProjection,
    setTimeSignature: noNotesProjection,
    setPlayback: noNotesProjection,
    togglePlayback: noNotesProjection,
    stopPlayback: noNotesProjection,
    toggleRecording: noNotesProjection,
    setMasterGain: noNotesProjection,
    restoreMasterGain: noNotesProjection,
    toggleLoop: noNotesProjection,
    toggleMetronome: noNotesProjection,
    setMetronomeVolume: noNotesProjection,
    setLoopRegion: noNotesProjection,
    setLoopEnabled: noNotesProjection,
    setMetronomeEnabled: noNotesProjection,
    restoreLoopRegion: noNotesProjection,
    restoreTimeSignatureChanges: noNotesProjection,
    addClip: noNotesProjection,
    moveClip: noNotesProjection,
    restoreClipPlacement: noNotesProjection,
    duplicateClip: noNotesProjection,
    duplicateClipToNextBar: noNotesProjection,
    duplicateTrack: noNotesProjection,
    removeClip: noNotesProjection,
    renameClip: noNotesProjection,
    splitClip: noNotesProjection,
    restoreClipSplitState: noNotesProjection,
    trimClipStart: noNotesProjection,
    trimClipEnd: noNotesProjection,
    restoreAudioClipStartTrim: noNotesProjection,
    restoreAudioClipSlip: noNotesProjection,
    slipClipContent: noNotesProjection,
    drawClip: noNotesProjection,
    discardDrawnClip: noNotesProjection,
    restoreDrawnClip: noNotesProjection,
    duplicateClipAt: noNotesProjection,
    moveClips: noNotesProjection,
    restoreClipMoves: noNotesProjection,
    addDevice: noNotesProjection,
    bypassDevice: noNotesProjection,
    removeDevice: noNotesProjection,
    restoreDevice: noNotesProjection,
    reorderDevices: noNotesProjection,
    setDeviceParameter: noNotesProjection,
    setExternalPluginState: noNotesProjection,
    setDeviceState: noNotesProjection,
    setFermenterPatch: noNotesProjection,
    setLevainIdentity: noNotesProjection,
    setGrandBouleDeviceState: noNotesProjection,
    setToasterFactoryKit: noNotesProjection,
    setToasterMasterGain: noNotesProjection,
    setBacteriaFactoryPatch: noNotesProjection,
    setCrustFactoryPreset: noNotesProjection,
    setGlutenFactoryPreset: noNotesProjection,
    setGrinderFactoryPreset: noNotesProjection,
    setProofPatchSelection: noNotesProjection,
    createBus: noNotesProjection,
    createFolder: noNotesProjection,
    setSend: noNotesProjection,
    setWorkspaceMode: noNotesProjection,
    openPreferencesDialog: noNotesProjection,
    openMixer: noNotesProjection,
    closeMixer: noNotesProjection,
    toggleSidebar: noNotesProjection,
    toggleInspector: noNotesProjection,
    toggleChatPanel: noNotesProjection,
    setTrackInput: noNotesProjection,
    restoreTrackInput: noNotesProjection,
    setEditingTool: noNotesProjection,
    setMarqueeSelection: noNotesProjection,
    addMarker: noNotesProjection,
    removeMarker: noNotesProjection,
    setMarkerColor: noNotesProjection,
    addSection: noNotesProjection,
    removeSection: noNotesProjection,
    renameSection: noNotesProjection,
    renameMarker: noNotesProjection,
    moveMarker: noNotesProjection,
    moveSection: noNotesProjection,
    resizeSection: noNotesProjection,
    setSectionColor: noNotesProjection,
    reorderSection: noNotesProjection,
    navigateSection: noNotesProjection,
    rehearseSection: noNotesProjection,
    restoreSectionBeats: noNotesProjection,
    setClipGainEnvelope: noNotesProjection,
    toggleClipGainEnvelope: noNotesProjection,
    addGainEnvelopePoint: noNotesProjection,
    removeGainEnvelopePoint: noNotesProjection,
    resetClipGainEnvelope: noNotesProjection,
    addModulator: noNotesProjection,
    removeModulator: noNotesProjection,
    updateModulator: noNotesProjection,
    addMapping: noNotesProjection,
    removeMapping: noNotesProjection,
    addAutomationLane: noNotesProjection,
    automateSendRange: noNotesProjection,
    automateSendRanges: noNotesProjection,
    removeSendAutomationRanges: noNotesProjection,
    renderProjectSections: noNotesProjection,
    removeRenderedProjectSections: noNotesProjection,
    automateTrackGainRange: noNotesProjection,
    automateParameterRange: noNotesProjection,
    removeTrackGainAutomationRange: noNotesProjection,
    removeSendAutomationRange: noNotesProjection,
    removeAutomationLane: noNotesProjection,
    setAutomationLaneEnabled: noNotesProjection,
    addAutomationPoint: noNotesProjection,
    insertAutomationLanePoints: noNotesProjection,
    quantizeNotes: projectQuantizeNotes,
    removeShortMidiOverlaps: projectRemoveShortMidiOverlaps,
    createDrumPreviewBranches: noNotesProjection,
    deleteDrumPreviewBranches: noNotesProjection,
    copyMidiArticulations: projectCopyMidiArticulations,
    restoreMidiClipNotes: projectNotes,
    quantizeNoteLengths: projectQuantizeNoteLengths,
    transposeNotes: projectTransposeNotes,
    humanizeNotes: projectHumanizeNotes,
    invertNotes: projectInvertNotes,
    retrogradeNotes: projectRetrogradeNotes,
    scaleVelocities: projectScaleVelocities,
    scaleAllVelocities: projectScaleAllVelocities,
    setAllVelocities: projectSetAllVelocities,
    setTrackGain: noNotesProjection,
    setTrackPan: noNotesProjection,
    setTrackColor: noNotesProjection,
    copyClip: noNotesProjection,
    cutClip: noNotesProjection,
    pasteClip: noNotesProjection,
    setClipFade: noNotesProjection,
    importMidiFile: noNotesProjection,
    normalizeClip: noNotesProjection,
    relinkClipAudioSources: noNotesProjection,
    setClipDenoiseAudio: noNotesProjection,
    reverseClip: noNotesProjection,
    restoreReversedClip: noNotesProjection,
    glueClips: noNotesProjection,
    restoreClipGlueState: noNotesProjection,
    setCompRegion: noNotesProjection,
    removeCompRegion: noNotesProjection,
    restoreCompRegionInterval: noNotesProjection,
    nudgeClip: noNotesProjection,
    crossfadeClips: noNotesProjection,
    restoreCrossfadeClips: noNotesProjection,
    setClipGain: noNotesProjection,
    setClipColor: noNotesProjection,
    lockClip: noNotesProjection,
    consolidateSelection: noNotesProjection,
    bounceSelection: noNotesProjection,
    seekPlayhead: noNotesProjection,
    setPunchIn: noNotesProjection,
    setPunchOut: noNotesProjection,
    setPunchEnabled: noNotesProjection,
    restorePunchRegion: noNotesProjection,
    togglePunch: noNotesProjection,
    toggleCountIn: noNotesProjection,
    setCountInBars: noNotesProjection,
    togglePreRoll: noNotesProjection,
    setPreRollBars: noNotesProjection,
    zoomTracksVertical: noNotesProjection,
    addTimeSignatureChange: noNotesProjection,
    removeTimeSignatureChange: noNotesProjection,
    setTrackOutput: noNotesProjection,
    addSend: noNotesProjection,
    removeSend: noNotesProjection,
    removeAutomationPoint: noNotesProjection,
    setAutomationMode: noNotesProjection,
    hideTrack: noNotesProjection,
    disableTrack: noNotesProjection,
    restoreTrackDisabled: noNotesProjection,
    setTrackHeight: noNotesProjection,
    setSnapValue: noNotesProjection,
    zoomToFit: noNotesProjection,
    zoomToSelection: noNotesProjection,
    exportProject: noNotesProjection,
    saveProject: noNotesProjection,
    newProject: noNotesProjection,
    importAudioFile: noNotesProjection,
    exportMidi: noNotesProjection,
    foldTrack: noNotesProjection,
    groupTracks: noNotesProjection,
    ungroupTracks: noNotesProjection,
    scaleAutomation: noNotesProjection,
    stretchAutomation: noNotesProjection,
    invertAutomation: noNotesProjection,
    reverseAutomation: noNotesProjection,
    thinAutomation: noNotesProjection,
    quantizeAutomation: noNotesProjection,
    restoreAutomationLanePoints: noNotesProjection,
    restoreAutomationPointPresence: noNotesProjection,
    loadPreset: noNotesProjection,
    restorePresetDeviceChain: noNotesProjection,
    savePreset: noNotesProjection,
    generateDrumPattern: noNotesProjection,
    generateMelody: noNotesProjection,
    generateChordProgression: noNotesProjection,
    setClipLoop: noNotesProjection,
    restoreClipLoop: noNotesProjection,
    setClipLoopLength: noNotesProjection,
    restoreClipLoopLength: noNotesProjection,
    createGrooveTemplate: noNotesProjection,
    renameGrooveTemplate: noNotesProjection,
    restoreGrooveTemplateName: noNotesProjection,
    deleteGrooveTemplate: noNotesProjection,
    restoreDeletedGrooveTemplate: noNotesProjection,
    assignGrooveTemplate: noNotesProjection,
    restoreGrooveAssignment: noNotesProjection,
    extractGroove: noNotesProjection,
    applyGroove: noNotesProjection,
    setClipStretchMode: noNotesProjection,
    setClipStretchRatio: noNotesProjection,
    restoreClipStretchState: noNotesProjection,
    fitClipToBeats: noNotesProjection,
    analyzeMix: noNotesProjection,
    autoFixMix: noNotesProjection,
    enableMpe: noNotesProjection,
    disableMpe: noNotesProjection,
    getLatencyReport: noNotesProjection,
    createCollabSession: noNotesProjection,
    joinCollabSession: noNotesProjection,
    leaveCollabSession: noNotesProjection,
    scanPlugins: noNotesProjection,
    loadExternalPlugin: noNotesProjection,
    audioToMidi: noNotesProjection,
    commitPitchEdit: noNotesProjection,
    restoreClipFileId: noNotesProjection,
    muteClip: noNotesProjection,
    clearSolos: noNotesProjection,
    restoreTrackSoloStates: noNotesProjection,
    setTrackNotes: noNotesProjection,
    deleteTime: noNotesProjection,
    insertTime: noNotesProjection,
    duplicateTimeRange: noNotesProjection,
    restoreTimeOperationState: noNotesProjection,
    restoreTrackHeights: noNotesProjection,
    restoreTrackGroupMemberships: noNotesProjection,
    restoreTracks: noNotesProjection,
    restoreTrackClipStates: noNotesProjection,
    discardCreatedTracks: noNotesProjection,
    discardCreatedCompGroup: noNotesProjection,
    restoreTrackAlternativeState: noNotesProjection,
    restoreScratchPadState: noNotesProjection,
    stripSilence: noNotesProjection,
    restoreStripSilenceState: noNotesProjection,
    detectTempo: noNotesProjection,
    detectKey: noNotesProjection,
    consolidateAllTracks: noNotesProjection,
    arpeggiate: projectArpeggiateNotes,
    addSidechainRoute: noNotesProjection,
    removeSidechainRoute: noNotesProjection,
    bounceToNewTrack: noNotesProjection,
    saveTrackTemplate: noNotesProjection,
    loadTrackTemplate: noNotesProjection,
    deleteTrackTemplate: noNotesProjection,
    createProjectFromTemplate: noNotesProjection,
    setProductionBrief: noNotesProjection,
    repairProjectData: noNotesProjection,
    setProjectTuning: noNotesProjection,
    setMidiOutput: noNotesProjection,
    setTrackVca: noNotesProjection,
    clearMidiOutput: noNotesProjection,
    restoreMidiOutput: noNotesProjection,
    addNotes: projectNotes,
    editMidiNotes: projectNotes,
    completeMidi: noNotesProjection,
    variationMidi: noNotesProjection,
    generateBassline: noNotesProjection,
    replayGeneratedMidi: noNotesProjection,
    autoOrganizeProject: noNotesProjection,
    addChordEvent: noNotesProjection,
    moveChordEvent: noNotesProjection,
    updateChordEvent: noNotesProjection,
    removeChordEvent: noNotesProjection,
    toggleChordTrack: noNotesProjection,
    clearChordTrack: noNotesProjection,
    restoreChordTrackState: noNotesProjection,
    clearAllMidiMappings: noNotesProjection,
    completeMidiLearn: noNotesProjection,
    removeMidiMapping: noNotesProjection,
    restoreMidiLearnMappings: noNotesProjection,
    toggleScratchPad: noNotesProjection,
    captureScratchPad: noNotesProjection,
    commitScratchPad: noNotesProjection,
    clearScratchPad: noNotesProjection,
    removeScratchPadSection: noNotesProjection,
    renameScratchPadSection: noNotesProjection,
    reorderScratchPadSection: noNotesProjection,
    setScratchPadSectionColor: noNotesProjection,
    createPatternInstance: noNotesProjection,
    detachPatternInstance: noNotesProjection,
    restorePatternInstanceLink: noNotesProjection,
    startMacroRecording: noNotesProjection,
    stopMacroRecording: noNotesProjection,
    playMacro: noNotesProjection,
    deleteMacro: noNotesProjection,
    renameMacro: noNotesProjection,
    undo: noNotesProjection,
    redo: noNotesProjection,
    toggleUndoTree: noNotesProjection,
    labelUndoBranch: noNotesProjection,
    detectSongStructure: noNotesProjection,
    createProjectVersion: noNotesProjection,
    restoreProjectVersion: noNotesProjection,
    createVersionBranch: noNotesProjection,
    generateFill: noNotesProjection,
    generateAllTransitions: noNotesProjection,
    compareToReference: noNotesProjection,
    toggleControlRoomMono: noNotesProjection,
    toggleControlRoomDim: noNotesProjection,
    setAuditionOutput: noNotesProjection,
    switchMonitor: noNotesProjection,
    getMentorTips: noNotesProjection,
    searchSamples: noNotesProjection,
    createCompGroup: noNotesProjection,
    togglePunchRecording: noNotesProjection,
    toggleLoopRecord: noNotesProjection,
    triggerScene: noNotesProjection,
    nextSetlistItem: noNotesProjection,
    previousSetlistItem: noNotesProjection,
    createAdjustmentLayer: noNotesProjection,
    removeAdjustmentLayer: noNotesProjection,
    toggleAdjustmentLayer: noNotesProjection,
    setLayerParameter: noNotesProjection,
    setLayerMix: noNotesProjection,
    addAdjustmentRegion: noNotesProjection,
    removeAdjustmentRegion: noNotesProjection,
    moveAdjustmentRegion: noNotesProjection,
    setLayerFades: noNotesProjection,
    setLayerAffectedTracks: noNotesProjection,
    setLayerInsertionIndex: noNotesProjection,
    restoreAdjustmentLayerMutation: noNotesProjection,
    detectTransients: noNotesProjection,
    quantizeTransients: noNotesProjection,
    openElasticEditor: noNotesProjection,
    closeElasticEditor: noNotesProjection,
    elasticSetSensitivity: noNotesProjection,
    elasticAddMarker: noNotesProjection,
    elasticRemoveMarker: noNotesProjection,
    elasticToggleMarkerLock: noNotesProjection,
    elasticSetTool: noNotesProjection,
    toggleNodeView: noNotesProjection,
    setClapAuxReturn: noNotesProjection,
    setControlSurface: noNotesProjection,
    addCvOutput: noNotesProjection,
    removeCvOutput: noNotesProjection,
    connectPush: noNotesProjection,
    disconnectPush: noNotesProjection,
    exportDawProject: noNotesProjection,
    importDawProject: noNotesProjection,
    loadRaveModel: noNotesProjection,
    setRaveBlend: noNotesProjection,
    enableWarping: noNotesProjection,
    setClipWarpState: noNotesProjection,
    setWarpAlgorithm: noNotesProjection,
    setWarpPitchShift: noNotesProjection,
    setYeastProcessorParam: noNotesProjection,
    setYeastArpPattern: noNotesProjection,
    setYeastProcessorBypass: noNotesProjection,
    addYeastProcessor: noNotesProjection,
    removeYeastProcessor: noNotesProjection,
    reorderYeastProcessor: noNotesProjection,
    commitRecording: noNotesProjection,
    discardRecording: noNotesProjection,
    restoreRecording: noNotesProjection,
    appendOverdubControllers: projectAppendOverdubControllers,
    removeOverdubControllers: projectRemoveOverdubControllers,
};

function lookup<Type extends AppActionType>(action: ActionOf<Type>, notesByClipId: Record<string, MidiNote[]>): void {
    notesProjectionByActionType[action.type](action, notesByClipId);
}

/**
 * Projects the notes buckets produced by earlier note writes without changing
 * project state. Ordered inverse validation uses this to validate each restore
 * against the state its predecessors will leave behind.
 */
export function projectMidiNotesByClipIdThroughRestores(actions: readonly AppAction[]): Record<string, MidiNote[]> {
    const notesByClipId: Record<string, MidiNote[]> = {};
    for (const [clipId, notes] of Object.entries(midiStore.value?.notesByClipId ?? {})) {
        notesByClipId[clipId] = notes.map((note) => structuredClone(note));
    }

    for (const action of actions) {
        lookup(action, notesByClipId);
    }

    return notesByClipId;
}
