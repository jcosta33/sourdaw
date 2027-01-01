import { type DevicePreset } from '../../../../models/SoundPreset';

export function faust(moduleId: string, name: string, params: Record<string, number>): DevicePreset {
    return { type: moduleId, name, parameterValues: params };
}
