import { type AppActionType } from '#/utils/handlerContract';

import { type CommandApplicationAssignedId } from '../models/VersionedCommandEnvelope';

import { isYeastProcessorApplicationId } from './isYeastProcessorApplicationId';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringId(source: unknown, field: string, argument: string): CommandApplicationAssignedId[] {
    if (!isRecord(source)) {
        return [];
    }
    const value = source[field];
    return typeof value === 'string' && value !== '' ? [{ argument, value }] : [];
}

/** The `field` id of each record in `source[list]`, named by its `prefix`ed argument path. */
function readListedIds(source: unknown, prefix: string, list: string, field: string): CommandApplicationAssignedId[] {
    if (!isRecord(source)) {
        return [];
    }
    const entries = source[list];
    if (!Array.isArray(entries)) {
        return [];
    }
    return entries.flatMap((entry: unknown, index) =>
        readStringId(entry, field, `${prefix}${list}[${String(index)}].${field}`)
    );
}

type CommandArguments = Readonly<Record<string, unknown>>;

/** The id at each position of `source[list]`, named by its indexed argument path. */
function readIdList(source: CommandArguments, list: string): CommandApplicationAssignedId[] {
    const entries = source[list];
    if (!Array.isArray(entries)) {
        return [];
    }
    return entries.flatMap((entry: unknown, index) => readStringId({ id: entry }, 'id', `${list}[${String(index)}]`));
}

type HandlerMintedIdReader = (argumentsValue: CommandArguments) => CommandApplicationAssignedId[];

const noHandlerMintedIds = null;

function readGlobalTimeReplayPlanIds(argumentsValue: CommandArguments): CommandApplicationAssignedId[] {
    const replayPlan = argumentsValue.replayPlan;
    if (!isRecord(replayPlan)) {
        return [];
    }
    const midi = isRecord(replayPlan.midi) ? replayPlan.midi : null;
    return [
        ...readListedIds(replayPlan, 'replayPlan.', 'clips', 'targetClipId'),
        ...readListedIds(midi, 'replayPlan.midi.', 'notes', 'targetNoteId'),
    ];
}

/**
 * Commands whose arguments are derived from project state when they compile, so the ids they
 * create cannot be drawn before the handler or the state guards run: how many lanes a glue migrates
 * or segments a strip cuts is only known from the project, and a copy's id is drawn by its handler. Each reader names, in the compiled
 * arguments, every id drawn for a project entity the command creates. A render job is not one: the
 * receipt links it under `links.render`, and the batch digest reads those ids itself.
 */
