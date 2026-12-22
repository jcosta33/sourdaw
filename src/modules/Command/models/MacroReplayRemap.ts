import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { type MacroReplayIdMappings } from './MacroReplayIdMappings';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

type AutomationPointSnapshots = ActionOf<'restoreAutomationLanePoints'>['payload']['points'];

function remapAutomationPointSnapshots(
    points: AutomationPointSnapshots,
    mappings: MacroReplayIdMappings
): AutomationPointSnapshots {
    return points.map((point) =>
        point.id ? { ...point, id: mappings.automationPointIds.get(point.id) ?? point.id } : point
    );
}

export function leaveReferencesUnmapped(): void {
    // The action names no id a replay re-mints.
}

function remapChordEvent(
    action: ActionOf<'moveChordEvent' | 'updateChordEvent' | 'removeChordEvent'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.eventId = mappings.chordEventIds.get(action.payload.eventId) ?? action.payload.eventId;
}

function remapMarker(action: ActionOf<'removeMarker' | 'setMarkerColor'>, mappings: MacroReplayIdMappings): void {
    action.payload.markerId = mappings.markerIds.get(action.payload.markerId) ?? action.payload.markerId;
}

function remapSection(action: ActionOf<'removeSection' | 'renameSection'>, mappings: MacroReplayIdMappings): void {
    action.payload.sectionId = mappings.sectionIds.get(action.payload.sectionId) ?? action.payload.sectionId;
}

function remapScratchPadSection(
    action: ActionOf<
        'removeScratchPadSection' | 'renameScratchPadSection' | 'reorderScratchPadSection' | 'setScratchPadSectionColor'
    >,
    mappings: MacroReplayIdMappings
): void {
    action.payload.sectionId = mappings.scratchPadSectionIds.get(action.payload.sectionId) ?? action.payload.sectionId;
}

function remapTrackAlternative(
    action: ActionOf<'renameTrackAlternative' | 'switchTrackAlternative'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.alternativeId =
        mappings.trackAlternativeIds.get(action.payload.alternativeId) ?? action.payload.alternativeId;
}

function remapDeletedTrackAlternative(
    action: ActionOf<'deleteTrackAlternative'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.alternativeId =
        mappings.trackAlternativeIds.get(action.payload.alternativeId) ?? action.payload.alternativeId;
    // Recorded via revertAction (no skipMacroRecording): a create's undo inverse
    // is a deleteTrackAlternative whose fallbackAlternativeId references another
    // recorded alternative — remap it too or the replayed delete degrades to the
    // first-in-list fallback and restores the wrong active alternative.
    if (action.payload.fallbackAlternativeId) {
        action.payload.fallbackAlternativeId =
            mappings.trackAlternativeIds.get(action.payload.fallbackAlternativeId) ??
            action.payload.fallbackAlternativeId;
    }
}

function remapSidechainRoute(action: ActionOf<'removeSidechainRoute'>, mappings: MacroReplayIdMappings): void {
    if (action.payload.routeId) {
        action.payload.routeId = mappings.sidechainRouteIds.get(action.payload.routeId) ?? action.payload.routeId;
    }
}

function remapVca(action: ActionOf<'assignToVca' | 'setVcaGain'>, mappings: MacroReplayIdMappings): void {
    action.payload.vcaGroupId = mappings.vcaGroupIds.get(action.payload.vcaGroupId) ?? action.payload.vcaGroupId;
}

function remapAutomationLane(
    action: ActionOf<
        | 'removeAutomationLane'
        | 'setAutomationLaneEnabled'
        | 'addAutomationPoint'
        | 'scaleAutomation'
        | 'stretchAutomation'
        | 'invertAutomation'
        | 'reverseAutomation'
        | 'thinAutomation'
        | 'quantizeAutomation'
    >,
    mappings: MacroReplayIdMappings
): void {
    action.payload.laneId = mappings.automationLaneIds.get(action.payload.laneId) ?? action.payload.laneId;
}

function remapAutomationPoint(action: ActionOf<'removeAutomationPoint'>, mappings: MacroReplayIdMappings): void {
    action.payload.laneId = mappings.automationLaneIds.get(action.payload.laneId) ?? action.payload.laneId;
    if (action.payload.pointId) {
        action.payload.pointId = mappings.automationPointIds.get(action.payload.pointId) ?? action.payload.pointId;
    }
}

