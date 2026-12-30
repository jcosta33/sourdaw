import { type DevicePreset } from '../../../../models/SoundPreset';

export function reverb(name: string, params: Record<string, number>): DevicePreset {
    return {
        type: 'faust-zita-rev1-reverb',
        name,
        // `params` must use the real Zita-Rev1 param ids — decay_time (s),
        // damping (Hz), dry_wet (0-1).
        parameterValues: { decay_time: 3, damping: 6000, dry_wet: 0.3, ...params },
    };
}
