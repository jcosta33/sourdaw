import {
    BALANCED_TOASTER_VOICES,
    type ToasterKit,
    createDefaultKit,
    with808ResonatorTuning,
    withAuthoredDefaultPadVoicing,
} from '../models/ToasterKit';

import { DEFAULT_TOASTER_TAIL_GAIN, withFactoryPercussionTailGain } from './toasterFactoryPercussionTailGain';

// Overlap sweeps at 44.1, 48 and 96 kHz set pair gains while preserving their balance.
const FACTORY_ACCENT_GAINS: Record<string, number> = {
    init: DEFAULT_TOASTER_TAIL_GAIN,
    '808-classic': 0.5,
    '909-punchy': 0.5,
    reggaeton: 0.5,
    'cinematic-perc': 0.5,
    afrobeat: 0.5,
    'glitch-bread': 0.5,
    'latin-bread': 0.5,
};

export function createToasterFactoryKit(id: string, name: string, overrides: Partial<ToasterKit>): ToasterKit {
    const defaults = createDefaultKit();
    const authored = with808ResonatorTuning({
        ...defaults,
        name,
        ...overrides,
        circuitCrunch: true,
        modalVoicing: 'named',
        voiceCalibration: BALANCED_TOASTER_VOICES,
        percussionShaping: true,
        pads: overrides.pads ?? defaults.pads.map(withAuthoredDefaultPadVoicing),
    });
    return withFactoryPercussionTailGain(authored, FACTORY_ACCENT_GAINS[id] ?? 1);
}