function remapAutomationLanePoints(
    action: ActionOf<'restoreAutomationLanePoints'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.laneId = mappings.automationLaneIds.get(action.payload.laneId) ?? action.payload.laneId;
    action.payload.points = remapAutomationPointSnapshots(action.payload.points, mappings);
    if (action.payload.expectedPoints) {
        action.payload.expectedPoints = remapAutomationPointSnapshots(action.payload.expectedPoints, mappings);
    }
}

function remapAdjustmentLayer(
    action: ActionOf<
        | 'removeAdjustmentLayer'
        | 'toggleAdjustmentLayer'
        | 'setLayerParameter'
        | 'setLayerMix'
        | 'setLayerAffectedTracks'
        | 'setLayerInsertionIndex'
    >,
    mappings: MacroReplayIdMappings
): void {
    action.payload.layerId = mappings.layerIds.get(action.payload.layerId) ?? action.payload.layerId;
}

function remapAdjustmentRegion(
    action: ActionOf<'moveAdjustmentRegion' | 'setLayerFades'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.regionId = mappings.regionIds.get(action.payload.regionId) ?? action.payload.regionId;
}

function remapAdjustmentLayerRegion(action: ActionOf<'removeAdjustmentRegion'>, mappings: MacroReplayIdMappings): void {
    action.payload.layerId = mappings.layerIds.get(action.payload.layerId) ?? action.payload.layerId;
    action.payload.regionId = mappings.regionIds.get(action.payload.regionId) ?? action.payload.regionId;
}

function remapClip(
    action: ActionOf<
        | 'moveClip'
        | 'restoreClipPlacement'
        | 'removeClip'
        | 'discardDuplicatedClip'
        | 'renameClip'
        | 'trimClipStart'
        | 'trimClipEnd'
        | 'restoreAudioClipStartTrim'
        | 'restoreAudioClipSlip'
        | 'slipClipContent'
        | 'discardDrawnClip'
        | 'restoreDrawnClip'
        | 'setClipGainEnvelope'
        | 'toggleClipGainEnvelope'
        | 'addGainEnvelopePoint'
        | 'removeGainEnvelopePoint'
        | 'resetClipGainEnvelope'
        | 'setClipFade'
        | 'normalizeClip'
        | 'reverseClip'
        | 'restoreReversedClip'
        | 'nudgeClip'
        | 'setClipGain'
        | 'setClipColor'
        | 'lockClip'
        | 'exportMidi'
        | 'setClipLoop'
        | 'restoreClipLoop'
        | 'setClipLoopLength'
        | 'restoreClipLoopLength'
        | 'setClipStretchMode'
        | 'setClipStretchRatio'
        | 'restoreClipStretchState'
        | 'fitClipToBeats'
        | 'muteClip'
        | 'stripSilence'
        | 'arpeggiate'
        | 'detectTransients'
        | 'quantizeTransients'
        | 'enableWarping'
        | 'setClipWarpState'
        | 'detachPatternInstance'
        | 'quantizeNotes'
        | 'removeShortMidiOverlaps'
        | 'quantizeNoteLengths'
        | 'transposeNotes'
        | 'humanizeNotes'
        | 'invertNotes'
        | 'retrogradeNotes'
        | 'scaleVelocities'
        | 'scaleAllVelocities'
        | 'setAllVelocities'
        | 'extractGroove'
        | 'applyGroove'
        | 'addNotes'
        | 'openElasticEditor'
        | 'elasticAddMarker'
        | 'setWarpAlgorithm'
        | 'setWarpPitchShift'
        | 'audioToMidi'
        | 'detectTempo'
        | 'detectKey'
        | 'completeMidi'
        | 'variationMidi'
        | 'generateBassline'
        | 'commitPitchEdit'
        | 'restoreClipFileId'
        | 'discardRecording'
    >,
    mappings: MacroReplayIdMappings
): void {
    action.payload.clipId = mappings.clipIds.get(action.payload.clipId) ?? action.payload.clipId;
}

function remapMoveClips(action: ActionOf<'moveClips'>, mappings: MacroReplayIdMappings): void {
    action.payload.moves = action.payload.moves.map((move) => ({
        ...move,
        clipId: mappings.clipIds.get(move.clipId) ?? move.clipId,
    }));
}

