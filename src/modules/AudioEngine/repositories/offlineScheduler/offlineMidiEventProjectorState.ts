type OfflineMidiProjectableEvent = {
    id: string;
    startBeat: number;
    duration: number;
    velocity: number;
};

type OfflineClipMidiEventProjectionInput<Event extends OfflineMidiProjectableEvent> = {
    events: readonly Event[];
    clipId: string;
    clipStartBeat: number;
    clipEndBeat: number;
    iterationStartBeat: number;
    loopLengthBeats: number;
    midiOffsetBeats: number;
    loopEnabled?: boolean;
    /** The clip's loop anchor; playback callers carry it (#4988). */
    loopOriginBeat?: number;
    clipGrooveAlreadyApplied?: boolean;
    eventsAreAbsolute?: boolean;
    phase?: 'clip-groove' | 'complete';
};

type OfflineSequencerMidiEventProjectionInput<Event extends OfflineMidiProjectableEvent> = {
    events: readonly Event[];
    phase: 'sequencer-groove';
};

type OfflineMidiEventProjectionInput<Event extends OfflineMidiProjectableEvent> =
    OfflineClipMidiEventProjectionInput<Event> | OfflineSequencerMidiEventProjectionInput<Event>;

/** An event as one clip pass plays it; `beatsIntoNote` is how far into the event a cut segment begins. */
export type OfflineProjectedMidiEvent<Event> = Event & { beatsIntoNote?: number };

export type OfflineMidiEventProjector = <Event extends OfflineMidiProjectableEvent>(
    input: OfflineMidiEventProjectionInput<Event>
) => readonly OfflineProjectedMidiEvent<Event>[];

export type OfflineMidiEventProjectorFactory = () => OfflineMidiEventProjector;

export type OfflineMidiProbabilitySelectionInput = {
    projectProbabilitySeed: number;
    clipId: string;
    eventId: string;
    absoluteOccurrenceIndex: number;
    probabilityPercent: number;
};

export type OfflineMidiProbabilitySelector = (input: OfflineMidiProbabilitySelectionInput) => boolean;

export type OfflineChordPitchProjector = (input: {
    pitch: number;
    referenceBeat: number;
    targetBeat: number;
}) => number;

export type OfflineChordPitchProjectorFactory = () => OfflineChordPitchProjector;

export type OfflineAutomationValueEvaluator = (laneId: string, beat: number) => number | null;

export type OfflineMidiArticulationResolver = (input: {
    deviceType: string;
    articulation: string | undefined;
}) => number | null;

/** One stored controller move, `value` on the 7-bit wire scale and `beat` in the space its projector is told. */
type OfflineControllerRow = {
    id: string;
    controller: number;
    value: number;
    beat: number;
    channel: number;
};

/**
 * The stored controller moves a clip plays inside `[fromBeat, toBeat)`, at absolute
 * beats in beat order, each marked when it sits on the clip's closing line. The one
 * projection live scheduling uses, handed to the offline render so both place and
 * order a controller identically.
 */
export type OfflineClipControllerProjector = (input: {
    controlChanges: readonly OfflineControllerRow[];
    clip: {
        startBeat: number;
        endBeat: number;
        midiOffsetBeats?: number;
        loopEnabled?: boolean;
        loopLength?: number;
    };
    fromBeat: number;
    toBeat: number;
}) => readonly (OfflineControllerRow & { closesClip: boolean })[];

/**
 * The track's channel pitch bend over the whole timeline, in the order the instrument receives it,
 * from the clips whose stored bend plays: the one projection live scheduling uses, handed to the
 * offline render so both place a bend and read its range identically. `frame` is on the clock
 * `frameAtBeat` gives, the render's own for a note at that beat.
 */
export type OfflineChannelBendProjector = (input: {
    clips: readonly {
        clip: {
            startBeat: number;
            endBeat: number;
            midiOffsetBeats?: number;
            loopEnabled?: boolean;
            loopLength?: number;
        };
        controlChanges: readonly OfflineControllerRow[];
        pitchBends: readonly {
            id: string;
            value: number;
            beat: number;
            channel: number;
            channelScoped?: boolean;
            sourceRecordedBeat?: number;
        }[];
        /** Original frozen rows and their pass offset, present together only for a selected source window. */
        sourceControlChanges?: readonly OfflineControllerRow[];
        sourceBeatOffset?: number;
    }[];
    frameAtBeat: (beat: number) => number;
}) => readonly {
    beat: number;
    frame: number;
    recordedBeat: number;
    value: number;
    rangeSemitones: number;
    channel: number;
    channelScoped: boolean;
}[];

/** One controller message addressed to a channel, the shape the registered-parameter chase reads and writes. */
export type OfflineChannelControllerMessage = Readonly<{ channel: number; controller: number; value: number }>;

/**
 * The messages that restore the registered-parameter state (RPN, NRPN and their
 * data entry) the given controller messages leave, in the order the receiving
 * state machine reads them: each parameter that holds data behind its own
 * select, then the selection the messages left in force, the null included.
 * The messages are in stream order, every channel's mixed.
 */
export type OfflineRegisteredParameterChaseProjector = (
    messages: readonly OfflineChannelControllerMessage[]
) => readonly OfflineChannelControllerMessage[];

export const offlineMidiEventProjectorState: {
    createProjector: OfflineMidiEventProjectorFactory | null;
    selectProbability: OfflineMidiProbabilitySelector | null;
    createChordPitchProjector: OfflineChordPitchProjectorFactory | null;
    evaluateAutomationValue: OfflineAutomationValueEvaluator | null;
    resolveArticulationId: OfflineMidiArticulationResolver | null;
    projectClipControllers: OfflineClipControllerProjector | null;
    projectChannelBend: OfflineChannelBendProjector | null;
    projectChasedRegisteredParameters: OfflineRegisteredParameterChaseProjector | null;
} = {
    createProjector: null,
    selectProbability: null,
    createChordPitchProjector: null,
    evaluateAutomationValue: null,
    resolveArticulationId: null,
    projectClipControllers: null,
    projectChannelBend: null,
    projectChasedRegisteredParameters: null,
};
