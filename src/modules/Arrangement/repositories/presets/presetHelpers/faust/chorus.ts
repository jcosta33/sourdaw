import { type DevicePreset } from '../../../../models/SoundPreset';

export function chorus(name: string, params: Record<string, number>): DevicePreset {
    return {
        type: 'builtin-chorus', // Keeping builtin until Faust Chorus is added
        name,
        parameterValues: {
            'chorus-rate': 1.5,
            'chorus-depth': 7,
            'chorus-feedback': 0.2,
            'chorus-mix': 0.5,
            ...params,
        },
    };
}