function remapRestoreClipMoves(action: ActionOf<'restoreClipMoves'>, mappings: MacroReplayIdMappings): void {
    action.payload.movedClips = action.payload.movedClips.map((move) => ({
        ...move,
        clipId: mappings.clipIds.get(move.clipId) ?? move.clipId,
    }));
    action.payload.neighborShifts = action.payload.neighborShifts.map((shift) => ({
        ...shift,
        clipId: mappings.clipIds.get(shift.clipId) ?? shift.clipId,
    }));
}

function remapRestoreMidiClipNotes(action: ActionOf<'restoreMidiClipNotes'>, mappings: MacroReplayIdMappings): void {
    action.payload.clipId = mappings.clipIds.get(action.payload.clipId) ?? action.payload.clipId;
    if (action.payload.articulationReplayGuard) {
        action.payload.articulationReplayGuard.sourceClipId =
            mappings.clipIds.get(action.payload.articulationReplayGuard.sourceClipId) ??
            action.payload.articulationReplayGuard.sourceClipId;
    }
}

function remapRestorePatternInstanceLink(
    action: ActionOf<'restorePatternInstanceLink'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.clipId = mappings.clipIds.get(action.payload.clipId) ?? action.payload.clipId;
    if (action.payload.expected.parentClipId.present) {
        action.payload.expected.parentClipId.value =
            mappings.clipIds.get(action.payload.expected.parentClipId.value) ??
            action.payload.expected.parentClipId.value;
    }
    if (action.payload.replacement.parentClipId.present) {
        action.payload.replacement.parentClipId.value =
            mappings.clipIds.get(action.payload.replacement.parentClipId.value) ??
            action.payload.replacement.parentClipId.value;
    }
}

function remapCrossfadeClips(
    action: ActionOf<'crossfadeClips' | 'restoreCrossfadeClips'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.clipAId = mappings.clipIds.get(action.payload.clipAId) ?? action.payload.clipAId;
    action.payload.clipBId = mappings.clipIds.get(action.payload.clipBId) ?? action.payload.clipBId;
}

function remapCopyMidiArticulations(
    action: ActionOf<'copyMidiArticulations'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.sourceClipId = mappings.clipIds.get(action.payload.sourceClipId) ?? action.payload.sourceClipId;
    action.payload.targetClipId = mappings.clipIds.get(action.payload.targetClipId) ?? action.payload.targetClipId;
}

function remapGrooveAssignment(action: ActionOf<'assignGrooveTemplate'>, mappings: MacroReplayIdMappings): void {
    if (action.payload.consumerType === 'clip') {
        action.payload.consumerId = mappings.clipIds.get(action.payload.consumerId) ?? action.payload.consumerId;
    }
}

function remapRestoreGrooveAssignment(
    action: ActionOf<'restoreGrooveAssignment'>,
    mappings: MacroReplayIdMappings
): void {
    if (action.payload.consumerType === 'clip') {
        action.payload.consumerId = mappings.clipIds.get(action.payload.consumerId) ?? action.payload.consumerId;
    }
    if (action.payload.assignment?.consumerType === 'clip') {
        action.payload.assignment.consumerId =
            mappings.clipIds.get(action.payload.assignment.consumerId) ?? action.payload.assignment.consumerId;
    }
    if (action.payload.expectedAssignment?.consumerType === 'clip') {
        action.payload.expectedAssignment.consumerId =
            mappings.clipIds.get(action.payload.expectedAssignment.consumerId) ??
            action.payload.expectedAssignment.consumerId;
    }
}

function remapRelinkClipAudioSources(
    action: ActionOf<'relinkClipAudioSources'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.targets = action.payload.targets.map((target) => ({
        ...target,
        clipId: mappings.clipIds.get(target.clipId) ?? target.clipId,
    }));
}

function remapClipSplitRestore(
    action: ActionOf<'restoreClipSplitState'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.clipId = mappings.clipIds.get(action.payload.clipId) ?? action.payload.clipId;
    action.payload.rightClipId = mappings.clipIds.get(action.payload.rightClipId) ?? action.payload.rightClipId;
}

function remapAutomationPointPresence(
    action: ActionOf<'restoreAutomationPointPresence'>,
    mappings: MacroReplayIdMappings
): void {
    action.payload.laneId = mappings.automationLaneIds.get(action.payload.laneId) ?? action.payload.laneId;
    if (action.payload.owner.clipId) {
        action.payload.owner.clipId =
            mappings.clipIds.get(action.payload.owner.clipId) ?? action.payload.owner.clipId;
    }
}

