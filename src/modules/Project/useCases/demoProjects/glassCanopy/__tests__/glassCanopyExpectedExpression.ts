export const GLASS_CANOPY_EXPECTED_LEVAIN_CONTROLLERS = [
    [11, 36, 0],
    [1, 28, 0],
    [11, 58, 32],
    [1, 52, 32],
    [11, 84, 96],
    [1, 72, 96],
    [11, 108, 160],
    [1, 94, 160],
    [11, 96, 224],
    [1, 82, 224],
    [11, 48, 272],
    [1, 38, 272],
    [11, 28, 332],
    [1, 20, 332],
];

export const GLASS_CANOPY_EXPECTED_LEVAIN_SECTIONS = [
    [
        'Violins I — Theme',
        'violin-1',
        {
            masterGain: 0.58,
            humanize: 0.34,
            vibratoDepth: 0.2,
            legatoEnabled: 1,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
    ],
    [
        'Violins II — Ribbon Harmony',
        'violin-2',
        {
            masterGain: 0.52,
            humanize: 0.4,
            vibratoDepth: 0.16,
            legatoEnabled: 0,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
    ],
    [
        'Violins I — High Canopy',
        'violin-1',
        {
            masterGain: 0.42,
            humanize: 0.46,
            vibratoDepth: 0.24,
            legatoEnabled: 0,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
    ],
    [
        'Violins II — Inner Motion',
        'violin-2',
        {
            masterGain: 0.45,
            humanize: 0.3,
            vibratoDepth: 0.12,
            legatoEnabled: 1,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
    ],
    [
        'Violas — Warm Sustains',
        'viola',
        {
            masterGain: 0.54,
            humanize: 0.38,
            vibratoDepth: 0.18,
            legatoEnabled: 0,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
    ],
    [
        'Violas — Forest Pulse',
        'viola',
        {
            masterGain: 0.44,
            humanize: 0.28,
            vibratoDepth: 0.1,
            legatoEnabled: 1,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
    ],
    [
        'Celli — Lyric Line',
        'cello',
        {
            masterGain: 0.56,
            humanize: 0.36,
            vibratoDepth: 0.2,
            legatoEnabled: 1,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
    ],
    [
        'Celli — Pulsing Roots',
        'cello',
        {
            masterGain: 0.46,
            humanize: 0.3,
            vibratoDepth: 0.1,
            legatoEnabled: 1,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
    ],
    [
        'Basses — Deep Foundation',
        'double-bass',
        {
            masterGain: 0.58,
            humanize: 0.24,
            vibratoDepth: 0.08,
            legatoEnabled: 1,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
    ],
    [
        'Basses — Soft Steps',
        'double-bass',
        {
            masterGain: 0.42,
            humanize: 0.22,
            vibratoDepth: 0.06,
            legatoEnabled: 1,
            autoDivisi: 0,
            ensembleTiming: 1,
        },
    ],
] as const;

export const GLASS_CANOPY_EXPECTED_LEVAIN_KEY_RANGES = {
    'violin-1': [55, 103],
    'violin-2': [55, 103],
    viola: [48, 93],
    cello: [36, 84],
    'double-bass': [28, 67],
} as const;

export const GLASS_CANOPY_EXPECTED_THEME_NOTE_PREFIX = [
    [0, 74],
    [1.5, 78],
    [2.5, 81],
    [4, 76],
    [5, 74],
    [6, 71],
    [8, 74],
    [9, 79],
    [10, 83],
    [12, 81],
    [13, 78],
    [14, 76],
];

export const GLASS_CANOPY_EXPECTED_THEME_PITCH_BENDS = [
    [0, 0],
    [350, 98.5],
    [0, 99.5],
    [-250, 225.5],
    [0, 226.5],
    [0, 332],
];

export const GLASS_CANOPY_EXPECTED_THEME_BEND_NOTE_STARTS = [98.5, 225.5];

export const GLASS_CANOPY_EXPECTED_THEME_BEND_AT_START = [350, -250];
