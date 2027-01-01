/** Stand-in note tables for a render started before the MIDI store is hydrated. */
export const EMPTY_MIDI_STATE = {
    probabilitySeed: 0,
    notesByClipId: {},
    ccByClipId: {},
    pitchBendByClipId: {},
} as const;
