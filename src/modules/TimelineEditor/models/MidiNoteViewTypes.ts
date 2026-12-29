/**
 * Workspace-local view shape of MIDI's note/CC/pitch-bend models
 * (docs/architecture/03-typescript-module.md §Model isolation across modules).
 * Not re-exports.
 */

export type MidiNote = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
    probability?: number;
    pressure?: number;
    slide?: number;
    pitchBend?: number;
    pitchBendRangeSemitones?: number;
    channel?: number;
    articulation?: string;
    recordingPassIndex?: number;
    expression?: {
        pressure?: Array<{ offsetBeats: number; value: number }>;
        slide?: Array<{ offsetBeats: number; value: number }>;
        pitchBend?: Array<{ offsetBeats: number; value: number }>;
    };
};

export type MidiCC = {
    id: string;
    controller: number;
    value: number;
    beat: number;
    channel: number;
};

export type MidiPitchBend = {
    id: string;
    value: number;
    beat: number;
    channel: number;
    /** Captured from a channel's wheel; the lane keeps it when a removed point is restored. */
    channelScoped?: boolean;
    noteStartOnly?: boolean;
};
