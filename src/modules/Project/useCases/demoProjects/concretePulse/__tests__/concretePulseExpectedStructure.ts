export const CONCRETE_PULSE_TOASTER_PAD_TRACK_NAMES = [
    'Toaster Kick',
    'Toaster Snare',
    'Toaster Closed HH',
    'Toaster Open HH',
    'Toaster Clap',
    'Toaster Rim',
    'Toaster Low Tom',
    'Toaster Mid Tom',
    'Toaster Hi Tom',
    'Toaster Crash',
    'Toaster Ride',
    'Toaster Cowbell',
    'Toaster Clave',
    'Toaster Shaker',
    'Toaster FM Block',
    'Toaster FM Bell',
];

export const CONCRETE_PULSE_EXPECTED_TRACK_NAMES = [
    'Master',
    'Concrete Hall',
    'Dotted Delay',
    'Drum Pressure',
    'Proof Chamber',
    'Drums',
    'Kick',
    'Clap',
    'Closed Hat',
    'Open Hat',
    'Cowbell',
    'Rim & Shaker',
    'Toaster Kit',
    'Toaster Kick',
    'Toaster Snare',
    'Toaster Closed HH',
    'Toaster Open HH',
    'Toaster Clap',
    'Toaster Rim',
    'Toaster Low Tom',
    'Toaster Mid Tom',
    'Toaster Hi Tom',
    'Toaster Crash',
    'Toaster Ride',
    'Toaster Cowbell',
    'Toaster Clave',
    'Toaster Shaker',
    'Toaster FM Block',
    'Toaster FM Bell',
    'Rolling Bass',
    'Sequences & Chords',
    'Hypnotic Sequence',
    'Dub Chords',
    'Showcase Instruments',
    'Sub Harmonics',
    'Glass Bells',
    'Naan Sitar',
    'Pullman Organ',
    'Levain Strings',
    'Grand Boule Piano',
    'Atmosphere & Metal',
    'Warehouse Atmosphere',
    'Metal Dialogue',
    'Drums VCA',
    'Bass VCA',
    'Music VCA',
    'Texture VCA',
];

export const CONCRETE_PULSE_EXPECTED_TOASTER_PAD_VOLUMES = [0.475, 0.641, 0.514, 0.514, 0.589, 0.641];

export const CONCRETE_PULSE_EXPECTED_TOASTER_FM_PAD_NAMES = ['FM Block', 'FM Bell'];

export const CONCRETE_PULSE_EXPECTED_TOASTER_ARTICULATIONS = {
    cymbalArticulationByPad: {
        9: 2,
        10: 1,
    },
    handPercussionArticulationByPad: {
        13: 4,
    },
} as const;

export const CONCRETE_PULSE_EXPECTED_SHOWCASE_DEVICES = {
    'Sub Harmonics': 'fermenter',
    'Glass Bells': 'fermenter',
    'Naan Sitar': 'fermenter',
    'Pullman Organ': 'fermenter',
    'Levain Strings': 'levain',
    'Grand Boule Piano': 'grand-boule',
} as const;

export const CONCRETE_PULSE_EXPECTED_GROOVE_ASSIGNMENT = {
    consumerType: 'sequencer',
    consumerId: 'project',
    templateId: 'concrete-pulse-push',
    amount: 0.32,
};

export const CONCRETE_PULSE_EXPECTED_GROOVE_SUBDIVISION = '1/16';

export const CONCRETE_PULSE_EXPECTED_GROOVE_SLOTS = [
    { index: 1, timingOffset: 0.072, dynamicsOffset: 0 },
    { index: 2, timingOffset: -0.032, dynamicsOffset: 0 },
    { index: 3, timingOffset: 0.104, dynamicsOffset: 0 },
    { index: 5, timingOffset: 0.072, dynamicsOffset: 0 },
    { index: 6, timingOffset: -0.032, dynamicsOffset: 0 },
    { index: 7, timingOffset: 0.104, dynamicsOffset: 0 },
    { index: 9, timingOffset: 0.072, dynamicsOffset: 0 },
    { index: 10, timingOffset: -0.032, dynamicsOffset: 0 },
    { index: 11, timingOffset: 0.104, dynamicsOffset: 0 },
    { index: 13, timingOffset: 0.072, dynamicsOffset: 0 },
    { index: 14, timingOffset: -0.032, dynamicsOffset: 0 },
    { index: 15, timingOffset: 0.104, dynamicsOffset: 0 },
];

export const CONCRETE_PULSE_EXPECTED_VCA_NAMES = ['Drums VCA', 'Bass VCA', 'Music VCA', 'Texture VCA'];
