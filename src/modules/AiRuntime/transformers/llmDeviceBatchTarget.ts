import { type ProjectContext } from '../models/ProjectContext';
import { type RuntimeAction, type RuntimeActionType } from '../models/RuntimeAction';

import { findDeviceTarget } from './llmActionStrategies/bridgeArgumentGuards';

export type DeviceBatchTarget = {
    deviceId: string | null;
    trackId: string;
    kind: 'add' | 'remove' | 'update';
};

type ActionOf<Type extends RuntimeActionType> = Extract<RuntimeAction, { type: Type }>;
type DeviceBatchTargetLookup = {
    readonly [Type in RuntimeActionType]: (action: ActionOf<Type>, context: ProjectContext) => DeviceBatchTarget | null;
};

function noDeviceBatchTarget(): DeviceBatchTarget | null {
    return null;
}

function existingDeviceTarget(kind: DeviceBatchTarget['kind']) {
    return (
        action: ActionOf<'removeDevice' | 'setDeviceParameter' | 'bypassDevice'>,
        context: ProjectContext
    ): DeviceBatchTarget | null => {
        const target = findDeviceTarget(context, action.payload.deviceId);
        if (!target) {
            return null;
        }
        return { deviceId: target.device.id, trackId: target.track.id, kind };
    };
}

