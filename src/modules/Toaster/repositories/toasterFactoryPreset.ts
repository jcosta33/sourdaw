import {
    BALANCED_TOASTER_VOICES,
    type ToasterKit,
    createDefaultKit,
    with808ResonatorTuning,
    withAuthoredDefaultPadVoicing,
} from '../models/ToasterKit';

import { DEFAULT_TOASTER_TAIL_GAIN, withFactoryPercussionTailGain } from './toasterFactoryPercussionTailGain';

const FACTORY_ACCENT_GAINS: Record<string, number> = {
    init: DEFAULT_TOASTER_TAIL_GAIN,
    '808-classic': 0.5,
    '909-punchy': 0.5,
    'trap-heavy': 0.85,
    'lofi-crust': 0.75,
    'house-classic': 0.5,
    industrial: 0.65,
    'ambient-perc': 0.5,
    reggaeton: 0.5,
    'acoustic-bread': 0.65,
    'edm-festival': 0.65,
    'jazz-brush': 0.75,
    'cinematic-perc': 0.5,
    'garage-2step': 0.3,
    afrobeat: 0.4,
    'glitch-bread': 0.5,
    'latin-bread': 0.65,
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
