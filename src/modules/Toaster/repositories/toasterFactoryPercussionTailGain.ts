import type { ToasterKit } from '../models/ToasterKit';

export const DEFAULT_TOASTER_TAIL_GAIN = 0.5;

/** Keep factory tail pairs balanced when they sound with the core accent. */
export function withFactoryPercussionTailGain(kit: ToasterKit, gain: number): ToasterKit {
    if (gain === 1) {
        return kit;
    }
    return {
        ...kit,
        pads: kit.pads.map((pad, index) =>
            index === 14 || index === 15 ? { ...pad, volume: pad.volume * gain } : pad
        ),
    };
}
