import { createDefaultPad, type PadState } from '../models/ToasterKit';

export const ACOUSTIC_LOFI_PADS = {
    crustyLofi: [
        {
            ...createDefaultPad(0),
            name: 'Dusty Kick',
            engineType: 'kick-analog',
            decay: 0.075,
            drive: 0.14,
            tone: 0.3,
            volume: 0.44,
        },
        { ...createDefaultPad(1), name: 'Soft Snare', engineType: 'snare-analog', tone: 0.4, volume: 0.72 },
    ],
    sourdoughAcoustic: [
        {
            ...createDefaultPad(0),
            name: 'Kick',
            engineType: 'kick-analog',
            decay: 0.085,
            tone: 0.47,
            volume: 0.68,
            engineParams: { base_freq: 61, pitch_amount: 0.17, pitch_decay: 0.017 },
        },
        {
            ...createDefaultPad(1),
            name: 'Snare',
            engineType: 'snare-analog',
            tune: -1,
            decay: 0.12,
            tone: 0.46,
            volume: 0.7,
            engineParams: { snappy: 0.78, noise_color: 0.39 },
        },
        {
            ...createDefaultPad(2),
            name: 'CH',
            engineType: 'hihat-fm-closed',
            chokeGroup: 1,
            tune: 4,
            tone: 0.57,
            decay: 0.035,
            volume: 0.66,
        },
        {
            ...createDefaultPad(3),
            name: 'OH',
            engineType: 'hihat-fm-open',
            chokeGroup: 1,
            tune: 3,
            tone: 0.61,
            decay: 0.36,
            volume: 0.56,
        },
    ],
    jazzCrouton: {
        kick: {
            ...createDefaultPad(0),
            name: 'Kick',
            engineType: 'kick-analog',
            decay: 0.035,
            tone: 0.28,
            volume: 0.5,
            engineParams: { base_freq: 72, pitch_amount: 0.085, pitch_decay: 0.012 },
        },
        hats: [
            {
                ...createDefaultPad(2),
                name: 'CH',
                engineType: 'hihat-fm-closed',
                chokeGroup: 1,
                tune: -1,
                tone: 0.38,
                decay: 0.018,
                volume: 0.46,
            },
            {
                ...createDefaultPad(3),
                name: 'OH',
                engineType: 'hihat-fm-open',
                chokeGroup: 1,
                tune: -1,
                tone: 0.43,
                decay: 0.31,
                volume: 0.4,
            },
        ],
    },
} satisfies {
    crustyLofi: readonly PadState[];
    sourdoughAcoustic: readonly PadState[];
    jazzCrouton: { kick: PadState; hats: readonly PadState[] };
};
