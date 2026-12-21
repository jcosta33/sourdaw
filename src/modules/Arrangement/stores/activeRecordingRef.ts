/**
 * The placement `resolveRecordingPlacement` picked for an overdub onset. Its
 * beats are the coordinate the onset, release, expression and Stop end share,
 * so none of them is re-derived from a seam-folded capture.
 */
export type RecordingMidiPlacement = {
    clipId: string;
    clipBeat: number;
    latencyAdjustedBeat: number;
    originSeconds: number;
    defaultTempo: number;
    flatTimeline: boolean;
};

/**
 * Ephemeral ref tracking clips that are actively being recorded.
 * Read by buildTimelineRenderModel to render the clip growing in real-time
 * by using the current playhead position as the live endBeat.
 *
 * `capturedRootIdentity` is the project-root identity epoch at the moment
 * `startRecording` staged the take (#5517): the Stop finaliser refuses to
 * close or commit the take under any other root, the same ownership witness
 * the capture terminal uses (#5289). `null` means no witness was recorded
 * (a legacy in-flight take), which reads as always-owning.
 */
export type RecordingMidiAdmission = {
    id: string;
    clipId: string;
    trackId: string;
    channel: number;
    note: number;
    velocity: number;
    onsetAudioTime: number;
    onsetSourceBeat: number;
    /** Pass relative to this recording's first seam, captured with the onset. */
    onsetPassIndex?: number;
    releaseAudioTime?: number;
    releaseSourceBeat?: number;
    /** Transient automatic-owner cap, never copied into a stored MidiNote. */
    exclusiveSourceEndBeat?: number;
    initialExpression?: {
        pressure?: number;
        slide?: number;
        pitchBend?: number;
        pitchBendRangeSemitones?: number;
    };
    expressionChanges?: Array<{
        dimension: 'pressure' | 'slide' | 'pitchBend';
        value: number;
        audioTime: number;
        sourceBeat: number;
        bendRangeSemitones?: number;
    }>;
    /**
     * Placement the overdub onset was admitted at. The opened recording clip
     * path keeps deriving its beats from the captured pass instead.
     */
    overdubPlacement?: RecordingMidiPlacement;
};

/** Where a pass begins: its beat on the unwrapped recording timeline, and the loop beat it enters at. */
export type RecordingPassOrigin = { unwrappedBeat: number; beat: number };

/** An existing MIDI clip an overdub take records into when it opens no recording clip. */
export type RecordingOverdubTarget = {
    clipId: string;
    trackId: string;
    /** Object identity of the clip when the take began; a replaced clip is not the same target. */
    incarnation: string;
};

export const activeRecordingRef: {
    current: string[];
    capturedRootIdentity: string | null;
    startWrapCount: number;
    startBeat: number;
    startedLooping: boolean;
    /** Origins of later passes, keyed by pass, each fixed when the pass before it is staged. */
    passOrigins: Map<number, RecordingPassOrigin>;
    midiAdmissions: RecordingMidiAdmission[];
    /** Existing MIDI clips this take overdubs when it opened no recording clip. */
    overdubTargets: RecordingOverdubTarget[];
} = {
    current: [],
    capturedRootIdentity: null,
    startWrapCount: 0,
    startBeat: 0,
    startedLooping: false,
    passOrigins: new Map(),
    midiAdmissions: [],
    overdubTargets: [],
};