const HANDLER_MINTED_ID_READERS: { readonly [Type in AppActionType]: HandlerMintedIdReader | null } = {
    importStemSet: noHandlerMintedIds,
    discardImportedStemSet: noHandlerMintedIds,
    addTrack: noHandlerMintedIds,
    removeTrack: noHandlerMintedIds,
    discardCreatedTrack: noHandlerMintedIds,
    restoreTrack: noHandlerMintedIds,
    restoreClip: noHandlerMintedIds,
    discardDuplicatedClip: noHandlerMintedIds,
    removeAllTracks: noHandlerMintedIds,
    renameTrack: noHandlerMintedIds,
    createTrackAlternative: noHandlerMintedIds,
    switchTrackAlternative: noHandlerMintedIds,
    renameTrackAlternative: noHandlerMintedIds,
    deleteTrackAlternative: noHandlerMintedIds,
    selectTrack: noHandlerMintedIds,
    muteTrack: noHandlerMintedIds,
    soloTrack: noHandlerMintedIds,
    selectTake: noHandlerMintedIds,
    replaceOriginalMidiTakeRow: noHandlerMintedIds,
    replaceOriginalMidiBaseRow: noHandlerMintedIds,
    toggleSoloSafe: noHandlerMintedIds,
    setSoloSafe: noHandlerMintedIds,
    restoreSoloSafe: noHandlerMintedIds,
    armTrack: noHandlerMintedIds,
    freezeTrack: noHandlerMintedIds,
    unfreezeTrack: noHandlerMintedIds,
    restoreFreezeState: noHandlerMintedIds,
    flattenTrack: noHandlerMintedIds,
    bounceInPlace: noHandlerMintedIds,
    reorderTrack: noHandlerMintedIds,
    setTempo: noHandlerMintedIds,
    restoreTempoEdit: noHandlerMintedIds,
    editTempoMap: (argumentsValue) => {
        if (isRecord(argumentsValue.edit) && argumentsValue.edit.type === 'remove') {
            return [];
        }
        const plan = argumentsValue.rowPlan;
        if (!isRecord(plan) || !Array.isArray(plan.before) || !Array.isArray(plan.after)) {
            return [];
        }
        const beforeIds = new Set(
            plan.before.flatMap((row: unknown) => (isRecord(row) && typeof row.id === 'string' ? [row.id] : []))
        );
        return plan.after.flatMap((row: unknown, index) => {
            if (!isRecord(row) || typeof row.id !== 'string' || beforeIds.has(row.id)) {
                return [];
            }
            return readStringId(row, 'id', `rowPlan.after[${String(index)}].id`);
        });
    },
    restoreTempoMapEdit: noHandlerMintedIds,
    setTimeSignature: noHandlerMintedIds,
    setPlayback: noHandlerMintedIds,
    togglePlayback: noHandlerMintedIds,
    stopPlayback: noHandlerMintedIds,
    toggleRecording: noHandlerMintedIds,
    setMasterGain: noHandlerMintedIds,
    restoreMasterGain: noHandlerMintedIds,
    toggleLoop: noHandlerMintedIds,
    toggleMetronome: noHandlerMintedIds,
    setMetronomeVolume: noHandlerMintedIds,
    setLoopRegion: noHandlerMintedIds,
    setLoopEnabled: noHandlerMintedIds,
    setMetronomeEnabled: noHandlerMintedIds,
    restoreLoopRegion: noHandlerMintedIds,
    restoreTimeSignatureChanges: noHandlerMintedIds,
    addClip: noHandlerMintedIds,
    moveClip: noHandlerMintedIds,
    restoreClipPlacement: noHandlerMintedIds,
    duplicateClip: noHandlerMintedIds,
    duplicateClipToNextBar: noHandlerMintedIds,
    duplicateTrack: noHandlerMintedIds,
    removeClip: noHandlerMintedIds,
    renameClip: noHandlerMintedIds,
    splitClip: (argumentsValue) => readIdList(argumentsValue, 'targetNoteIds'),
    restoreClipSplitState: noHandlerMintedIds,
    trimClipStart: noHandlerMintedIds,
    trimClipEnd: noHandlerMintedIds,
    restoreAudioClipStartTrim: noHandlerMintedIds,
    restoreAudioClipSlip: noHandlerMintedIds,
    slipClipContent: noHandlerMintedIds,
    drawClip: noHandlerMintedIds,
    discardDrawnClip: noHandlerMintedIds,
    restoreDrawnClip: noHandlerMintedIds,
    duplicateClipAt: (argumentsValue) => readStringId(argumentsValue, 'targetClipId', 'targetClipId'),
    moveClips: noHandlerMintedIds,
    restoreClipMoves: noHandlerMintedIds,
    addDevice: noHandlerMintedIds,
    bypassDevice: noHandlerMintedIds,
    removeDevice: noHandlerMintedIds,
    restoreDevice: noHandlerMintedIds,
    reorderDevices: noHandlerMintedIds,
    setDeviceParameter: noHandlerMintedIds,
    setExternalPluginState: noHandlerMintedIds,
    setDeviceState: noHandlerMintedIds,
    setFermenterPatch: noHandlerMintedIds,
    setLevainIdentity: noHandlerMintedIds,
    setGrandBouleDeviceState: noHandlerMintedIds,
    setToasterFactoryKit: noHandlerMintedIds,
    setToasterMasterGain: noHandlerMintedIds,
    setBacteriaFactoryPatch: noHandlerMintedIds,
    setCrustFactoryPreset: noHandlerMintedIds,
    setGlutenFactoryPreset: noHandlerMintedIds,
    setGrinderFactoryPreset: noHandlerMintedIds,
    setProofPatchSelection: noHandlerMintedIds,
    createBus: noHandlerMintedIds,
    createFolder: noHandlerMintedIds,
    setSend: noHandlerMintedIds,
    setWorkspaceMode: noHandlerMintedIds,
    openPreferencesDialog: noHandlerMintedIds,
    openMixer: noHandlerMintedIds,
    closeMixer: noHandlerMintedIds,
    toggleSidebar: noHandlerMintedIds,
    toggleInspector: noHandlerMintedIds,
    toggleChatPanel: noHandlerMintedIds,
    setTrackInput: noHandlerMintedIds,
    restoreTrackInput: noHandlerMintedIds,
    setEditingTool: noHandlerMintedIds,
    setMarqueeSelection: noHandlerMintedIds,
    addMarker: noHandlerMintedIds,
    removeMarker: noHandlerMintedIds,
    setMarkerColor: noHandlerMintedIds,
    addSection: noHandlerMintedIds,
    removeSection: noHandlerMintedIds,
    renameSection: noHandlerMintedIds,
    renameMarker: noHandlerMintedIds,
    moveMarker: noHandlerMintedIds,
    moveSection: noHandlerMintedIds,
    resizeSection: noHandlerMintedIds,
    setSectionColor: noHandlerMintedIds,
    reorderSection: noHandlerMintedIds,
    navigateSection: noHandlerMintedIds,
    rehearseSection: noHandlerMintedIds,
    restoreSectionBeats: noHandlerMintedIds,
    setClipGainEnvelope: noHandlerMintedIds,
    toggleClipGainEnvelope: noHandlerMintedIds,
    addGainEnvelopePoint: noHandlerMintedIds,
    removeGainEnvelopePoint: noHandlerMintedIds,
    resetClipGainEnvelope: noHandlerMintedIds,
    addModulator: noHandlerMintedIds,
    removeModulator: noHandlerMintedIds,
    updateModulator: noHandlerMintedIds,
    addMapping: noHandlerMintedIds,
    removeMapping: noHandlerMintedIds,
    addAutomationLane: noHandlerMintedIds,
    automateSendRange: noHandlerMintedIds,
    automateSendRanges: noHandlerMintedIds,
    removeSendAutomationRanges: noHandlerMintedIds,
    renderProjectSections: noHandlerMintedIds,
    removeRenderedProjectSections: noHandlerMintedIds,
    automateTrackGainRange: noHandlerMintedIds,
    automateParameterRange: noHandlerMintedIds,
    removeTrackGainAutomationRange: noHandlerMintedIds,
    removeSendAutomationRange: noHandlerMintedIds,
    removeAutomationLane: noHandlerMintedIds,
    setAutomationLaneEnabled: noHandlerMintedIds,
    addAutomationPoint: noHandlerMintedIds,
    insertAutomationLanePoints: noHandlerMintedIds,
    quantizeNotes: noHandlerMintedIds,
    editMidiNotes: noHandlerMintedIds,
    removeShortMidiOverlaps: noHandlerMintedIds,
    createDrumPreviewBranches: noHandlerMintedIds,
    deleteDrumPreviewBranches: noHandlerMintedIds,
    pruneUnreachableYeastRacks: noHandlerMintedIds,
    copyMidiArticulations: noHandlerMintedIds,
    restoreMidiClipNotes: noHandlerMintedIds,
    quantizeNoteLengths: noHandlerMintedIds,
    transposeNotes: noHandlerMintedIds,
    humanizeNotes: noHandlerMintedIds,
    invertNotes: noHandlerMintedIds,
    retrogradeNotes: noHandlerMintedIds,
    scaleVelocities: noHandlerMintedIds,
    scaleAllVelocities: noHandlerMintedIds,
    setAllVelocities: noHandlerMintedIds,
    setTrackGain: noHandlerMintedIds,
    setTrackPan: noHandlerMintedIds,
    setTrackColor: noHandlerMintedIds,
    copyClip: noHandlerMintedIds,
    cutClip: noHandlerMintedIds,
    pasteClip: noHandlerMintedIds,
    setClipFade: noHandlerMintedIds,
    importMidiFile: noHandlerMintedIds,
    normalizeClip: noHandlerMintedIds,
    relinkClipAudioSources: noHandlerMintedIds,
    setClipDenoiseAudio: noHandlerMintedIds,
    reverseClip: noHandlerMintedIds,
    restoreReversedClip: noHandlerMintedIds,
    glueClips: (argumentsValue) => [
        ...readStringId(argumentsValue, 'targetClipId', 'targetClipId'),
        ...readListedIds(argumentsValue.replacement, 'replacement.', 'clipAutomationLanes', 'id'),
    ],
    restoreClipGlueState: noHandlerMintedIds,
    setCompRegion: noHandlerMintedIds,
    removeCompRegion: noHandlerMintedIds,
    restoreCompRegionInterval: noHandlerMintedIds,
    nudgeClip: noHandlerMintedIds,
    crossfadeClips: noHandlerMintedIds,
    restoreCrossfadeClips: noHandlerMintedIds,
    setClipGain: noHandlerMintedIds,
    setClipColor: noHandlerMintedIds,
    setClipFollowAction: noHandlerMintedIds,
    lockClip: noHandlerMintedIds,
    consolidateSelection: noHandlerMintedIds,
    bounceSelection: noHandlerMintedIds,
    seekPlayhead: noHandlerMintedIds,
    setPunchIn: noHandlerMintedIds,
    setPunchOut: noHandlerMintedIds,
    setPunchEnabled: noHandlerMintedIds,
    restorePunchRegion: noHandlerMintedIds,
    togglePunch: noHandlerMintedIds,
    toggleCountIn: noHandlerMintedIds,
    setCountInBars: noHandlerMintedIds,
    togglePreRoll: noHandlerMintedIds,
    setPreRollBars: noHandlerMintedIds,
    zoomTracksVertical: noHandlerMintedIds,
    addTimeSignatureChange: noHandlerMintedIds,
    removeTimeSignatureChange: noHandlerMintedIds,
    setTrackOutput: noHandlerMintedIds,
    addSend: noHandlerMintedIds,
    removeSend: noHandlerMintedIds,
    removeAutomationPoint: noHandlerMintedIds,
    setAutomationMode: noHandlerMintedIds,
    hideTrack: noHandlerMintedIds,
    disableTrack: noHandlerMintedIds,
    restoreTrackDisabled: noHandlerMintedIds,
    setTrackHeight: noHandlerMintedIds,
    setSnapValue: noHandlerMintedIds,
    zoomToFit: noHandlerMintedIds,
    zoomToSelection: noHandlerMintedIds,
    exportProject: noHandlerMintedIds,
    saveProject: noHandlerMintedIds,
    newProject: noHandlerMintedIds,
    importAudioFile: noHandlerMintedIds,
    exportMidi: noHandlerMintedIds,
    foldTrack: noHandlerMintedIds,
    groupTracks: noHandlerMintedIds,
    ungroupTracks: noHandlerMintedIds,
    scaleAutomation: noHandlerMintedIds,
    stretchAutomation: noHandlerMintedIds,
    invertAutomation: noHandlerMintedIds,
    reverseAutomation: noHandlerMintedIds,
    thinAutomation: noHandlerMintedIds,
    quantizeAutomation: noHandlerMintedIds,
    restoreAutomationLanePoints: noHandlerMintedIds,
    recordHostedParameterTouch: noHandlerMintedIds,
    restoreAutomationPointPresence: noHandlerMintedIds,
    loadPreset: noHandlerMintedIds,
    restorePresetDeviceChain: noHandlerMintedIds,
    savePreset: noHandlerMintedIds,
    generateDrumPattern: noHandlerMintedIds,
    generateMelody: noHandlerMintedIds,
    generateChordProgression: noHandlerMintedIds,
    setClipLoop: noHandlerMintedIds,
    restoreClipLoop: noHandlerMintedIds,
    setClipLoopLength: noHandlerMintedIds,
    restoreClipLoopLength: noHandlerMintedIds,
    createGrooveTemplate: noHandlerMintedIds,
    renameGrooveTemplate: noHandlerMintedIds,
    editMixerSnapshot: noHandlerMintedIds,
    applyMixerSnapshot: noHandlerMintedIds,
    restoreGrooveTemplateName: noHandlerMintedIds,
    deleteGrooveTemplate: noHandlerMintedIds,
    restoreDeletedGrooveTemplate: noHandlerMintedIds,
    assignGrooveTemplate: noHandlerMintedIds,
    restoreGrooveAssignment: noHandlerMintedIds,
    extractGroove: noHandlerMintedIds,
    applyGroove: noHandlerMintedIds,
    setClipStretchMode: noHandlerMintedIds,
    setClipStretchRatio: noHandlerMintedIds,
    restoreClipStretchState: noHandlerMintedIds,
    fitClipToBeats: noHandlerMintedIds,
    analyzeMix: noHandlerMintedIds,
    autoFixMix: noHandlerMintedIds,
    enableMpe: noHandlerMintedIds,
    disableMpe: noHandlerMintedIds,
    getLatencyReport: noHandlerMintedIds,
    createCollabSession: noHandlerMintedIds,
    joinCollabSession: noHandlerMintedIds,
    leaveCollabSession: noHandlerMintedIds,
    scanPlugins: noHandlerMintedIds,
    loadExternalPlugin: noHandlerMintedIds,
    audioToMidi: noHandlerMintedIds,
    commitPitchEdit: noHandlerMintedIds,
    restoreClipFileId: noHandlerMintedIds,
    muteClip: noHandlerMintedIds,
    clearSolos: noHandlerMintedIds,
    restoreTrackSoloStates: noHandlerMintedIds,
    setTrackNotes: noHandlerMintedIds,
    deleteTime: readGlobalTimeReplayPlanIds,
    insertTime: noHandlerMintedIds,
    duplicateTimeRange: readGlobalTimeReplayPlanIds,
    restoreTimeOperationState: noHandlerMintedIds,
    restoreTrackHeights: noHandlerMintedIds,
    restoreTrackGroupMemberships: noHandlerMintedIds,
    restoreTracks: noHandlerMintedIds,
    restoreTrackClipStates: noHandlerMintedIds,
    discardCreatedTracks: noHandlerMintedIds,
    discardCreatedCompGroup: noHandlerMintedIds,
    restoreTrackAlternativeState: noHandlerMintedIds,
    restoreScratchPadState: noHandlerMintedIds,
    stripSilence: (argumentsValue) => [
        ...readListedIds(argumentsValue.replacement, 'replacement.', 'clips', 'id'),
        ...readListedIds(argumentsValue.replacement, 'replacement.', 'clipAutomationLanes', 'id'),
    ],
    restoreStripSilenceState: noHandlerMintedIds,
    detectTempo: noHandlerMintedIds,
    detectKey: noHandlerMintedIds,
    consolidateAllTracks: noHandlerMintedIds,
    arpeggiate: (argumentsValue) => readListedIds(argumentsValue, '', 'addedNotes', 'id'),
    addSidechainRoute: noHandlerMintedIds,
    removeSidechainRoute: noHandlerMintedIds,
    bounceToNewTrack: noHandlerMintedIds,
    saveTrackTemplate: noHandlerMintedIds,
    loadTrackTemplate: noHandlerMintedIds,
    deleteTrackTemplate: noHandlerMintedIds,
    createProjectFromTemplate: noHandlerMintedIds,
    setProductionBrief: noHandlerMintedIds,
    repairProjectData: noHandlerMintedIds,
    setProjectPanLaw: noHandlerMintedIds,
    setProjectTuning: noHandlerMintedIds,
    setMidiOutput: noHandlerMintedIds,
    setTrackVca: noHandlerMintedIds,
    clearMidiOutput: noHandlerMintedIds,
    restoreMidiOutput: noHandlerMintedIds,
    addNotes: noHandlerMintedIds,
    completeMidi: noHandlerMintedIds,
    variationMidi: noHandlerMintedIds,
    generateBassline: noHandlerMintedIds,
    replayGeneratedMidi: noHandlerMintedIds,
    autoOrganizeProject: noHandlerMintedIds,
    addChordEvent: noHandlerMintedIds,
    moveChordEvent: noHandlerMintedIds,
    updateChordEvent: noHandlerMintedIds,
    removeChordEvent: noHandlerMintedIds,
    toggleChordTrack: noHandlerMintedIds,
    clearChordTrack: noHandlerMintedIds,
    restoreChordTrackState: noHandlerMintedIds,
    clearAllMidiMappings: noHandlerMintedIds,
    completeMidiLearn: noHandlerMintedIds,
    removeMidiMapping: noHandlerMintedIds,
    restoreMidiLearnMappings: noHandlerMintedIds,
    setSetlist: noHandlerMintedIds,
    toggleScratchPad: noHandlerMintedIds,
    captureScratchPad: (argumentsValue) => readIdList(argumentsValue, 'sectionIds'),
    commitScratchPad: noHandlerMintedIds,
    clearScratchPad: noHandlerMintedIds,
    removeScratchPadSection: noHandlerMintedIds,
    renameScratchPadSection: noHandlerMintedIds,
    reorderScratchPadSection: noHandlerMintedIds,
    setScratchPadSectionColor: noHandlerMintedIds,
    createPatternInstance: noHandlerMintedIds,
    detachPatternInstance: noHandlerMintedIds,
    restorePatternInstanceLink: noHandlerMintedIds,
    startMacroRecording: noHandlerMintedIds,
    stopMacroRecording: noHandlerMintedIds,
    playMacro: noHandlerMintedIds,
    deleteMacro: noHandlerMintedIds,
    renameMacro: noHandlerMintedIds,
    undo: noHandlerMintedIds,
    redo: noHandlerMintedIds,
    toggleUndoTree: noHandlerMintedIds,
    labelUndoBranch: noHandlerMintedIds,
    detectSongStructure: noHandlerMintedIds,
    createProjectVersion: noHandlerMintedIds,
    restoreProjectVersion: noHandlerMintedIds,
    createVersionBranch: noHandlerMintedIds,
    generateFill: noHandlerMintedIds,
    generateAllTransitions: noHandlerMintedIds,
    compareToReference: noHandlerMintedIds,
    toggleControlRoomMono: noHandlerMintedIds,
    toggleControlRoomDim: noHandlerMintedIds,
    setAuditionOutput: noHandlerMintedIds,
    switchMonitor: noHandlerMintedIds,
    getMentorTips: noHandlerMintedIds,
    searchSamples: noHandlerMintedIds,
    createCompGroup: noHandlerMintedIds,
    togglePunchRecording: noHandlerMintedIds,
    editLoopStationSlot: noHandlerMintedIds,
    toggleLoopRecord: noHandlerMintedIds,
    triggerScene: noHandlerMintedIds,
    nextSetlistItem: noHandlerMintedIds,
    previousSetlistItem: noHandlerMintedIds,
    createAdjustmentLayer: noHandlerMintedIds,
    removeAdjustmentLayer: noHandlerMintedIds,
    toggleAdjustmentLayer: noHandlerMintedIds,
    setLayerParameter: noHandlerMintedIds,
    setLayerMix: noHandlerMintedIds,
    addAdjustmentRegion: noHandlerMintedIds,
    removeAdjustmentRegion: noHandlerMintedIds,
    moveAdjustmentRegion: noHandlerMintedIds,
    setLayerFades: noHandlerMintedIds,
    setLayerAffectedTracks: noHandlerMintedIds,
    setLayerInsertionIndex: noHandlerMintedIds,
    restoreAdjustmentLayerMutation: noHandlerMintedIds,
    detectTransients: noHandlerMintedIds,
    quantizeTransients:
        // The head slice keeps the target's own id, which the command targets rather than mints.
        (argumentsValue) => {
            const replacement = isRecord(argumentsValue.plan) ? argumentsValue.plan.replacement : undefined;
            return [
                ...readListedIds(replacement, 'plan.replacement.', 'clips', 'id').filter(
                    (assigned) => assigned.value !== argumentsValue.clipId
                ),
                ...readListedIds(replacement, 'plan.replacement.', 'clipAutomationLanes', 'id'),
            ];
        },
    openElasticEditor: noHandlerMintedIds,
    closeElasticEditor: noHandlerMintedIds,
    elasticSetSensitivity: noHandlerMintedIds,
    elasticAddMarker: noHandlerMintedIds,
    elasticRemoveMarker: noHandlerMintedIds,
    elasticToggleMarkerLock: noHandlerMintedIds,
    elasticSetTool: noHandlerMintedIds,
    toggleNodeView: noHandlerMintedIds,
    setClapAuxReturn: noHandlerMintedIds,
    setControlSurface: noHandlerMintedIds,
    addCvOutput: noHandlerMintedIds,
    removeCvOutput: noHandlerMintedIds,
    connectPush: noHandlerMintedIds,
    disconnectPush: noHandlerMintedIds,
    exportDawProject: noHandlerMintedIds,
    importDawProject: noHandlerMintedIds,
    loadRaveModel: noHandlerMintedIds,
    setRaveBlend: noHandlerMintedIds,
    enableWarping: noHandlerMintedIds,
    setClipWarpState: noHandlerMintedIds,
    setWarpAlgorithm: noHandlerMintedIds,
    setWarpPitchShift: noHandlerMintedIds,
    setYeastProcessorParam: noHandlerMintedIds,
    setYeastArpPattern: noHandlerMintedIds,
    setYeastProcessorBypass: noHandlerMintedIds,
    addYeastProcessor: (argumentsValue) => {
        if (
            argumentsValue.restore !== undefined ||
            !isYeastProcessorApplicationId(argumentsValue.processorId) ||
            argumentsValue.processorId === argumentsValue.deviceId
        ) {
            return [];
        }
        return readStringId(argumentsValue, 'processorId', 'processorId');
    },
    removeYeastProcessor: noHandlerMintedIds,
    reorderYeastProcessor: noHandlerMintedIds,
    commitRecording: noHandlerMintedIds,
    discardRecording: noHandlerMintedIds,
    restoreRecording: noHandlerMintedIds,
    appendOverdubControllers: noHandlerMintedIds,
    addMidiFx: noHandlerMintedIds,
    removeMidiFx: noHandlerMintedIds,
    bypassMidiFx: noHandlerMintedIds,
    updateMidiFxParam: noHandlerMintedIds,
    removeOverdubControllers: noHandlerMintedIds,
};

function isKnownActionType(operation: string): operation is AppActionType {
    return Object.hasOwn(HANDLER_MINTED_ID_READERS, operation);
}

/**
 * Every id drawn for the objects a command creates after `materializeCommandApplicationIds` has
 * run, read from the arguments the command compiled. The record of assigned ids names them beside
 * the ones that materialization drew, so a hash that stands minted ids as ordinals reaches them.
 */
export function readHandlerMintedApplicationIds(
    operation: string,
    argumentsValue: CommandArguments
): CommandApplicationAssignedId[] {
    if (!isKnownActionType(operation)) {
        return [];
    }
    return HANDLER_MINTED_ID_READERS[operation]?.(argumentsValue) ?? [];
}
