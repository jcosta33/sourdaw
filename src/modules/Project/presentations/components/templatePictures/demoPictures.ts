import {
    every,
    hit,
    notes,
    run,
    stack,
    swell,
    type SwellLane,
    type TemplatePicture,
    type TemplatePictureLane,
    voice,
} from './templatePictureLanes';

const NEBULA_LANES: readonly TemplatePictureLane[] = [
    swell('Sub Drone', { size: 26, opacity: 0.85, lines: 5, ripple: 0.16 }, [0, 0.4], [3, 0.9], [6, 0.6], [8, 0.8]),
    swell('Dark Mist', { size: 22, opacity: 0.6, lines: 5, ripple: 0.22, phase: 1.6 }, [0, 0.8], [4, 0.45], [8, 0.75]),
    notes(
        'Pluck Constellation',
        { size: 15, opacity: 0.55, thickness: 1.6 },
        ...run(0.25, 0.16, [60, 76, 69, 64, 72, 67])
    ),
    notes(
        'Naan Sitar',
        { size: 22, thickness: 2.6 },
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
    swell('Levain High', { size: 17, opacity: 0.75 }, [0, 0.15], [2.5, 0.8], [4, 0.3], [6.5, 0.95], [8, 0.3]),
    notes('Levain Low', { size: 9, thickness: 4 }, ...run(2, 1, [31, 31, 34, 34])),
    hit('Kick', [0, 1.5, 2.5, 4, 5.5, 6.5], { opacity: 0.8 }),
    hit('Closed HH', every(0.5), { opacity: 0.4, width: 1.6 }),
];

const CONCRETE_LANES: readonly TemplatePictureLane[] = [
    hit('Kick', every(1), { width: 3.4 }),
    hit('Clap', [1, 3, 5, 7], { opacity: 0.75 }),
    hit('Closed Hat', every(0.5), { opacity: 0.6 }),
    hit('Open Hat', every(1, 0.5), { opacity: 0.45 }),
    hit('Cowbell', every(0.25), { opacity: 0.35, width: 1.4 }),
    hit('Rim & Shaker', [0.75, 1.75, 2.25, 3.75, 4.75, 5.75, 6.25, 7.75], { opacity: 0.6 }),
    notes('Rolling Bass', { size: 11, thickness: 4 }, ...run(1, 0.4, [29, 29, 32, 29], 0.5)),
    notes(
        'Hypnotic Sequence',
        { size: 26, opacity: 0.95, thickness: 2 },
        ...run(0.25, 0.2, [60, 67, 63, 70, 60, 72, 67, 63])
    ),
    notes(
        'Dub Chords',
        { size: 14, opacity: 0.8 },
        [1.5, 0.4, 53],
        [1.5, 0.4, 60],
        [1.5, 0.4, 56],
        [5.5, 0.4, 53],
        [5.5, 0.4, 60],
        [5.5, 0.4, 56]
    ),
    swell('Warehouse Atmosphere', { size: 18, opacity: 0.55, ripple: 0.12 }, [0, 0.3], [4, 0.7], [8, 0.35]),
    notes('Metal Dialogue', { size: 7, opacity: 0.7 }, [2.75, 0.5, 70], [6.75, 0.9, 74]),
];

/** Each string section swells a little differently and sits a little quieter than the one above it. */
function stringSwell(track: string, order: number, [peak, dip, crest]: readonly [number, number, number]): SwellLane {
    return swell(
        track,
        { opacity: (100 - 7 * order) / 100 },
        [0, 0.12],
        [peak, 0.95 - order * 0.03],
        [dip, 0.35],
        [crest, 1 - order * 0.04],
        [8, 0.15]
    );
}

const GLASS_LANES: readonly TemplatePictureLane[] = [
    stringSwell('Violins I — Theme', 0, [1.4, 3.4, 6.2]),
    stringSwell('Violins II — Ribbon Harmony', 1, [2, 3.8, 6.6]),
    stringSwell('Violins I — High Canopy', 2, [2.8, 4.4, 6]),
    stringSwell('Violins II — Inner Motion', 3, [1.8, 4, 5.6]),
    stringSwell('Violas — Warm Sustains', 4, [3.2, 4.8, 6.8]),
    stringSwell('Celli — Lyric Line', 5, [2.2, 3.6, 5.4]),
    stringSwell('Basses — Deep Foundation', 6, [3.6, 5, 6.6]),
    notes(
        'Flute — Morning Calls',
        { size: 12 },
        [1, 0.5, 74],
        [1.5, 0.5, 78],
        [2, 1.2, 81],
        [5, 0.5, 83],
        [5.5, 0.5, 81],
        [6, 1.6, 78]
    ),
    notes(
        'Concert Harp',
        { size: 14, opacity: 0.7, thickness: 1.8 },
        ...run(0.5, 0.4, [62, 66, 69, 74, 69, 66, 73, 69])
    ),
    hit('Timpani', [0, 4, 6.5], { opacity: 0.8, width: 3 }),
];

const AMBER_LANES: readonly TemplatePictureLane[] = [
    hit('Toaster Kick', [0, 1.66, 2.58, 4, 5.66, 6.58], { width: 3 }),
    hit('Toaster Snare', [1.04, 3.04, 5.04, 7.04], { width: 3 }),
    hit(
        'Toaster Closed HH',
        every(0.5).map((beat, index) => beat + (index % 2) * 0.1),
        { opacity: 0.55 }
    ),
    hit('Toaster Open HH', [3.66, 7.33, 7.66], { opacity: 0.45 }),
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
        ...stack(run(2, 2, [62, 65, 69, 67]), [0, 3, 7, 10])
    ),
    notes(
        'Dusty FM Bells',
        { size: 12, opacity: 0.8 },
        [1, 0.5, 74],
        [1.5, 0.5, 77],
        [2.2, 1.2, 72],
        [5, 0.5, 74],
        [5.6, 0.8, 79]
    ),
    swell('Cello Warmth', { size: 17, opacity: 0.65 }, [0, 0.2], [3, 0.8], [5, 0.5], [7, 0.9], [8, 0.4]),
    voice('Grain Cloud', { seed: 311, size: 13, opacity: 0.45 }, [0.5, 2.4, 0.6], [4.5, 6.6, 0.7]),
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
