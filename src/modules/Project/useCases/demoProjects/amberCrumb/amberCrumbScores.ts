import type { ScoredNote } from './amberCrumbMidiHelpers';

export const HOOK_MELODY: readonly (readonly ScoredNote[])[] = [
    [
        { offset: 0, duration: 1.5, pitch: 69, velocity: 78 },
        { offset: 2, duration: 1.25, pitch: 72, velocity: 74 },
    ],
    [
        { offset: 0.5, duration: 1, pitch: 76, velocity: 80 },
        { offset: 2, duration: 1.4, pitch: 74, velocity: 76 },
        { offset: 3.5, duration: 0.4, pitch: 72, velocity: 68 },
    ],
    [
        { offset: 0, duration: 1.5, pitch: 71, velocity: 78 },
        { offset: 2, duration: 1.5, pitch: 74, velocity: 74 },
    ],
    [
        { offset: 0.5, duration: 1, pitch: 67, velocity: 70 },
        { offset: 2.5, duration: 1.2, pitch: 71, velocity: 76 },
    ],
    [
        { offset: 0, duration: 2, pitch: 67, velocity: 76 },
        { offset: 2.5, duration: 1.2, pitch: 71, velocity: 72 },
    ],
    [
        { offset: 0, duration: 1.5, pitch: 74, velocity: 80 },
        { offset: 2, duration: 1.5, pitch: 71, velocity: 74 },
    ],
    [
        { offset: 0, duration: 1.5, pitch: 64, velocity: 74 },
        { offset: 2, duration: 1.5, pitch: 67, velocity: 78 },
    ],
    [
        { offset: 0.5, duration: 2, pitch: 72, velocity: 82 },
        { offset: 3, duration: 0.8, pitch: 67, velocity: 70 },
    ],
    [
        { offset: 0, duration: 1, pitch: 72, velocity: 84 },
        { offset: 1.5, duration: 1.4, pitch: 76, velocity: 86 },
        { offset: 3.25, duration: 0.55, pitch: 74, velocity: 72 },
    ],
    [
        { offset: 0.5, duration: 2, pitch: 69, velocity: 78 },
        { offset: 3, duration: 0.8, pitch: 72, velocity: 74 },
    ],
    [
        { offset: 0, duration: 2, pitch: 74, velocity: 82 },
        { offset: 2.5, duration: 1.2, pitch: 71, velocity: 76 },
    ],
    [
        { offset: 0, duration: 1.5, pitch: 67, velocity: 74 },
        { offset: 2, duration: 1, pitch: 71, velocity: 78 },
        { offset: 3.5, duration: 0.4, pitch: 74, velocity: 70 },
    ],
];

export const TAPE_REFLECTION: readonly (readonly ScoredNote[])[] = [
    [
        { offset: 0, duration: 3, pitch: 65, velocity: 72 },
        { offset: 3.5, duration: 2, pitch: 69, velocity: 76 },
        { offset: 6, duration: 1.7, pitch: 74, velocity: 70 },
    ],
    [
        { offset: 0.5, duration: 3, pitch: 64, velocity: 74 },
        { offset: 4, duration: 2, pitch: 67, velocity: 70 },
        { offset: 6.5, duration: 1.3, pitch: 72, velocity: 68 },
    ],
    [
        { offset: 0, duration: 3.5, pitch: 62, velocity: 72 },
        { offset: 4, duration: 2, pitch: 65, velocity: 76 },
        { offset: 6.5, duration: 1.3, pitch: 70, velocity: 70 },
    ],
    [
        { offset: 0, duration: 2, pitch: 67, velocity: 74 },
        { offset: 2.5, duration: 2, pitch: 64, velocity: 70 },
        { offset: 5, duration: 2.6, pitch: 73, velocity: 78 },
    ],
];

export const FADE_CADENCE: readonly ScoredNote[] = [
    { offset: 0, duration: 6, pitch: 67, velocity: 70 },
    { offset: 2, duration: 5, pitch: 71, velocity: 64 },
    { offset: 8, duration: 7, pitch: 69, velocity: 72 },
    { offset: 12, duration: 3.5, pitch: 67, velocity: 60 },
    { offset: 16, duration: 15.5, pitch: 62, velocity: 74 },
    { offset: 16.25, duration: 15.2, pitch: 65, velocity: 66 },
    { offset: 16.5, duration: 15, pitch: 69, velocity: 68 },
    { offset: 17, duration: 14.5, pitch: 72, velocity: 62 },
    { offset: 20, duration: 11.5, pitch: 76, velocity: 56 },
];
