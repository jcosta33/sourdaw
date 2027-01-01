import { type DevicePreset } from '../../../../models/SoundPreset';

export function distortion(name: string, params: Record<string, number>): DevicePreset {
    return {
        type: 'builtin-distortion', // Keeping builtin until Faust distortion is added
        name,
        parameterValues: { 'dist-drive': 20, 'dist-tone': 4000, 'dist-output': 0, 'dist-mix': 0.5, ...params },
    };
}