/** Points a replayed action's recorded ids at the ids the replay minted for the creates it re-ran. */
export const macroReplayRemapByActionType: {
    readonly [Type in AppActionType]: (action: ActionOf<Type>, mappings: MacroReplayIdMappings) => void;
} = {
    importStemSet: leaveReferencesUnmapped,
    discardImportedStemSet: leaveReferencesUnmapped,
    addTrack: leaveReferencesUnmapped,
    removeTrack: leaveReferencesUnmapped,
    discardCreatedTrack: leaveReferencesUnmapped,
    restoreTrack: leaveReferencesUnmapped,
    restoreClip: leaveReferencesUnmapped,
    discardDuplicatedClip: remapClip,
    removeAllTracks: leaveReferencesUnmapped,
    renameTrack: leaveReferencesUnmapped,
    createTrackAlternative: leaveReferencesUnmapped,
    switchTrackAlternative: remapTrackAlternative,
    renameTrackAlternative: remapTrackAlternative,
    deleteTrackAlternative: remapDeletedTrackAlternative,
    selectTrack: leaveReferencesUnmapped,
    muteTrack: leaveReferencesUnmapped,
    soloTrack: leaveReferencesUnmapped,
    selectTake: leaveReferencesUnmapped,
    replaceOriginalMidiTakeRow: leaveReferencesUnmapped,
    replaceOriginalMidiBaseRow: leaveReferencesUnmapped,
    toggleSoloSafe: leaveReferencesUnmapped,
    setSoloSafe: leaveReferencesUnmapped,
    restoreSoloSafe: leaveReferencesUnmapped,
    armTrack: leaveReferencesUnmapped,
    freezeTrack: leaveReferencesUnmapped,
    unfreezeTrack: leaveReferencesUnmapped,
    restoreFreezeState: leaveReferencesUnmapped,
    flattenTrack: leaveReferencesUnmapped,
    bounceInPlace: leaveReferencesUnmapped,
    reorderTrack: leaveReferencesUnmapped,
    setTempo: leaveReferencesUnmapped,
    restoreTempoEdit: leaveReferencesUnmapped,
    editTempoMap: leaveReferencesUnmapped,
    restoreTempoMapEdit: leaveReferencesUnmapped,
    setTimeSignature: leaveReferencesUnmapped,
    setPlayback: leaveReferencesUnmapped,
    togglePlayback: leaveReferencesUnmapped,
    stopPlayback: leaveReferencesUnmapped,
    toggleRecording: leaveReferencesUnmapped,
    setMasterGain: leaveReferencesUnmapped,
    restoreMasterGain: leaveReferencesUnmapped,
    toggleLoop: leaveReferencesUnmapped,
    toggleMetronome: leaveReferencesUnmapped,
    setMetronomeVolume: leaveReferencesUnmapped,
    setLoopRegion: leaveReferencesUnmapped,
    setLoopEnabled: leaveReferencesUnmapped,
    setMetronomeEnabled: leaveReferencesUnmapped,
    restoreLoopRegion: leaveReferencesUnmapped,
    restoreTimeSignatureChanges: leaveReferencesUnmapped,
    addClip: leaveReferencesUnmapped,
    moveClip: remapClip,
    restoreClipPlacement: remapClip,
    duplicateClip: leaveReferencesUnmapped,
    duplicateClipToNextBar: leaveReferencesUnmapped,
    duplicateTrack: leaveReferencesUnmapped,
    removeClip: remapClip,
    renameClip: remapClip,
    splitClip: leaveReferencesUnmapped,
    restoreClipSplitState: remapClipSplitRestore,
    trimClipStart: remapClip,
    trimClipEnd: remapClip,
    restoreAudioClipStartTrim: remapClip,
    restoreAudioClipSlip: remapClip,
    slipClipContent: remapClip,
    drawClip: leaveReferencesUnmapped,
    discardDrawnClip: remapClip,
    restoreDrawnClip: remapClip,
    duplicateClipAt: leaveReferencesUnmapped,
    moveClips: remapMoveClips,
    restoreClipMoves: remapRestoreClipMoves,
    addDevice: leaveReferencesUnmapped,
    bypassDevice: leaveReferencesUnmapped,
    removeDevice: leaveReferencesUnmapped,
    restoreDevice: leaveReferencesUnmapped,
    reorderDevices: leaveReferencesUnmapped,
    setDeviceParameter: leaveReferencesUnmapped,
    setExternalPluginState: leaveReferencesUnmapped,
    setDeviceState: leaveReferencesUnmapped,
    setFermenterPatch: leaveReferencesUnmapped,
    setLevainIdentity: leaveReferencesUnmapped,
    setGrandBouleDeviceState: leaveReferencesUnmapped,
    setToasterFactoryKit: leaveReferencesUnmapped,
    setToasterMasterGain: leaveReferencesUnmapped,
    setBacteriaFactoryPatch: leaveReferencesUnmapped,
    setCrustFactoryPreset: leaveReferencesUnmapped,
    setGlutenFactoryPreset: leaveReferencesUnmapped,
    setGrinderFactoryPreset: leaveReferencesUnmapped,
    setProofPatchSelection: leaveReferencesUnmapped,
    createBus: leaveReferencesUnmapped,
    createFolder: leaveReferencesUnmapped,
    setSend: leaveReferencesUnmapped,
    setWorkspaceMode: leaveReferencesUnmapped,
    openPreferencesDialog: leaveReferencesUnmapped,
    openMixer: leaveReferencesUnmapped,
    closeMixer: leaveReferencesUnmapped,
    toggleSidebar: leaveReferencesUnmapped,
    toggleInspector: leaveReferencesUnmapped,
    toggleChatPanel: leaveReferencesUnmapped,
    setTrackInput: leaveReferencesUnmapped,
    restoreTrackInput: leaveReferencesUnmapped,
    setEditingTool: leaveReferencesUnmapped,
    setMarqueeSelection: leaveReferencesUnmapped,
    addMarker: leaveReferencesUnmapped,
    removeMarker: remapMarker,
    setMarkerColor: remapMarker,
    addSection: leaveReferencesUnmapped,
    removeSection: remapSection,
    renameSection: remapSection,
    renameMarker: leaveReferencesUnmapped,
    moveMarker: leaveReferencesUnmapped,
    moveSection: leaveReferencesUnmapped,
    resizeSection: leaveReferencesUnmapped,
    setSectionColor: leaveReferencesUnmapped,
    reorderSection: leaveReferencesUnmapped,
    navigateSection: leaveReferencesUnmapped,
    rehearseSection: leaveReferencesUnmapped,
    restoreSectionBeats: leaveReferencesUnmapped,
    setClipGainEnvelope: remapClip,
    toggleClipGainEnvelope: remapClip,
    addGainEnvelopePoint: remapClip,
    removeGainEnvelopePoint: remapClip,
    resetClipGainEnvelope: remapClip,
    addModulator: leaveReferencesUnmapped,
    removeModulator: leaveReferencesUnmapped,
    updateModulator: leaveReferencesUnmapped,
    addMapping: leaveReferencesUnmapped,
    removeMapping: leaveReferencesUnmapped,
    addAutomationLane: leaveReferencesUnmapped,
    automateSendRange: leaveReferencesUnmapped,
    automateSendRanges: leaveReferencesUnmapped,
    removeSendAutomationRanges: leaveReferencesUnmapped,
    renderProjectSections: leaveReferencesUnmapped,
    removeRenderedProjectSections: leaveReferencesUnmapped,
    automateTrackGainRange: leaveReferencesUnmapped,
    automateParameterRange: leaveReferencesUnmapped,
    removeTrackGainAutomationRange: leaveReferencesUnmapped,
    removeSendAutomationRange: leaveReferencesUnmapped,
    removeAutomationLane: remapAutomationLane,
    setAutomationLaneEnabled: remapAutomationLane,
    addAutomationPoint: remapAutomationLane,
    insertAutomationLanePoints: leaveReferencesUnmapped,
    quantizeNotes: remapClip,
    editMidiNotes: leaveReferencesUnmapped,
    removeShortMidiOverlaps: remapClip,
    createDrumPreviewBranches: leaveReferencesUnmapped,
    deleteDrumPreviewBranches: leaveReferencesUnmapped,
    copyMidiArticulations: remapCopyMidiArticulations,
    restoreMidiClipNotes: remapRestoreMidiClipNotes,
    quantizeNoteLengths: remapClip,
    transposeNotes: remapClip,
    humanizeNotes: remapClip,
    invertNotes: remapClip,
    retrogradeNotes: remapClip,
    scaleVelocities: remapClip,
    scaleAllVelocities: remapClip,
    setAllVelocities: remapClip,
    setTrackGain: leaveReferencesUnmapped,
    setTrackPan: leaveReferencesUnmapped,
    setTrackColor: leaveReferencesUnmapped,
    copyClip: leaveReferencesUnmapped,
    cutClip: leaveReferencesUnmapped,
    pasteClip: leaveReferencesUnmapped,
    setClipFade: remapClip,
    importMidiFile: leaveReferencesUnmapped,
    normalizeClip: remapClip,
    relinkClipAudioSources: remapRelinkClipAudioSources,
    reverseClip: remapClip,
    restoreReversedClip: remapClip,
    glueClips: leaveReferencesUnmapped,
    restoreClipGlueState: leaveReferencesUnmapped,
    setCompRegion: leaveReferencesUnmapped,
    removeCompRegion: leaveReferencesUnmapped,
    restoreCompRegionInterval: leaveReferencesUnmapped,
    nudgeClip: remapClip,
    crossfadeClips: remapCrossfadeClips,
    restoreCrossfadeClips: remapCrossfadeClips,
    setClipGain: remapClip,
    setClipColor: remapClip,
    lockClip: remapClip,
    consolidateSelection: leaveReferencesUnmapped,
    bounceSelection: leaveReferencesUnmapped,
    seekPlayhead: leaveReferencesUnmapped,
    setPunchIn: leaveReferencesUnmapped,
    setPunchOut: leaveReferencesUnmapped,
    setPunchEnabled: leaveReferencesUnmapped,
    restorePunchRegion: leaveReferencesUnmapped,
    togglePunch: leaveReferencesUnmapped,
    toggleCountIn: leaveReferencesUnmapped,
    setCountInBars: leaveReferencesUnmapped,
    togglePreRoll: leaveReferencesUnmapped,
    setPreRollBars: leaveReferencesUnmapped,
    zoomTracksVertical: leaveReferencesUnmapped,
    addTimeSignatureChange: leaveReferencesUnmapped,
    removeTimeSignatureChange: leaveReferencesUnmapped,
    setTrackOutput: leaveReferencesUnmapped,
    addSend: leaveReferencesUnmapped,
    removeSend: leaveReferencesUnmapped,
    removeAutomationPoint: remapAutomationPoint,
    setAutomationMode: leaveReferencesUnmapped,
    hideTrack: leaveReferencesUnmapped,
    disableTrack: leaveReferencesUnmapped,
    restoreTrackDisabled: leaveReferencesUnmapped,
    setTrackHeight: leaveReferencesUnmapped,
    setSnapValue: leaveReferencesUnmapped,
    zoomToFit: leaveReferencesUnmapped,
    zoomToSelection: leaveReferencesUnmapped,
    exportProject: leaveReferencesUnmapped,
    saveProject: leaveReferencesUnmapped,
    newProject: leaveReferencesUnmapped,
    importAudioFile: leaveReferencesUnmapped,
    exportMidi: remapClip,
    foldTrack: leaveReferencesUnmapped,
    groupTracks: leaveReferencesUnmapped,
    ungroupTracks: leaveReferencesUnmapped,
    scaleAutomation: remapAutomationLane,
    stretchAutomation: remapAutomationLane,
    invertAutomation: remapAutomationLane,
    reverseAutomation: remapAutomationLane,
    thinAutomation: remapAutomationLane,
    quantizeAutomation: remapAutomationLane,
    restoreAutomationLanePoints: remapAutomationLanePoints,
    restoreAutomationPointPresence: remapAutomationPointPresence,
    loadPreset: leaveReferencesUnmapped,
    restorePresetDeviceChain: leaveReferencesUnmapped,
    savePreset: leaveReferencesUnmapped,
    generateDrumPattern: leaveReferencesUnmapped,
    generateMelody: leaveReferencesUnmapped,
    generateChordProgression: leaveReferencesUnmapped,
    setClipLoop: remapClip,
    restoreClipLoop: remapClip,
    setClipLoopLength: remapClip,
    restoreClipLoopLength: remapClip,
    createGrooveTemplate: leaveReferencesUnmapped,
    renameGrooveTemplate: leaveReferencesUnmapped,
    restoreGrooveTemplateName: leaveReferencesUnmapped,
    deleteGrooveTemplate: leaveReferencesUnmapped,
    restoreDeletedGrooveTemplate: leaveReferencesUnmapped,
    assignGrooveTemplate: remapGrooveAssignment,
    restoreGrooveAssignment: remapRestoreGrooveAssignment,
    extractGroove: remapClip,
    applyGroove: remapClip,
    setClipStretchMode: remapClip,
    setClipStretchRatio: remapClip,
    restoreClipStretchState: remapClip,
    fitClipToBeats: remapClip,
    analyzeMix: leaveReferencesUnmapped,
    autoFixMix: leaveReferencesUnmapped,
    enableMpe: leaveReferencesUnmapped,
    disableMpe: leaveReferencesUnmapped,
    getLatencyReport: leaveReferencesUnmapped,
    createCollabSession: leaveReferencesUnmapped,
    joinCollabSession: leaveReferencesUnmapped,
    leaveCollabSession: leaveReferencesUnmapped,
    scanPlugins: leaveReferencesUnmapped,
    loadExternalPlugin: leaveReferencesUnmapped,
    audioToMidi: remapClip,
    commitPitchEdit: remapClip,
    restoreClipFileId: remapClip,
    muteClip: remapClip,
    clearSolos: leaveReferencesUnmapped,
    restoreTrackSoloStates: leaveReferencesUnmapped,
    setTrackNotes: leaveReferencesUnmapped,
    deleteTime: leaveReferencesUnmapped,
    insertTime: leaveReferencesUnmapped,
    duplicateTimeRange: leaveReferencesUnmapped,
    restoreTimeOperationState: leaveReferencesUnmapped,
    restoreTrackHeights: leaveReferencesUnmapped,
    restoreTrackGroupMemberships: leaveReferencesUnmapped,
    restoreTracks: leaveReferencesUnmapped,
    restoreTrackClipStates: leaveReferencesUnmapped,
    discardCreatedTracks: leaveReferencesUnmapped,
    discardCreatedCompGroup: leaveReferencesUnmapped,
    restoreTrackAlternativeState: leaveReferencesUnmapped,
    restoreScratchPadState: leaveReferencesUnmapped,
    stripSilence: remapClip,
    restoreStripSilenceState: leaveReferencesUnmapped,
    detectTempo: remapClip,
    detectKey: remapClip,
    consolidateAllTracks: leaveReferencesUnmapped,
    arpeggiate: remapClip,
    addSidechainRoute: leaveReferencesUnmapped,
    removeSidechainRoute: remapSidechainRoute,
    bounceToNewTrack: leaveReferencesUnmapped,
    saveTrackTemplate: leaveReferencesUnmapped,
    loadTrackTemplate: leaveReferencesUnmapped,
    deleteTrackTemplate: leaveReferencesUnmapped,
    createProjectFromTemplate: leaveReferencesUnmapped,
    setProductionBrief: leaveReferencesUnmapped,
    repairProjectData: leaveReferencesUnmapped,
    createVcaGroup: leaveReferencesUnmapped,
    assignToVca: remapVca,
    removeFromVca: leaveReferencesUnmapped,
    setVcaGain: remapVca,
    restoreLegacyVcaState: leaveReferencesUnmapped,
    setMidiOutput: leaveReferencesUnmapped,
    clearMidiOutput: leaveReferencesUnmapped,
    restoreMidiOutput: leaveReferencesUnmapped,
    addNotes: remapClip,
    completeMidi: remapClip,
    variationMidi: remapClip,
    generateBassline: remapClip,
    replayGeneratedMidi: leaveReferencesUnmapped,
    autoOrganizeProject: leaveReferencesUnmapped,
    addChordEvent: leaveReferencesUnmapped,
    moveChordEvent: remapChordEvent,
    updateChordEvent: remapChordEvent,
    removeChordEvent: remapChordEvent,
    toggleChordTrack: leaveReferencesUnmapped,
    clearChordTrack: leaveReferencesUnmapped,
    restoreChordTrackState: leaveReferencesUnmapped,
    clearAllMidiMappings: leaveReferencesUnmapped,
    completeMidiLearn: leaveReferencesUnmapped,
    removeMidiMapping: leaveReferencesUnmapped,
    restoreMidiLearnMappings: leaveReferencesUnmapped,
    toggleScratchPad: leaveReferencesUnmapped,
    captureScratchPad: leaveReferencesUnmapped,
    commitScratchPad: leaveReferencesUnmapped,
    clearScratchPad: leaveReferencesUnmapped,
    removeScratchPadSection: remapScratchPadSection,
    renameScratchPadSection: remapScratchPadSection,
    reorderScratchPadSection: remapScratchPadSection,
    setScratchPadSectionColor: remapScratchPadSection,
    createPatternInstance: leaveReferencesUnmapped,
    detachPatternInstance: remapClip,
    restorePatternInstanceLink: remapRestorePatternInstanceLink,
    startMacroRecording: leaveReferencesUnmapped,
    stopMacroRecording: leaveReferencesUnmapped,
    playMacro: leaveReferencesUnmapped,
    deleteMacro: leaveReferencesUnmapped,
    renameMacro: leaveReferencesUnmapped,
    undo: leaveReferencesUnmapped,
    redo: leaveReferencesUnmapped,
    toggleUndoTree: leaveReferencesUnmapped,
    labelUndoBranch: leaveReferencesUnmapped,
    detectSongStructure: leaveReferencesUnmapped,
    createProjectVersion: leaveReferencesUnmapped,
    restoreProjectVersion: leaveReferencesUnmapped,
    createVersionBranch: leaveReferencesUnmapped,
    generateFill: leaveReferencesUnmapped,
    generateAllTransitions: leaveReferencesUnmapped,
    compareToReference: leaveReferencesUnmapped,
    toggleControlRoomMono: leaveReferencesUnmapped,
    toggleControlRoomDim: leaveReferencesUnmapped,
    setAuditionOutput: leaveReferencesUnmapped,
    switchMonitor: leaveReferencesUnmapped,
    getMentorTips: leaveReferencesUnmapped,
    searchSamples: leaveReferencesUnmapped,
    createCompGroup: leaveReferencesUnmapped,
    togglePunchRecording: leaveReferencesUnmapped,
    toggleLoopRecord: leaveReferencesUnmapped,
    triggerScene: leaveReferencesUnmapped,
    nextSetlistItem: leaveReferencesUnmapped,
    previousSetlistItem: leaveReferencesUnmapped,
    createAdjustmentLayer: leaveReferencesUnmapped,
    removeAdjustmentLayer: remapAdjustmentLayer,
    toggleAdjustmentLayer: remapAdjustmentLayer,
    setLayerParameter: remapAdjustmentLayer,
    setLayerMix: remapAdjustmentLayer,
    addAdjustmentRegion: leaveReferencesUnmapped,
    removeAdjustmentRegion: remapAdjustmentLayerRegion,
    moveAdjustmentRegion: remapAdjustmentRegion,
    setLayerFades: remapAdjustmentRegion,
    setLayerAffectedTracks: remapAdjustmentLayer,
    setLayerInsertionIndex: remapAdjustmentLayer,
    restoreAdjustmentLayerMutation: leaveReferencesUnmapped,
    detectTransients: remapClip,
    quantizeTransients: remapClip,
    openElasticEditor: remapClip,
    closeElasticEditor: leaveReferencesUnmapped,
    elasticSetSensitivity: leaveReferencesUnmapped,
    elasticAddMarker: remapClip,
    elasticRemoveMarker: leaveReferencesUnmapped,
    elasticToggleMarkerLock: leaveReferencesUnmapped,
    elasticSetTool: leaveReferencesUnmapped,
    toggleNodeView: leaveReferencesUnmapped,
    setClapAuxReturn: leaveReferencesUnmapped,
    setControlSurface: leaveReferencesUnmapped,
    addCvOutput: leaveReferencesUnmapped,
    removeCvOutput: leaveReferencesUnmapped,
    connectPush: leaveReferencesUnmapped,
    disconnectPush: leaveReferencesUnmapped,
    exportDawProject: leaveReferencesUnmapped,
    importDawProject: leaveReferencesUnmapped,
    loadRaveModel: leaveReferencesUnmapped,
    setRaveBlend: leaveReferencesUnmapped,
    enableWarping: remapClip,
    setClipWarpState: remapClip,
    setWarpAlgorithm: remapClip,
    setWarpPitchShift: remapClip,
    setYeastProcessorParam: leaveReferencesUnmapped,
    setYeastArpPattern: leaveReferencesUnmapped,
    setYeastProcessorBypass: leaveReferencesUnmapped,
    addYeastProcessor: leaveReferencesUnmapped,
    removeYeastProcessor: leaveReferencesUnmapped,
    reorderYeastProcessor: leaveReferencesUnmapped,
    commitRecording: leaveReferencesUnmapped,
    discardRecording: remapClip,
    restoreRecording: leaveReferencesUnmapped,
    appendOverdubControllers: leaveReferencesUnmapped,
    removeOverdubControllers: leaveReferencesUnmapped,
};
