export const CONCRETE_PULSE_EXPECTED_DRUM_TRACK_NAMES = [
    'Kick',
    'Clap',
    'Closed Hat',
    'Open Hat',
    'Cowbell',
    'Rim & Shaker',
];

export const CONCRETE_PULSE_EXPECTED_MIDI_PARTS = [
    {
        trackName: 'Kick',
        clipNames: ['Four on the Floor', 'Four on the Floor'],
        noteCount: 408,
        firstNote: { absoluteStart: 0, pitch: 36 },
    },
    {
        trackName: 'Clap',
        clipNames: ['Backbeat', 'Backbeat'],
        noteCount: 180,
        firstNote: { absoluteStart: 33, pitch: 40 },
    },
    {
        trackName: 'Closed Hat',
        clipNames: ['Closed Motion', 'Closed Motion'],
        noteCount: 832,
        firstNote: { absoluteStart: 0, pitch: 42 },
    },
    {
        trackName: 'Open Hat',
        clipNames: ['Offbeat Air', 'Offbeat Air'],
        noteCount: 360,
        firstNote: { absoluteStart: 32.5, pitch: 46 },
    },
    {
        trackName: 'Cowbell',
        clipNames: ['Cowbell Lift', 'Cowbell Lift'],
        noteCount: 416,
        firstNote: { absoluteStart: 96, pitch: 56 },
    },
    {
        trackName: 'Rim & Shaker',
        clipNames: ['Syncopated Machinery', 'Syncopated Machinery'],
        noteCount: 348,
        firstNote: { absoluteStart: 64.75, pitch: 37 },
    },
    {
        trackName: 'Rolling Bass',
        clipNames: ['Rolling Offbeats', 'Rolling Offbeats'],
        noteCount: 720,
        firstNote: { absoluteStart: 32.5, pitch: 41 },
    },
    {
        trackName: 'Hypnotic Sequence',
        clipNames: ['Hypnotic Cells', 'Hypnotic Cells', 'Weightless Sequence'],
        noteCount: 1574,
        firstNote: { absoluteStart: 0, pitch: 65 },
    },
    {
        trackName: 'Dub Chords',
        clipNames: ['Dub Stabs', 'Dub Stabs', 'Breakdown Chords'],
        noteCount: 760,
        firstNote: { absoluteStart: 33.5, pitch: 56 },
    },
    {
        trackName: 'Warehouse Atmosphere',
        clipNames: ['Warehouse Tone'],
        noteCount: 28,
        firstNote: { absoluteStart: 0, pitch: 41 },
    },
    {
        trackName: 'Metal Dialogue',
        clipNames: ['Metal Answers', 'Metal Answers', 'Breakdown Signals'],
        noteCount: 258,
        firstNote: { absoluteStart: 64.75, pitch: 77 },
    },
];

export const CONCRETE_PULSE_EXPECTED_KICK_FIRST_NOTE_STARTS = [0, 1, 2, 3, 4, 5, 6, 7];

export const CONCRETE_PULSE_EXPECTED_BASS_FIRST_NOTE_STARTS = [32.5, 32.75, 33.5, 33.75, 34.5, 34.75, 35.5, 35.75];

export const CONCRETE_PULSE_EXPECTED_SEQUENCE_NOTE_PREFIX = [
    [0, 65],
    [0.25, 60],
    [0.5, 63],
    [0.75, 65],
    [1, 68],
    [1.25, 72],
];

export const CONCRETE_PULSE_EXPECTED_METAL_NOTE_PREFIX = [
    [64.75, 77],
    [66.25, 72],
    [67.5, 75],
];

export const CONCRETE_PULSE_EXPECTED_METAL_NOTES_128_TO_160 = [
    [130.5, 77],
    [138.5, 75],
    [146.5, 77],
    [154.5, 75],
];

export const CONCRETE_PULSE_EXPECTED_CHORD_EVENT_PREFIX = [
    [0, 5, 'min7', 16],
    [16, 1, 'maj7', 16],
    [32, 8, 'major', 16],
    [48, 3, 'major', 16],
];

export const CONCRETE_PULSE_EXPECTED_DUB_CHORD_PITCHES: Record<number, number[]> = {
    33.5: [56, 60, 63, 68],
    65.5: [53, 56, 60, 63],
    144: [49, 53, 56, 60],
    160: [56, 60, 63, 68],
    177.5: [51, 55, 58, 63],
};

export const CONCRETE_PULSE_EXPECTED_MARKERS = [
    ['Bass In', 32],
    ['Cowbell Lift', 96],
    ['Beatless', 128],
    ['Last Bar', 444],
];

export const CONCRETE_PULSE_EXPECTED_SECTIONS = [
    ['Signal', 0, 32],
    ['Contact', 32, 96],
    ['Overdrive', 96, 128],
    ['Weightless', 128, 160],
    ['Ignition', 160, 176],
    ['Full Circuit', 176, 272],
    ['Redline', 272, 352],
    ['Decay', 352, 448],
];
