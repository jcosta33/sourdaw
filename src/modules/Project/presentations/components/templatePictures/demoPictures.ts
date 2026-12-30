import {
    arc,
    every,
    hit,
    type HitLane,
    notes,
    run,
    stack,
    swell,
    type SwellLane,
    type TemplatePicture,
    type TemplatePictureLane,
    voice,
} from './templatePictureLanes';

const PADS: readonly (readonly [pad: string, beats: readonly number[]])[] = [
    ['Kick', [0, 4]],
    ['Snare', [2, 6]],
    ['Closed HH', every(0.5)],
    ['Open HH', [1.5, 3.5, 5.5, 7.5]],
    ['Clap', [2, 6]],
    ['Rim', [1.75, 5.75]],
    ['Low Tom', [3.25, 7.25]],
    ['Mid Tom', [3.5, 7.5]],
    ['Hi Tom', [3.75, 7.75]],
    ['Crash', [0]],
    ['Ride', every(1, 0.5)],
    ['Cowbell', [3, 7]],
    ['Clave', [0.75, 4.75]],
    ['Shaker', every(0.25)],
    ['FM Block', [1.25, 5.25]],
    ['FM Bell', [6.5]],
];

/** One lane for each pad that plays on its own track, off-beats pushed late by `swing`. */
function padLanes(prefix: string, swing = 0): HitLane[] {
    return PADS.map(([pad, beats]) =>
        hit(
            `${prefix}${pad}`,
            beats.map((beat) => (Number.isInteger(beat) ? beat : beat + swing)),
            { opacity: 0.55, width: 1.6 }
        )
    );
}

function wave(track: string, rise: number, dip: number, crest: number): SwellLane {
    return swell(track, { lines: 2, opacity: 0.85 }, [0, 0.12], [rise, 0.9], [dip, 0.35], [crest, 1], [8, 0.15]);
}

/** The Concrete Pulse sequence, one bar of sixteenths. */
const SEQUENCE = [65, 60, 63, 65, 68, 72, 65, 63, 60, 68, 65, 61, 63, 60, 63, 68] as const;

const NEBULA_LANES: readonly TemplatePictureLane[] = [
    swell('Sub Drone', { size: 22, lines: 2, ripple: 0.16 }, [0, 0.4], [3, 0.9], [6, 0.6], [8, 0.8]),
    swell('Dark Mist', { size: 18, lines: 2, ripple: 0.22, phase: 1.6 }, [0, 0.8], [4, 0.45], [8, 0.75]),
    { kind: 'grain', track: 'Grain Haze', size: 10, seed: 41, step: 2.6, least: 0.4, spread: 1.6, opacity: 0.45 },
    wave('Ethereal Veil', 1.4, 3.4, 6.2),
    wave('Sweep Horizon', 2.8, 4.4, 6),
    swell('Warm Halo', { lines: 2, opacity: 0.7 }, ...arc(2, 6)),
    swell('Rising Mist', { lines: 2, opacity: 0.6 }, [0, 0.05], [8, 0.95]),
    swell('Wild Drift', { lines: 2, opacity: 0.7, ripple: 0.42 }, [0, 0.5], [8, 0.5]),
    { kind: 'scatter', track: 'Grain Stutter', size: 8, seed: 53 },
    hit('Metal Tick', [1.5, 3.5, 5.5, 7.5], { opacity: 0.5, width: 1.6 }),
    notes('Pluck Constellation', { size: 15, opacity: 0.55, thickness: 1.6 }, ...run(0.25, 0.16, [60, 76, 69, 64, 72])),
    notes('Bell Dust', { size: 12, opacity: 0.8 }, ...run(1.5, 0.3, [84, 79, 88, 81])),
    notes('Ciabatta Growl', { thickness: 4 }, ...run(2, 1, [31, 31, 34, 34])),
    notes(
        'Naan Sitar',
        { size: 20, thickness: 2.6 },
        [0, 0.5, 66],
        [0.5, 0.5, 69],
        [1, 0.5, 71],
        [1.5, 0.5, 74],
        [2, 1, 73],
        [3, 1, 71],
        [4, 0.5, 69],
        [4.5, 0.5, 71],
        [5, 0.5, 74],
        [5.5, 0.5, 78],
        [6, 2, 76]
    ),
    notes('Lead Sync', { opacity: 0.8 }, [1, 0.75, 72], [2.5, 1.25, 79], [5, 0.75, 76], [6.5, 1.25, 74]),
    notes('Rye Reese', { size: 10, thickness: 3.5 }, ...run(4, 3.5, [36, 41])),
    wave('Levain High', 2.5, 4, 6.5),
    wave('Levain Mid', 3, 4.8, 6.8),
    wave('Levain Low', 3.6, 5, 6.6),
    notes('Levain Call', { opacity: 0.75 }, [0, 0.9, 67], [1, 0.9, 71], [4, 0.9, 69], [5, 0.9, 74]),
    notes('Levain Answer', { opacity: 0.75 }, [2, 0.9, 74], [3, 0.9, 72], [6, 0.9, 71], [7, 0.9, 67]),
    notes('Grand Crystal', { size: 15, opacity: 0.7 }, ...run(1, 0.6, [72, 79, 76, 83])),
    { kind: 'grain', track: 'Crumbs Haze', size: 8, seed: 67, step: 2.4, least: 0.5, spread: 1.4, opacity: 0.4 },
    ...padLanes(''),
];

