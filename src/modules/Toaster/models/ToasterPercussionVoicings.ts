import { createDefaultPad, TOASTER_PAD_COUNT, type PadState } from './ToasterKit';

export type PercussionVoicing = Pick<PadState, 'name' | 'engineType'> &
    Partial<
        Pick<
            PadState,
            'tune' | 'decay' | 'tone' | 'volume' | 'pan' | 'filterCutoff' | 'sendReverb' | 'sendDelay' | 'engineParams'
        >
    >;

export type PercussionPair = readonly [PercussionVoicing, PercussionVoicing];

export function createAuthoredPercussionPad(index: number, voicing: PercussionVoicing): PadState {
    return { ...createDefaultPad(index), ...voicing, engineParams: structuredClone(voicing.engineParams ?? {}) };
}

// A short block and longer bell give the starter kit contrasting pitched accents.
const STARTER_PAIR: PercussionPair = [
    {
        name: 'FM Block',
        engineType: 'fm-perc',
        tune: 1,
        decay: 0.006,
        tone: 0.19,
        volume: 0.3,
        filterCutoff: 6700,
        engineParams: { base_freq: 1010, mod_ratio: 2.07 },
    },
    {
        name: 'FM Bell',
        engineType: 'fm-perc',
        tune: 7,
        decay: 0.15,
        tone: 0.25,
        volume: 0.52,
        engineParams: { base_freq: 380, mod_ratio: 2.72 },
    },
];

export function createAuthoredPercussionPair(pair: PercussionPair = STARTER_PAIR): [PadState, PadState] {
    return [
        createAuthoredPercussionPad(TOASTER_PAD_COUNT - 2, pair[0]),
        createAuthoredPercussionPad(TOASTER_PAD_COUNT - 1, pair[1]),
    ];
}
