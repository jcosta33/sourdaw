import { arc, every, hit, notes, run, stack, swell, type TemplatePicture, voice } from './templatePictureLanes';

const TRAP_HATS = [0, 0.5, 1, 1.25, 1.5, 1.625, 1.6875, 1.75, 2.5, 3, 4, 5, 5.5, 6.5, 7, 7.125, 7.25, 7.375, 7.5];

const ARPEGGIO = run(0.5, 0.5, [43, 55, 59, 62, 55, 59, 62, 67, 41, 53, 57, 60, 53, 57]).slice(0, 14);

export const STARTER_PICTURES: Record<string, TemplatePicture> = {
    'pop-song': {
        colour: '#8a417c',
        summary: '100 BPM, C major. Drums, bass, guitar, keys and a vocal stack.',
        lanes: [
            hit('Kick', [0, 2, 4, 6]),
            hit('Snare', [1, 3, 5, 7]),
            hit('Hat', every(0.5), { opacity: 0.6 }),
            hit('Perc', every(1, 0.75), { opacity: 0.45 }),
            notes('Bass', { size: 11, thickness: 3 }, ...run(2, 1, [36, 43, 41, 38])),
            notes('Rhythm Gtr', { size: 10, opacity: 0.75 }, ...run(2, 0.5, [60, 65, 64, 62])),
            notes('Rhodes', { size: 9, opacity: 0.6 }, ...run(2, 1.8, [48, 53, 52, 50])),
            voice('Lead Vocal', { seed: 7, size: 24 }, [0.2, 1.7, 0.8], [2.2, 3.8, 1], [4.4, 5.6, 0.75], [5.9, 7.9, 1]),
            voice('Backup Vocal', { seed: 11, size: 15, opacity: 0.55 }, [2.2, 3.8, 0.8], [5.9, 7.9, 0.9]),
            swell('Pad', { size: 17, opacity: 0.7, lines: 3 }, ...arc(3, 6)),
        ],
    },
    'hiphop-trap': {
        colour: '#a5660a',
        summary: '140 BPM, F minor. Trap drums, 808, keys, flute and three vocals.',
        lanes: [
            hit('808 Kit', [0, 3.5, 4.5]),
            hit('Hats', TRAP_HATS, { opacity: 0.7, width: 1.6 }),
            hit('Snare / Clap', [2, 6]),
            hit('Perc', [2.75, 3.25, 6.75], { opacity: 0.45 }),
            notes('Bass 808', { size: 16, thickness: 4.5 }, [0, 1.5, 29], [3.5, 0.5, 29], [4, 1.5, 34], [6, 2, 32]),
            notes('Rhodes', { size: 9, opacity: 0.6 }, ...run(2, 1.8, [60, 63, 58, 56])),
            notes(
                'Flute Lead',
                { size: 12, opacity: 0.85 },
                [1, 0.5, 77],
                [1.5, 0.5, 80],
                [2.5, 1, 75],
                [5, 0.5, 72],
                [5.5, 1.5, 75]
            ),
            swell('Pad', { size: 12, opacity: 0.5, lines: 3 }, ...arc(2, 5.5)),
            voice(
                'Lead Vocal',
                { seed: 23, size: 22 },
                [0.1, 1.9, 1],
                [2.2, 3.9, 0.85],
                [4.1, 5.9, 1],
                [6.2, 7.8, 0.8]
            ),
            voice('Ad Lib', { seed: 5, size: 12, opacity: 0.6 }, [1.7, 2.2, 0.8], [3.7, 4.2, 0.8], [7.4, 7.9, 0.9]),
            voice('Hook', { seed: 31, size: 12, opacity: 0.5 }, [4, 7.9, 0.7]),
        ],
    },
    edm: {
        colour: '#0baabd',
        summary: '128 BPM, C minor. Drums, bass, supersaw, pluck, arp and pads.',
        lanes: [
            hit('Kick', every(1), { width: 3 }),
            hit('Clap', [1, 3, 5, 7], { opacity: 0.8 }),
            hit('Hat', every(1, 0.5), { opacity: 0.6 }),
            hit('Ride / Cymbal', every(0.25), { opacity: 0.35, width: 1.4 }),
            notes('Bass', { size: 5, thickness: 4 }, ...run(1, 0.5, [36], 0.5)),
            notes('Supersaw Lead', { size: 14, thickness: 3 }, [0, 1, 72], [2, 1, 75], [4, 1, 74], [6, 2, 72]),
            notes('Pluck', { size: 11, opacity: 0.7, thickness: 1.8 }, ...run(0.75, 0.4, [60, 67, 63, 70])),
            notes(
                'Arp',
                { size: 16, opacity: 0.85, thickness: 1.6 },
                ...run(0.25, 0.22, [60, 63, 67, 72, 75, 72, 67, 63])
            ),
            { kind: 'pump', track: 'Wide Pad', size: 22 },
            swell('Atmos', { size: 10, opacity: 0.45, lines: 2, ripple: 0.3 }, [0, 0.5], [8, 0.55]),
        ],
    },
    'rock-band': {
        colour: '#a23440',
        summary: '120 BPM, E minor. Miked drums, bass, three guitars and vocals.',
        lanes: [
            hit('Kick', [0, 0.75, 2, 4, 4.75, 6]),
            hit('Snare', [1, 3, 5, 7]),
            hit('Hat', every(1), { opacity: 0.6 }),
            hit('OH L', every(2), { opacity: 0.4 }),
            hit('OH R', every(2), { opacity: 0.4 }),
            hit('Tom', [3.5, 3.75, 7.5, 7.75], { opacity: 0.7 }),
            notes('Bass', { size: 10, thickness: 3 }, ...run(1, 1, [40, 40, 40, 40, 45, 45, 43, 43])),
            voice('Rhythm Gtr L', { seed: 3, size: 21 }, [0, 1.9, 1], [2, 3.9, 1], [4, 5.9, 1], [6, 7.9, 1]),
            voice(
                'Rhythm Gtr R',
                { seed: 9, size: 21, opacity: 0.75 },
                [0, 1.9, 1],
                [2, 3.9, 1],
                [4, 5.9, 1],
                [6, 7.9, 1]
            ),
            voice('Lead Gtr', { seed: 17, size: 13, opacity: 0.6 }, [4, 7.9, 0.8]),
            voice('Lead Vocal', { seed: 41, size: 15 }, [0.4, 1.8, 0.7], [2.4, 3.8, 0.9], [4.4, 5.8, 0.8]),
            voice('Backup L', { seed: 43, size: 9, opacity: 0.5 }, [2.4, 3.8, 0.7]),
            voice('Backup R', { seed: 47, size: 9, opacity: 0.5 }, [2.4, 3.8, 0.7]),
        ],
    },
    lofi: {
        colour: '#838202',
        summary: '80 BPM, D Dorian. Swung drums, sub bass, Rhodes and tape hiss.',
        lanes: [
            hit('Lo-fi Kick', [0, 2.33, 4, 6.5]),
            hit('Snare (muffled)', [1.08, 3.08, 5.08, 7.08]),
            hit('Hat (tight)', every(1, 0.58), { opacity: 0.6 }),
            { kind: 'scatter', track: 'Vinyl Crackle', size: 7, seed: 77 },
            notes('Bass', { thickness: 4 }, ...run(2, 2, [38, 43, 41, 36])),
            notes(
                'Rhodes',
                { size: 24, opacity: 0.9, thickness: 2.2 },
                ...stack(run(2, 2, [62, 65, 69, 67]), [0, 4, 9])
            ),
            notes(
                'Sampler Pluck',
                { size: 9, opacity: 0.8 },
                [1.5, 0.4, 74],
                [2.75, 0.4, 72],
                [5.5, 0.4, 77],
                [6.75, 0.4, 74]
            ),
            swell('Pad', { size: 16, opacity: 0.6, lines: 3 }, ...arc(2.5, 5.5)),
            { kind: 'grain', track: 'Tape Hiss', size: 9, seed: 12, step: 2.2, least: 0.6, spread: 2.2, opacity: 0.5 },
            swell('Wobble Pad', { size: 14, opacity: 0.7, lines: 3, ripple: 0.42 }, [0, 0.5], [8, 0.5]),
        ],
    },
    cinematic: {
        colour: '#5455a5',
        summary: '90 BPM, D minor. Strings, brass, winds, keys and percussion.',
        lanes: [
            swell('Strings High', { size: 24 }, [0, 0.08], [5.2, 1], [6.4, 0.9], [8, 0.15]),
            swell('Strings Mid', { size: 18, opacity: 0.85 }, [0, 0.1], [4.4, 0.8], [6, 1], [8, 0.2]),
            swell('Strings Low', { size: 16, opacity: 0.7, lines: 3 }, [0, 0.3], [3, 0.6], [6, 1], [8, 0.3]),
            swell('Cello', { size: 13, opacity: 0.7, lines: 3 }, [0, 0.2], [2, 0.7], [4, 0.4], [6, 0.95], [8, 0.2]),
            notes('Brass Lead', { size: 9, thickness: 3 }, [4, 1, 62], [5, 0.5, 65], [5.5, 1.5, 69]),
            notes('French Horn', { size: 6, opacity: 0.8, thickness: 3 }, [4, 2, 50], [6, 1.6, 53]),
            notes('Flute', { size: 10, opacity: 0.85 }, [1, 0.5, 74], [1.5, 0.5, 77], [2, 1, 81]),
            notes('Clarinet', { size: 8, opacity: 0.6 }, [5, 0.5, 77], [5.5, 0.5, 74], [6, 2, 69]),
            notes('Keys', { size: 9, opacity: 0.55 }, [0, 0.9, 62], [1, 0.9, 69], [2, 0.9, 65], [3, 0.9, 72]),
            hit('Cinematic Kick', [0, 4, 6], { width: 3.4 }),
            hit('Snare', [3.5, 5.5], { opacity: 0.6 }),
            hit('Cymbal', [6], { opacity: 0.6, width: 14 }),
            hit('Timpani', [3, 3.25, 3.5, 3.75, 6, 7], { opacity: 0.8 }),
        ],
    },
    'string-orchestra': {
        colour: '#df7549',
        summary: '96 BPM. Five Levain string sections, one hall reverb.',
        lanes: [
            swell('Violins I', { size: 22, lines: 5 }, [0, 0.1], [2.2, 0.95], [3.6, 0.55], [5.8, 1], [8, 0.12]),
            swell(
                'Violins II',
                { size: 21, opacity: 0.9, lines: 5 },
                [0, 0.1],
                [2.8, 0.8],
                [4.2, 0.5],
                [6.2, 0.95],
                [8, 0.15]
            ),
            swell('Violas', { opacity: 0.8, lines: 5 }, [0, 0.2], [3, 0.7], [5, 0.9], [8, 0.2]),
            swell('Cellos', { opacity: 0.7, lines: 5 }, [0, 0.25], [2.4, 0.85], [6, 0.8], [8, 0.25]),
            swell('Double Basses', { size: 19, opacity: 0.6, lines: 5 }, [0, 0.4], [4, 0.8], [8, 0.4]),
        ],
    },
    podcast: {
        colour: '#a08d72',
        summary: 'Host and two guests. Music ducks under the voice.',
        lanes: [
            voice('Host Mic', { seed: 101, size: 30 }, [0.15, 1.5, 0.8], [1.7, 2.5, 1], [4.9, 5.8, 0.9], [6, 7.8, 1]),
            voice('Guest 1 Mic', { seed: 103, size: 28, opacity: 0.8 }, [2.6, 3.4, 0.9], [3.5, 4.7, 1]),
            voice(
                'Guest 2 Mic',
                { seed: 107, size: 24, opacity: 0.6 },
                [4.1, 4.8, 0.6],
                [5.8, 6.4, 0.8],
                [7.3, 7.9, 0.7]
            ),
            swell('Intro Music', { size: 13, opacity: 0.9, lines: 3 }, [0, 0.95], [0.5, 0.95], [1.3, 0], [8, 0]),
            swell('Outro Music', { size: 13, opacity: 0.9, lines: 3 }, [0, 0], [6.6, 0], [7.6, 0.95], [8, 0.95]),
            hit('Sting', [2.52, 4.85], { opacity: 0.7, width: 6 }),
            hit('Transitions', [1.6, 5.9], { opacity: 0.45, width: 10 }),
        ],
    },
    'singer-songwriter': {
        colour: '#68a87a',
        summary: '90 BPM, G major. Two voices, acoustic guitar, keys and bass.',
        lanes: [
            voice('Lead Vocal', { seed: 211, size: 28 }, [0.3, 1.9, 0.8], [2.1, 3.8, 1], [4.3, 5.7, 0.8], [6, 7.9, 1]),
            voice('Harmony Vocal', { seed: 223, size: 18, opacity: 0.55 }, [2.1, 3.8, 0.8], [6, 7.9, 0.9]),
            notes('Acoustic Gtr', { size: 30, opacity: 0.95, thickness: 2.2 }, ...ARPEGGIO, [7, 1, 60]),
            notes('Keys', { size: 12, opacity: 0.65 }, ...run(2, 1.9, [55, 59, 53, 57])),
            notes('Bass', { size: 8, thickness: 4 }, ...run(2, 1.8, [43, 43, 41, 41])),
        ],
    },
    ambient: {
        colour: '#427ebb',
        summary: '60 BPM, C Lydian. Drones, pads, bells, keys and tape hiss.',
        lanes: [
            swell('Sub Drone', { size: 17, opacity: 0.8, ripple: 0.24 }, [0, 0.7], [4, 0.55], [8, 0.7]),
            swell('Mid Drone', { size: 17, opacity: 0.7, ripple: 0.28, phase: 1.4 }, [0, 0.5], [4, 0.65], [8, 0.5]),
            swell('Air', { size: 13, opacity: 0.5, lines: 3, ripple: 0.36, phase: 2.8 }, [0, 0.6], [8, 0.6]),
            swell('Warm Pad', { size: 24, opacity: 0.95, lines: 5, ripple: 0.05 }, ...arc(3, 5, 0.2)),
            swell('Shimmer Pad', { size: 18, opacity: 0.7 }, [0, 0.15], [5, 0.6], [7, 0.95], [8, 0.6]),
            notes('Bell', { size: 15, thickness: 2.6 }, ...run(2, 0.35, [79, 83, 86, 81])),
            notes('Keys', { size: 7, opacity: 0.65 }, [1, 1.4, 67], [3.5, 1.4, 71], [6.4, 1.2, 69]),
            hit('Granular', [0.7, 0.9, 1.2, 2.6, 2.7, 3.1, 4.6, 4.9, 5, 6.8, 7, 7.3], { opacity: 0.5, width: 1.6 }),
            { kind: 'grain', track: 'Tape Hiss', size: 6, seed: 29, step: 2.4, least: 0.5, spread: 1.5, opacity: 0.45 },
        ],
    },
};
