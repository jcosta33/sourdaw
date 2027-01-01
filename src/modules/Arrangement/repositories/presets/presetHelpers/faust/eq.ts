import { type DevicePreset } from '../../../../models/SoundPreset';

export function eq(name: string, params: Record<string, number>): DevicePreset {
    return {
        type: 'faust-pro-parametric-eq',
        name,
        parameterValues: {
            lf_gain: 0,
            lf_freq: 100,
            mf_gain: 0,
            mf_freq: 1000,
            mf_q: 1,
            hf_gain: 0,
            hf_freq: 8000,
            ...params,
        },
    };
}
