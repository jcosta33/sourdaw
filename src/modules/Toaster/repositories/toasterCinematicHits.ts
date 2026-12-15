import { type PadState, createDefaultPad } from '../models/ToasterKit';

export function createCinematicHits(): [PadState, PadState, PadState] {
    return [
        {
            ...createDefaultPad(1),
            name: 'Taiko',
            engineType: 'tom',
            decay: 0.7,
            tone: 0.7,
            volume: 0.2,
            sendReverb: 0.4,
            engineParams: { base_freq: 300, pitch_amount: 0.2, pitch_decay: 0.03, noise_level: 0.6 },
        },
        {
            ...createDefaultPad(3),
            name: 'Impact',
            engineType: 'fm-perc',
            decay: 0.5,
            tone: 0.75,
            volume: 0.22,
            sendReverb: 0.6,
            engineParams: { base_freq: 300, mod_ratio: 3.1, feedback: 0.3 },
        },
        {
            ...createDefaultPad(4),
            name: 'Snap',
            engineType: 'fm-perc',
            decay: 0,
            tone: 1,
            volume: 0.2,
            sendReverb: 0.3,
            engineParams: { base_freq: 900, mod_ratio: 5, feedback: 0.5 },
        },
    ];
}