const deviceBatchTargetByActionType: DeviceBatchTargetLookup = {
    importStemSet: noDeviceBatchTarget,
    addTrack: noDeviceBatchTarget,
    removeTrack: noDeviceBatchTarget,
    renameTrack: noDeviceBatchTarget,
    selectTrack: noDeviceBatchTarget,
    muteTrack: noDeviceBatchTarget,
    soloTrack: noDeviceBatchTarget,
    selectTake: noDeviceBatchTarget,
    setSoloSafe: noDeviceBatchTarget,
    armTrack: noDeviceBatchTarget,
    unfreezeTrack: noDeviceBatchTarget,
    duplicateTrack: noDeviceBatchTarget,
    reorderTrack: noDeviceBatchTarget,
    setTrackGain: noDeviceBatchTarget,
    setTrackPan: noDeviceBatchTarget,
    setTrackColor: noDeviceBatchTarget,
    setTempo: noDeviceBatchTarget,
    setTimeSignature: noDeviceBatchTarget,
    setProductionBrief: noDeviceBatchTarget,
    setPlayback: noDeviceBatchTarget,
    togglePlayback: noDeviceBatchTarget,
    stopPlayback: noDeviceBatchTarget,
    toggleRecording: noDeviceBatchTarget,
    setMasterGain: noDeviceBatchTarget,
    setMetronomeVolume: noDeviceBatchTarget,
    setLoopRegion: noDeviceBatchTarget,
    setLoopEnabled: noDeviceBatchTarget,
    setMetronomeEnabled: noDeviceBatchTarget,
    addClip: noDeviceBatchTarget,
    drawClip: noDeviceBatchTarget,
    duplicateClipAt: noDeviceBatchTarget,
    moveClips: noDeviceBatchTarget,
    moveClip: noDeviceBatchTarget,
    duplicateClip: noDeviceBatchTarget,
    duplicateClipToNextBar: noDeviceBatchTarget,
    removeClip: noDeviceBatchTarget,
    splitClip: noDeviceBatchTarget,
    trimClipStart: noDeviceBatchTarget,
    trimClipEnd: noDeviceBatchTarget,
    setClipFade: noDeviceBatchTarget,
    addDevice: (action) => ({ deviceId: null, trackId: action.payload.trackId, kind: 'add' }),
    bypassDevice: existingDeviceTarget('update'),
    removeDevice: existingDeviceTarget('remove'),
    setDeviceParameter: existingDeviceTarget('update'),
    createBus: noDeviceBatchTarget,
    setSend: noDeviceBatchTarget,
    setWorkspaceMode: noDeviceBatchTarget,
    openPreferencesDialog: noDeviceBatchTarget,
    openMixer: noDeviceBatchTarget,
    closeMixer: noDeviceBatchTarget,
    toggleSidebar: noDeviceBatchTarget,
    toggleInspector: noDeviceBatchTarget,
    toggleChatPanel: noDeviceBatchTarget,
    setEditingTool: noDeviceBatchTarget,
    setMarqueeSelection: noDeviceBatchTarget,
    addMarker: noDeviceBatchTarget,
    removeMarker: noDeviceBatchTarget,
    setMarkerColor: noDeviceBatchTarget,
    addSection: noDeviceBatchTarget,
    removeSection: noDeviceBatchTarget,
    renameSection: noDeviceBatchTarget,
    addAutomationLane: noDeviceBatchTarget,
    automateSendRange: noDeviceBatchTarget,
    automateSendRanges: noDeviceBatchTarget,
    automateTrackGainRange: noDeviceBatchTarget,
    automateParameterRange: noDeviceBatchTarget,
    renderProjectSections: noDeviceBatchTarget,
    addAutomationPoint: noDeviceBatchTarget,
    setAutomationLaneEnabled: noDeviceBatchTarget,
    quantizeNotes: noDeviceBatchTarget,
    editMidiNotes: noDeviceBatchTarget,
    removeShortMidiOverlaps: noDeviceBatchTarget,
    createDrumPreviewBranches: noDeviceBatchTarget,
    copyMidiArticulations: noDeviceBatchTarget,
    quantizeNoteLengths: noDeviceBatchTarget,
    transposeNotes: noDeviceBatchTarget,
    humanizeNotes: noDeviceBatchTarget,
    invertNotes: noDeviceBatchTarget,
    retrogradeNotes: noDeviceBatchTarget,
    scaleVelocities: noDeviceBatchTarget,
    scaleAllVelocities: noDeviceBatchTarget,
    setAllVelocities: noDeviceBatchTarget,
    normalizeClip: noDeviceBatchTarget,
    reverseClip: noDeviceBatchTarget,
    glueClips: noDeviceBatchTarget,
    nudgeClip: noDeviceBatchTarget,
    slipClipContent: noDeviceBatchTarget,
    crossfadeClips: noDeviceBatchTarget,
    setClipGain: noDeviceBatchTarget,
    setClipColor: noDeviceBatchTarget,
    lockClip: noDeviceBatchTarget,
    renameClip: noDeviceBatchTarget,
    seekPlayhead: noDeviceBatchTarget,
    setPunchIn: noDeviceBatchTarget,
    setPunchOut: noDeviceBatchTarget,
    setPunchEnabled: noDeviceBatchTarget,
    toggleCountIn: noDeviceBatchTarget,
    setCountInBars: noDeviceBatchTarget,
    togglePreRoll: noDeviceBatchTarget,
    setPreRollBars: noDeviceBatchTarget,
    addTimeSignatureChange: noDeviceBatchTarget,
    removeTimeSignatureChange: noDeviceBatchTarget,
    setTrackOutput: noDeviceBatchTarget,
    addSend: noDeviceBatchTarget,
    removeSend: noDeviceBatchTarget,
    setAutomationMode: noDeviceBatchTarget,
    hideTrack: noDeviceBatchTarget,
    disableTrack: noDeviceBatchTarget,
    setTrackHeight: noDeviceBatchTarget,
    setSnapValue: noDeviceBatchTarget,
    zoomToFit: noDeviceBatchTarget,
    zoomToSelection: noDeviceBatchTarget,
    exportProject: noDeviceBatchTarget,
    saveProject: noDeviceBatchTarget,
    newProject: noDeviceBatchTarget,
    exportMidi: noDeviceBatchTarget,
    foldTrack: noDeviceBatchTarget,
    scaleAutomation: noDeviceBatchTarget,
    stretchAutomation: noDeviceBatchTarget,
    invertAutomation: noDeviceBatchTarget,
    reverseAutomation: noDeviceBatchTarget,
    thinAutomation: noDeviceBatchTarget,
    quantizeAutomation: noDeviceBatchTarget,
    savePreset: noDeviceBatchTarget,
    setClipLoop: noDeviceBatchTarget,
    setClipLoopLength: noDeviceBatchTarget,
    extractGroove: noDeviceBatchTarget,
    applyGroove: noDeviceBatchTarget,
    setClipStretchMode: noDeviceBatchTarget,
    setClipStretchRatio: noDeviceBatchTarget,
    fitClipToBeats: noDeviceBatchTarget,
    analyzeMix: noDeviceBatchTarget,
    enableMpe: noDeviceBatchTarget,
    disableMpe: noDeviceBatchTarget,
    getLatencyReport: noDeviceBatchTarget,
    createCollabSession: noDeviceBatchTarget,
    joinCollabSession: noDeviceBatchTarget,
    leaveCollabSession: noDeviceBatchTarget,
    scanPlugins: noDeviceBatchTarget,
    muteClip: noDeviceBatchTarget,
    clearSolos: noDeviceBatchTarget,
    setTrackNotes: noDeviceBatchTarget,
    deleteTime: noDeviceBatchTarget,
    insertTime: noDeviceBatchTarget,
    duplicateTimeRange: noDeviceBatchTarget,
    stripSilence: noDeviceBatchTarget,
    detectTempo: noDeviceBatchTarget,
    detectKey: noDeviceBatchTarget,
    arpeggiate: noDeviceBatchTarget,
    addSidechainRoute: noDeviceBatchTarget,
    removeSidechainRoute: noDeviceBatchTarget,
    addChordEvent: noDeviceBatchTarget,
    addNotes: noDeviceBatchTarget,
    addYeastProcessor: noDeviceBatchTarget,
    setTrackVca: noDeviceBatchTarget,
    clearChordTrack: noDeviceBatchTarget,
    connectPush: noDeviceBatchTarget,
    addAdjustmentRegion: noDeviceBatchTarget,
    createPatternInstance: noDeviceBatchTarget,
    deleteMacro: noDeviceBatchTarget,
    deleteTrackTemplate: noDeviceBatchTarget,
    detachPatternInstance: noDeviceBatchTarget,
    disconnectPush: noDeviceBatchTarget,
    exportDawProject: noDeviceBatchTarget,
    labelUndoBranch: noDeviceBatchTarget,
    nextSetlistItem: noDeviceBatchTarget,
    playMacro: noDeviceBatchTarget,
    previousSetlistItem: noDeviceBatchTarget,
    quantizeTransients: noDeviceBatchTarget,
    redo: noDeviceBatchTarget,
    removeYeastProcessor: noDeviceBatchTarget,
    reorderYeastProcessor: noDeviceBatchTarget,
    saveTrackTemplate: noDeviceBatchTarget,
    setControlSurface: noDeviceBatchTarget,
    setYeastArpPattern: noDeviceBatchTarget,
    setYeastProcessorBypass: noDeviceBatchTarget,
    setYeastProcessorParam: noDeviceBatchTarget,
    startMacroRecording: noDeviceBatchTarget,
    stopMacroRecording: noDeviceBatchTarget,
    switchMonitor: noDeviceBatchTarget,
    toggleChordTrack: noDeviceBatchTarget,
    toggleControlRoomDim: noDeviceBatchTarget,
    toggleControlRoomMono: noDeviceBatchTarget,
    toggleLoopRecord: noDeviceBatchTarget,
    toggleNodeView: noDeviceBatchTarget,
    togglePunchRecording: noDeviceBatchTarget,
    toggleScratchPad: noDeviceBatchTarget,
    toggleUndoTree: noDeviceBatchTarget,
    triggerScene: noDeviceBatchTarget,
    undo: noDeviceBatchTarget,
};

function lookupDeviceBatchTarget<Type extends RuntimeActionType>(
    action: ActionOf<Type>,
    context: ProjectContext
): DeviceBatchTarget | null {
    if (!Object.hasOwn(deviceBatchTargetByActionType, action.type)) {
        return noDeviceBatchTarget();
    }
    return deviceBatchTargetByActionType[action.type](action, context);
}

export function getDeviceBatchTarget(action: RuntimeAction, context: ProjectContext): DeviceBatchTarget | null {
    return lookupDeviceBatchTarget(action, context);
}