const CONCRETE_LANES: readonly TemplatePictureLane[] = [
    hit('Kick', every(1), { width: 3.4 }),
    hit('Clap', [1, 3, 5, 7], { opacity: 0.75 }),
    hit('Closed Hat', every(0.5), { opacity: 0.6 }),
    hit('Open Hat', every(1, 0.5), { opacity: 0.45 }),
    hit('Cowbell', [3, 6.5], { opacity: 0.5 }),
    hit('Rim & Shaker', [0.75, 1.75, 2.25, 3.75, 4.75, 5.75, 6.25, 7.75], { opacity: 0.6 }),
    ...padLanes('Toaster '),
    notes('Rolling Bass', { size: 14, thickness: 4 }, ...run(1, 0.4, [29, 29, 32, 29], 0.5)),
    notes('Hypnotic Sequence', { size: 26, opacity: 0.95, thickness: 2 }, ...run(0.25, 0.2, SEQUENCE)),
    notes('Dub Chords', { size: 14, opacity: 0.8 }, ...stack(run(4, 0.4, [53], 1.5), [0, 3, 7])),
    notes('Sub Harmonics', { size: 10, opacity: 0.7, thickness: 3.5 }, ...run(4, 3.8, [29, 32])),
    notes('Glass Bells', { opacity: 0.7 }, [2.75, 0.5, 70], [6.75, 0.9, 74]),
    notes('Naan Sitar', { opacity: 0.75 }, [3, 0.5, 65], [3.5, 0.5, 68], [7, 0.9, 72]),
    swell('Pullman Organ', { lines: 2, opacity: 0.55 }, ...arc(3, 6)),
    swell('Levain Strings', { lines: 2, opacity: 0.6, ripple: 0.12 }, [0, 0.3], [4, 0.7], [8, 0.35]),
    notes('Grand Boule Piano', { opacity: 0.7 }, [0, 1.2, 60], [2, 1.2, 63], [4, 1.2, 68], [6, 1.2, 65]),
    voice('Warehouse Atmosphere', { seed: 73, size: 16, opacity: 0.45 }, [0, 7.9, 0.6]),
    hit('Metal Dialogue', [2.5, 5.25, 7.25], { opacity: 0.5, width: 5 }),
];

