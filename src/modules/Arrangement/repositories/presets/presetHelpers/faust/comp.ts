import { type DevicePreset } from '../../../../models/SoundPreset';

export function comp(name: string, params: Record<string, number>): DevicePreset {
    return {
        type: 'faust-1176-compressor',
        name,
        parameterValues: {
            threshold: -20,
            ratio: 4,
            attack: 0.01, // Faust 1176 uses seconds
            release: 0.1, // Faust 1176 uses seconds
            ...params,
        },
    };
}
