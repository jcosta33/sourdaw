import { type MidiStoreState } from '#/modules/MIDI/stores';

type MidiNote = MidiStoreState['notesByClipId'][string][number];

export type LiveYeastNote = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
    probability?: number;
    pressure?: number;
    slide?: number;
    pitchBend?: number;
    /** Semitone range `pitchBend` was performed against; absent means ±48 (audit MD-8). */
    pitchBendRangeSemitones?: number;
    channel?: number;
    /** Recorded curves; carried only to a note Yeast plays from this note's own instance. */
    expression?: MidiNote['expression'];
    /**
     * How far into its note this one begins when the clip's head cut it off before Yeast saw it; the note's
     * recorded expression curves count from the uncut start. Absent when nothing was cut.
     */
    beatsIntoNote?: number;
    /** Set on a segment the project groove moved out of its pass, placed before the rack; the groove is not applied again. */
    sequencerGrooveApplied?: boolean;
    articulation?: string;
    sourceEventId?: string;
    noteInstanceId?: string;
};

export type LiveYeastIteration = {
    routeId: string;
    clipId: string;
    iterationStartBeat: number;
    iterationEndBeat: number;
    midiOffsetBeats: number;
    /** Loop geometry of the owning clip; a descriptor without it never wraps. */
    loopEnabled?: boolean;
    loopLengthBeats?: number;
    /**
     * The owning clip's start and loop anchor (#5198); the membership window
     * reads its trim advance against both. A descriptor without them predates
     * the anchor and admits without the window, the pre-anchor behavior.
     */
    clipStartBeat?: number;
    loopOriginBeat?: number;
    /** The owning clip's end, whose closing line a release on it is owned on; absent, every release is half-open. */
    clipEndBeat?: number;
    sourceNotes: readonly LiveYeastNote[];
};
