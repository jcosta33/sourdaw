import { type ExecutableAppActionEffect } from '../models/ExecutableAppActionEffect';

import { type ExecutableAppActionType, isExecutableAppActionType } from './executableAppActionRegistry';

export const executableAppActionEffectsByType = {
    importStemSet: {
        dimensions: ['arrangement', 'clip-audio', 'processing', 'external'],
        scope: 'target',
        creates: ['track', 'clip'],
    },
    addTrack: {
        dimensions: ['arrangement'],
        conditional: [{ dimension: 'processing', when: 'midi-track-kind' }],
        scope: 'target',
        creates: ['track', 'device'],
    },
    createBus: {
        dimensions: ['arrangement', 'routing'],
        scope: 'target',
        creates: ['bus'],
    },
    removeTrack: {
        dimensions: ['arrangement', 'routing', 'processing', 'clip-audio', 'midi-content', 'automation'],
        scope: 'dependents',
        removes: ['track', 'clip', 'notes', 'device', 'send', 'automation-lane', 'sidechain-route'],
    },
    addClip: {
        dimensions: ['arrangement'],
        scope: 'target',
        creates: ['clip'],
    },
    duplicateClip: {
        dimensions: ['arrangement', 'clip-audio', 'automation'],
        conditional: [{ dimension: 'midi-content', when: 'midi-clip' }],
        scope: 'target',
        creates: ['clip', 'notes', 'automation-lane'],
    },
    duplicateClipToNextBar: {
        dimensions: ['arrangement', 'clip-audio', 'automation'],
        conditional: [{ dimension: 'midi-content', when: 'midi-clip' }],
        scope: 'target',
        creates: ['clip', 'notes', 'automation-lane'],
    },
    // Ripple delete shifts sibling clips on the same track to close the gap the removal leaves.
    removeClip: {
        dimensions: ['arrangement', 'clip-audio', 'automation'],
        conditional: [{ dimension: 'midi-content', when: 'midi-clip' }],
        scope: 'siblings',
        removes: ['clip', 'notes', 'automation-lane'],
    },
    moveClip: {
        dimensions: ['arrangement', 'automation'],
        scope: 'target',
    },
    splitClip: {
        dimensions: ['arrangement', 'clip-audio', 'automation'],
        conditional: [{ dimension: 'midi-content', when: 'midi-clip' }],
        scope: 'target',
        creates: ['clip', 'notes', 'automation-lane'],
    },
    renameClip: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    trimClipStart: {
        dimensions: ['arrangement', 'clip-audio'],
        scope: 'target',
    },
    trimClipEnd: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    nudgeClip: {
        dimensions: ['arrangement', 'automation'],
        scope: 'target',
    },
    slipClipContent: {
        dimensions: ['clip-audio'],
        conditional: [{ dimension: 'midi-content', when: 'midi-clip' }],
        scope: 'target',
    },
    drawClip: {
        dimensions: ['arrangement'],
        scope: 'siblings',
        creates: ['clip'],
    },
    duplicateClipAt: {
        dimensions: ['arrangement', 'clip-audio', 'automation'],
        conditional: [{ dimension: 'midi-content', when: 'midi-clip' }],
        scope: 'target',
        creates: ['clip', 'notes', 'automation-lane'],
    },
    createPatternInstance: {
        dimensions: ['arrangement', 'midi-content'],
        scope: 'target',
        creates: ['clip', 'notes'],
    },
    // Detaching drops the parent link and override flags; the clip's notes and placement are untouched.
    detachPatternInstance: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    // The mirrored audio replaces the clip's buffer, swaps its fades, remaps its offset and drops its pitch analysis.
    reverseClip: {
        dimensions: ['clip-audio'],
        scope: 'target',
    },
    moveClips: {
        dimensions: ['arrangement', 'automation'],
        scope: 'siblings',
    },
    setClipGain: {
        dimensions: ['clip-audio'],
        scope: 'target',
    },
    muteClip: {
        dimensions: ['monitoring'],
        scope: 'target',
    },
    setClipColor: {
        dimensions: ['cosmetic'],
        scope: 'target',
    },
    setClipFade: {
        dimensions: ['clip-audio'],
        scope: 'target',
    },
    glueClips: {
        dimensions: ['midi-content', 'arrangement', 'automation'],
        scope: 'target',
        creates: ['clip'],
        removes: ['clip'],
        noteFields: ['startBeat'],
    },
    quantizeTransients: {
        dimensions: ['clip-audio', 'arrangement', 'automation'],
        scope: 'target',
        creates: ['clip', 'automation-lane'],
    },
    stripSilence: {
        dimensions: ['clip-audio', 'arrangement', 'automation'],
        scope: 'target',
        creates: ['clip', 'automation-lane'],
        removes: ['clip', 'automation-lane'],
    },
    crossfadeClips: {
        dimensions: ['clip-audio', 'arrangement'],
        scope: 'target',
    },
    lockClip: {
        dimensions: ['protection'],
        scope: 'target',
    },
    setClipLoop: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    setClipLoopLength: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    normalizeClip: {
        dimensions: ['clip-audio'],
        scope: 'target',
    },
    setClipStretchMode: {
        dimensions: ['clip-audio'],
        scope: 'target',
    },
    setClipStretchRatio: {
        dimensions: ['clip-audio'],
        conditional: [{ dimension: 'arrangement', when: 'repitch-stretch-mode' }],
        scope: 'target',
    },
    fitClipToBeats: {
        dimensions: ['clip-audio', 'arrangement'],
        scope: 'target',
    },
    addNotes: {
        dimensions: ['midi-content'],
        scope: 'target',
        creates: ['notes'],
    },
    quantizeNotes: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['startBeat'],
    },
    removeShortMidiOverlaps: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['duration'],
    },
    arpeggiate: {
        dimensions: ['midi-content'],
        scope: 'target',
        creates: ['notes'],
        removes: ['notes'],
        noteFields: ['pitch', 'startBeat', 'duration', 'velocity'],
    },
    createDrumPreviewBranches: {
        dimensions: ['branching'],
        scope: 'target',
        creates: ['branch'],
    },
    copyMidiArticulations: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['articulation'],
    },
    // Writes only a new template into the groove pool: nothing plays differently until one is applied.
    extractGroove: {
        dimensions: ['cosmetic'],
        scope: 'target',
        creates: ['groove-template'],
    },
    // Stored notes stay as they are; the clip's assigned groove moves when they play and how hard.
    applyGroove: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['startBeat', 'velocity'],
    },
    transposeNotes: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['pitch'],
    },
    invertNotes: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['pitch'],
    },
    retrogradeNotes: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['startBeat'],
    },
    quantizeNoteLengths: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['duration'],
    },
    scaleAllVelocities: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['velocity'],
    },
    setAllVelocities: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['velocity'],
    },
    scaleVelocities: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['velocity'],
    },
    humanizeNotes: {
        dimensions: ['midi-content'],
        scope: 'target',
        noteFields: ['startBeat', 'velocity'],
    },
    // The chord track is one project-wide harmony lane; it sounds nothing itself but steers chord-follow tracks.
    addChordEvent: {
        dimensions: ['midi-content'],
        scope: 'project',
    },
    clearChordTrack: {
        dimensions: ['midi-content'],
        scope: 'project',
    },
    toggleChordTrack: {
        dimensions: ['midi-content'],
        scope: 'project',
    },
    renameTrack: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    muteTrack: {
        dimensions: ['monitoring'],
        scope: 'target',
    },
    soloTrack: {
        dimensions: ['monitoring'],
        scope: 'project',
    },
    selectTake: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    setCompRegion: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    removeCompRegion: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    setSoloSafe: {
        dimensions: ['monitoring'],
        scope: 'target',
    },
    clearSolos: {
        dimensions: ['monitoring'],
        scope: 'project',
    },
    armTrack: {
        dimensions: ['monitoring'],
        conditional: [{ dimension: 'routing', when: 'midi-track-kind' }],
        scope: 'project',
    },
    duplicateTrack: {
        dimensions: ['arrangement', 'routing', 'processing', 'clip-audio', 'midi-content', 'automation'],
        scope: 'target',
        creates: ['track', 'device', 'clip', 'notes', 'automation-lane', 'send'],
    },
    setTrackGain: {
        dimensions: ['processing'],
        conditional: [{ dimension: 'automation', when: 'transport-playing-in-recording-mode' }],
        scope: 'target',
    },
    setTrackPan: {
        dimensions: ['processing'],
        conditional: [{ dimension: 'automation', when: 'transport-playing-in-recording-mode' }],
        scope: 'target',
    },
    setTrackColor: {
        dimensions: ['cosmetic'],
        scope: 'target',
    },
    reorderTrack: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    // Display edits write one row's saved view state; the folder's children keep their own flags.
    hideTrack: {
        dimensions: ['cosmetic'],
        scope: 'target',
    },
    // Disabling silences the track as a mute does; notes are saved text no sound or view reads.
    disableTrack: {
        dimensions: ['monitoring'],
        scope: 'target',
    },
    setTrackNotes: {
        dimensions: ['cosmetic'],
        scope: 'target',
    },
    foldTrack: {
        dimensions: ['cosmetic'],
        scope: 'target',
    },
    setTrackHeight: {
        dimensions: ['cosmetic'],
        scope: 'target',
    },
    // Unfreezing returns the track from its rendered take to its live clips and devices.
    unfreezeTrack: {
        dimensions: ['processing', 'clip-audio'],
        scope: 'target',
    },
    setTempo: {
        dimensions: ['project-timing', 'arrangement', 'clip-audio'],
        scope: 'project',
    },
    // The brief is project intent: it changes no sound, timing or arrangement, and carries the locks.
    setProductionBrief: {
        dimensions: ['protection'],
        scope: 'project',
    },
    setTimeSignature: {
        dimensions: ['project-timing'],
        scope: 'project',
    },
    addTimeSignatureChange: {
        dimensions: ['project-timing'],
        scope: 'project',
    },
    removeTimeSignatureChange: {
        dimensions: ['project-timing'],
        scope: 'project',
    },
    // Global time edits shift or cut every track's clips, notes, automation and markers together.
    deleteTime: {
        dimensions: ['project-timing', 'arrangement', 'clip-audio', 'midi-content', 'automation'],
        scope: 'project',
        removes: ['clip', 'notes', 'marker', 'section'],
    },
    insertTime: {
        dimensions: ['project-timing', 'arrangement', 'clip-audio', 'midi-content', 'automation'],
        scope: 'project',
        creates: ['clip', 'notes'],
    },
    duplicateTimeRange: {
        dimensions: ['project-timing', 'arrangement', 'clip-audio', 'midi-content', 'automation'],
        scope: 'project',
        creates: ['clip', 'notes'],
    },
    setPlayback: {
        dimensions: ['transport'],
        conditional: [
            { dimension: 'clip-audio', when: 'recording-in-progress' },
            { dimension: 'midi-content', when: 'recording-in-progress' },
            { dimension: 'automation', when: 'transport-playing-in-recording-mode' },
        ],
        scope: 'project',
    },
    stopPlayback: {
        dimensions: ['transport'],
        conditional: [
            { dimension: 'clip-audio', when: 'recording-in-progress' },
            { dimension: 'midi-content', when: 'recording-in-progress' },
            { dimension: 'automation', when: 'transport-playing-in-recording-mode' },
        ],
        scope: 'project',
    },
    seekPlayhead: {
        dimensions: ['transport'],
        conditional: [
            { dimension: 'clip-audio', when: 'recording-in-progress' },
            { dimension: 'midi-content', when: 'recording-in-progress' },
            { dimension: 'automation', when: 'transport-playing-in-recording-mode' },
        ],
        scope: 'project',
    },
    addMarker: {
        dimensions: ['arrangement'],
        scope: 'target',
        creates: ['marker'],
    },
    removeMarker: {
        dimensions: ['arrangement'],
        scope: 'target',
        removes: ['marker'],
    },
    setMarkerColor: {
        dimensions: ['cosmetic'],
        scope: 'target',
    },
    addSection: {
        dimensions: ['arrangement'],
        scope: 'target',
        creates: ['section'],
    },
    removeSection: {
        dimensions: ['arrangement'],
        scope: 'target',
        removes: ['section'],
    },
    renameSection: {
        dimensions: ['arrangement'],
        scope: 'target',
    },
    setLoopEnabled: {
        dimensions: ['transport'],
        scope: 'project',
    },
    setLoopRegion: {
        dimensions: ['project-timing'],
        scope: 'project',
    },
    setPunchIn: {
        dimensions: ['project-timing'],
        scope: 'project',
    },
    setPunchOut: {
        dimensions: ['project-timing'],
        scope: 'project',
    },
    setPunchEnabled: {
        dimensions: ['transport'],
        scope: 'project',
    },
    setMetronomeEnabled: {
        dimensions: ['monitoring'],
        scope: 'project',
    },
    setMetronomeVolume: {
        dimensions: ['monitoring'],
        scope: 'project',
    },
    toggleCountIn: {
        dimensions: ['transport'],
        scope: 'project',
    },
    setCountInBars: {
        dimensions: ['transport'],
        scope: 'project',
    },
    togglePreRoll: {
        dimensions: ['transport'],
        scope: 'project',
    },
    setPreRollBars: {
        dimensions: ['transport'],
        scope: 'project',
    },
    setMasterGain: {
        dimensions: ['master'],
        scope: 'project',
    },
    setVcaGain: {
        dimensions: ['processing'],
        scope: 'descendants',
    },
    createVcaGroup: {
        dimensions: ['routing'],
        scope: 'dependents',
        creates: ['vca-group'],
    },
    assignToVca: {
        dimensions: ['routing', 'processing'],
        scope: 'dependents',
    },
    removeFromVca: {
        dimensions: ['routing', 'processing'],
        scope: 'target',
    },
    // A device that makes a dormant folder track live also spins up live strips for its descendant tracks.
    addDevice: {
        dimensions: ['processing'],
        conditional: [{ dimension: 'external', when: 'folder-strip-activation' }],
        scope: 'descendants',
        creates: ['device'],
    },
    removeDevice: {
        dimensions: ['processing'],
        conditional: [{ dimension: 'external', when: 'folder-strip-activation' }],
        scope: 'siblings',
        removes: ['device'],
    },
    setDeviceParameter: {
        dimensions: ['processing'],
        conditional: [{ dimension: 'automation', when: 'transport-playing-in-recording-mode' }],
        scope: 'target',
    },
    // The writer maps every track's device list to find the target device; only that device's bypass flag changes.
    bypassDevice: {
        dimensions: ['processing'],
        scope: 'target',
    },
    addSend: {
        dimensions: ['routing'],
        scope: 'target',
        creates: ['send'],
    },
    setSend: {
        dimensions: ['routing'],
        scope: 'target',
    },
    removeSend: {
        dimensions: ['routing'],
        scope: 'target',
        removes: ['send'],
    },
    setTrackOutput: {
        dimensions: ['routing'],
        scope: 'dependents',
    },
    addSidechainRoute: {
        dimensions: ['routing', 'processing'],
        scope: 'target',
        creates: ['sidechain-route'],
    },
    removeSidechainRoute: {
        dimensions: ['routing', 'processing'],
        scope: 'target',
        removes: ['sidechain-route'],
    },
    addAdjustmentRegion: {
        dimensions: ['processing'],
        scope: 'descendants',
        creates: ['adjustment-region'],
    },
    automateSendRange: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-lane', 'automation-point'],
    },
    automateTrackGainRange: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-lane', 'automation-point'],
    },
    automateSendRanges: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-lane', 'automation-point'],
    },
    // The lane is created only when the track does not automate the parameter yet, and the points
    // already inside the range are replaced.
    automateParameterRange: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-lane', 'automation-point'],
        removes: ['automation-point'],
    },
    renderProjectSections: {
        dimensions: ['external'],
        scope: 'target',
        creates: ['render-artifact'],
    },
    addAutomationLane: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-lane'],
    },
    addAutomationPoint: {
        dimensions: ['automation'],
        scope: 'target',
        creates: ['automation-point'],
    },
    setAutomationLaneEnabled: {
        dimensions: ['automation'],
        scope: 'target',
    },
    setAutomationMode: {
        dimensions: ['automation'],
        scope: 'target',
    },
    scaleAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
    },
    stretchAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
    },
    invertAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
    },
    reverseAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
    },
    thinAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
        removes: ['automation-point'],
    },
    quantizeAutomation: {
        dimensions: ['automation'],
        scope: 'dependents',
        removes: ['automation-point'],
    },
    // The Yeast rack (#2111): every action writes only the named processor row
    // (per-key guards), so the write never reaches past the target. The worker
    // projection those writes feed is the MIDI processing surface.
    addYeastProcessor: {
        dimensions: ['processing'],
        scope: 'target',
        creates: ['device'],
    },
    removeYeastProcessor: {
        dimensions: ['processing'],
        scope: 'target',
        removes: ['device'],
    },
    reorderYeastProcessor: {
        dimensions: ['processing'],
        scope: 'target',
    },
    setYeastArpPattern: {
        dimensions: ['processing'],
        scope: 'target',
    },
    setYeastProcessorBypass: {
        dimensions: ['processing'],
        scope: 'target',
    },
    setYeastProcessorParam: {
        dimensions: ['processing'],
        scope: 'target',
    },
} as const satisfies Record<ExecutableAppActionType, ExecutableAppActionEffect>;

export function getExecutableAppActionEffect(actionType: string): ExecutableAppActionEffect | null {
    if (!isExecutableAppActionType(actionType)) {
        return null;
    }
    return executableAppActionEffectsByType[actionType];
}
