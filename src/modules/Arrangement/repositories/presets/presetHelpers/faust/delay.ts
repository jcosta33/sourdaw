import { type DevicePreset } from '../../../../models/SoundPreset';

export function delay(name: string, params: Record<string, number>): DevicePreset {
    return {
        type: 'faust-tape-delay',
        name,
        // `params` must use the real Tape Delay param ids — delay (s),
        // feedback (0-0.95), dry_wet (0-1). `delay` is seconds, not
        // milliseconds.
        parameterValues: { delay: 0.25, feedback: 0.4, dry_wet: 0.3, ...params },
    };
}