const GLASS_LANES: readonly TemplatePictureLane[] = [
    notes(
        'Violins I — Theme',
        { size: 18 },
        [1, 0.5, 74],
        [1.5, 0.5, 78],
        [2, 1.2, 81],
        [5, 0.5, 83],
        [5.5, 0.5, 81],
        [6, 1.6, 78]
    ),
    wave('Violins II — Ribbon Harmony', 1.4, 3.4, 6.2),
    wave('Violins I — High Canopy', 2, 3.8, 6.6),
    notes(
        'Violins II — Inner Motion',
        { size: 14, opacity: 0.7, thickness: 1.8 },
        ...run(0.5, 0.4, [62, 66, 69, 74, 69, 66, 73, 69])
    ),
    wave('Violas — Warm Sustains', 2.8, 4.4, 6),
    notes('Violas — Forest Pulse', { size: 10, opacity: 0.6 }, ...run(1, 0.6, [57, 57, 59, 55])),
    wave('Celli — Lyric Line', 1.8, 4, 5.6),
    notes('Celli — Pulsing Roots', { size: 10, opacity: 0.7 }, ...run(1, 0.6, [50, 50, 47, 45])),
    wave('Basses — Deep Foundation', 3.2, 4.8, 6.8),
    notes('Basses — Soft Steps', { size: 10, thickness: 3 }, ...run(2, 1.6, [38, 35, 43, 45])),
    notes('Flute — Morning Calls', { opacity: 0.8 }, [0.5, 0.4, 86], [1, 0.8, 90], [4.5, 0.4, 88], [5, 1, 86]),
    notes('Oboe — Pastoral Answer', { opacity: 0.7 }, [2.5, 0.8, 78], [3.4, 0.4, 76], [6.5, 1, 74]),
    notes('Clarinet — Woven Line', { opacity: 0.65 }, ...run(1, 0.9, [66, 69, 71, 69])),
    notes('Bassoon — Woodland Bass', { size: 10, opacity: 0.6 }, ...run(2, 1.4, [50, 47, 43, 45])),
    wave('Horns — Open Sky', 2.2, 3.6, 5.4),
    notes('Trumpets — Sunlit Theme', { opacity: 0.8 }, [4, 0.5, 74], [4.5, 0.5, 78], [5, 1.8, 81]),
    wave('Trombones — Warm Swell', 3.6, 5, 6.6),
    wave('Tuba — Deep Root', 3, 5.2, 7),
    notes('Grand Boule — Piano', { opacity: 0.6 }, ...stack(run(4, 1.5, [62]), [0, 4, 7])),
    notes('Concert Harp', { size: 14, opacity: 0.55, thickness: 1.6 }, ...run(0.25, 0.18, [62, 66, 69, 74, 78], 3)),
    notes('Celesta — Dew', { opacity: 0.6 }, ...run(1.5, 0.25, [86, 93, 90])),
    wave('Choir — Distant Canopy', 4, 5.4, 6.4),
    notes('Glass Bells', { opacity: 0.7 }, [0, 0.4, 81], [4, 0.4, 85], [6.5, 0.4, 88]),
    swell('Pullman Organ — Halo', { lines: 2, opacity: 0.5 }, ...arc(3, 5.5, 0.2)),
    hit('Timpani', [0, 4, 6.5], { opacity: 0.8, width: 3 }),
    hit('Concert Bass Drum', [0, 4], { width: 3.4 }),
    hit('Concert Snare', [3, 3.5, 3.75, 7, 7.5, 7.75], { opacity: 0.6 }),
    hit('Suspended Cymbals', [3.5, 7.5], { opacity: 0.5, width: 12 }),
    hit('Glockenspiel & Triangle', [2, 6], { opacity: 0.6 }),
    { kind: 'grain', track: 'Forest Air', size: 8, seed: 89, step: 2.4, least: 0.5, spread: 1.5, opacity: 0.45 },
];

const AMBER_LANES: readonly TemplatePictureLane[] = [
    ...padLanes('Toaster ', 0.1),
    notes(
        'Warm Sub Bass',
        { thickness: 4 },
        [0, 1.4, 38],
        [1.66, 0.6, 38],
        [2.58, 1.2, 43],
        [4, 1.4, 41],
        [5.66, 0.6, 41],
        [6.58, 1.2, 36]
    ),
    notes(
        'Amped Rhodes',
        { size: 28, opacity: 0.95, thickness: 2.2 },
        ...stack(run(2, 2, [62, 65, 69, 67]), [0, 3, 7])
    ),
    notes('Felt Grand Boule', { opacity: 0.7 }, [0.5, 1, 69], [2.5, 1, 72], [4.5, 1, 74], [6.5, 1, 71]),
    notes('Dusty FM Bells', { size: 12, opacity: 0.8 }, [1, 0.5, 74], [1.5, 0.5, 77], [5, 0.5, 74], [5.6, 0.8, 79]),
    notes('Muted Pluck', { opacity: 0.6, thickness: 1.8 }, ...run(1, 0.25, [62, 69, 65, 72], 0.75)),
    swell('Cello Warmth', { size: 17, lines: 3, opacity: 0.65 }, [0, 0.2], [3, 0.8], [5, 0.5], [7, 0.9], [8, 0.4]),
    { kind: 'grain', track: 'Grain Cloud', size: 9, seed: 311, step: 2.4, least: 0.6, spread: 2, opacity: 0.45 },
    { kind: 'scatter', track: 'Grain Stutter', size: 9, seed: 97 },
];

export const DEMO_PICTURES: Record<string, TemplatePicture> = {
    'demo-nebula-drift': {
        colour: '#9c83e6',
        summary: 'About five minutes. Drones, plucks, Levain lines, sitar and organ.',
        lanes: NEBULA_LANES,
    },
    'demo-concrete-pulse': {
        colour: '#c5562f',
        summary: '132 BPM, F minor. A techno trip with 33 tracks over 112 bars.',
        lanes: CONCRETE_LANES,
    },
    'demo-glass-canopy': {
        colour: '#0b8a72',
        summary: '74 BPM, D major. An orchestral journey with 30 tracks over 84 bars.',
        lanes: GLASS_LANES,
    },
    'demo-amber-crumb': {
        colour: '#a8690c',
        summary: '84 BPM, D Dorian. A boom-bap journey with 24 tracks over 64 bars.',
        lanes: AMBER_LANES,
    },
};
