import { CONCRETE_PULSE_TOASTER_PAD_TRACK_NAMES } from './concretePulseExpectedStructure';

export const CONCRETE_PULSE_EXPECTED_SENDS: readonly (readonly [string, string, number])[] = [
    ['Kick', 'Drum Pressure', 0.2],
    ['Clap', 'Drum Pressure', 0.2],
    ['Clap', 'Concrete Hall', 0.22],
    ['Closed Hat', 'Drum Pressure', 0.2],
    ['Open Hat', 'Drum Pressure', 0.2],
    ['Open Hat', 'Concrete Hall', 0.12],
    ['Cowbell', 'Drum Pressure', 0.2],
    ['Rim & Shaker', 'Drum Pressure', 0.2],
    ...CONCRETE_PULSE_TOASTER_PAD_TRACK_NAMES.map((trackName) => [trackName, 'Proof Chamber', 0.08] as const),
    ['Hypnotic Sequence', 'Dotted Delay', 0.34],
    ['Hypnotic Sequence', 'Concrete Hall', 0.14],
    ['Hypnotic Sequence', 'Proof Chamber', 0.12],
    ['Dub Chords', 'Dotted Delay', 0.28],
    ['Dub Chords', 'Concrete Hall', 0.38],
    ['Glass Bells', 'Proof Chamber', 0.42],
    ['Glass Bells', 'Dotted Delay', 0.24],
    ['Naan Sitar', 'Proof Chamber', 0.24],
    ['Naan Sitar', 'Dotted Delay', 0.2],
    ['Pullman Organ', 'Proof Chamber', 0.2],
    ['Levain Strings', 'Proof Chamber', 0.34],
    ['Grand Boule Piano', 'Proof Chamber', 0.3],
    ['Grand Boule Piano', 'Dotted Delay', 0.18],
    ['Warehouse Atmosphere', 'Concrete Hall', 0.45],
    ['Warehouse Atmosphere', 'Proof Chamber', 0.2],
    ['Metal Dialogue', 'Dotted Delay', 0.3],
    ['Metal Dialogue', 'Concrete Hall', 0.24],
];

export const CONCRETE_PULSE_EXPECTED_PROJECTED_CONTROLLERS = [
    ['Levain Strings', 'Levain String Arc', 11, 28, 0],
    ['Levain Strings', 'Levain String Arc', 1, 18, 64],
    ['Levain Strings', 'Levain String Arc', 11, 64, 96],
    ['Levain Strings', 'Levain String Arc', 1, 62, 128],
    ['Levain Strings', 'Levain String Arc', 11, 96, 144],
    ['Levain Strings', 'Levain String Arc', 1, 34, 176],
    ['Levain Strings', 'Levain String Arc', 11, 52, 192],
    ['Levain Strings', 'Levain String Arc', 1, 76, 272],
    ['Levain Strings', 'Levain String Arc', 11, 88, 288],
    ['Levain Strings', 'Levain String Arc', 1, 12, 440],
    ['Levain Strings', 'Levain String Arc', 11, 24, 444],
];

export const CONCRETE_PULSE_EXPECTED_SITAR_PITCH_BENDS = [
    [0, 0],
    [1200, 128.5],
    [0, 129.5],
    [-900, 240.5],
    [0, 241.5],
    [1500, 384.5],
    [0, 385.5],
    [0, 440],
];

export const CONCRETE_PULSE_EXPECTED_SITAR_BEND_NOTE_STARTS = [128.5, 240.5, 384.5];

export const CONCRETE_PULSE_EXPECTED_SITAR_BEND_AT_START = [
    { pressure: 35, slide: 0, pitchBend: 1200, pitchBendRangeSemitones: 2 },
    { pressure: 35, slide: 0, pitchBend: -900, pitchBendRangeSemitones: 2 },
    { pressure: 35, slide: 0, pitchBend: 1500, pitchBendRangeSemitones: 2 },
];

export const CONCRETE_PULSE_EXPECTED_SITAR_PRESSURE = Array.from({ length: 8 }, () => [
    26, 35, 44, 53, 62, 71, 80, 89,
]).flat();

export const CONCRETE_PULSE_EXPECTED_LEVAIN_PRESSURE = Array.from({ length: 25 }, () => [41, 56, 71]).flat();

export function concretePulseExpectedSidechainRoutes(ids: {
    kickTrackId: string;
    bassTrackId: string;
    dubChordsTrackId: string;
    subHarmonicsTrackId: string;
    levainStringsTrackId: string;
    bassSidechainDeviceId: string;
    chordSidechainDeviceId: string;
    subSidechainDeviceId: string;
    stringsSidechainDeviceId: string;
}) {
    return [
        {
            sourceTrackId: ids.kickTrackId,
            targetTrackId: ids.bassTrackId,
            targetDeviceId: ids.bassSidechainDeviceId,
            targetParameterId: 'sc-comp-threshold',
        },
        {
            sourceTrackId: ids.kickTrackId,
            targetTrackId: ids.dubChordsTrackId,
            targetDeviceId: ids.chordSidechainDeviceId,
            targetParameterId: 'sc-comp-threshold',
        },
        {
            sourceTrackId: ids.kickTrackId,
            targetTrackId: ids.subHarmonicsTrackId,
            targetDeviceId: ids.subSidechainDeviceId,
            targetParameterId: 'sc-comp-threshold',
        },
        {
            sourceTrackId: ids.kickTrackId,
            targetTrackId: ids.levainStringsTrackId,
            targetDeviceId: ids.stringsSidechainDeviceId,
            targetParameterId: 'sc-comp-threshold',
        },
    ];
}
