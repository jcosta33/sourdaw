import { type AudioGraphClipFade, type AudioGraphFadeInterval } from '../../models/AudioGraphBackend';

export type NativeGraphWireLegacyFade = Readonly<{
    fadeIn?: Readonly<{ reachesFullAt?: number }>;
    fadeOut?: Readonly<{ beginsAt?: number }>;
    microFadeSeconds: number;
}>;

export type NativeGraphWireFadeInterval = Readonly<{
    startTime: number;
    endTime: number;
    startGain: number;
    endGain: number;
}>;

export type NativeGraphWireClipFade =
    | NativeGraphWireLegacyFade
    | Readonly<{
          fractionalIntervals: Readonly<{
              legacy: NativeGraphWireLegacyFade;
              fadeIn?: NativeGraphWireFadeInterval;
              fadeOut?: NativeGraphWireFadeInterval;
          }>;
      }>;

function serializeFadeInterval(interval: AudioGraphFadeInterval): NativeGraphWireFadeInterval {
    return {
        startTime: interval.startTime,
        endTime: interval.endTime,
        startGain: interval.startGain,
        endGain: interval.endGain,
    };
}

export function serializeFade(fade: AudioGraphClipFade): NativeGraphWireClipFade {
    let legacy: NativeGraphWireLegacyFade = { microFadeSeconds: fade.microFadeSeconds };
    if (fade.fadeIn) {
        legacy = {
            ...legacy,
            fadeIn: fade.fadeIn.reachesFullAt !== undefined ? { reachesFullAt: fade.fadeIn.reachesFullAt } : {},
        };
    }
    if (fade.fadeOut) {
        legacy = {
            ...legacy,
            fadeOut: fade.fadeOut.beginsAt !== undefined ? { beginsAt: fade.fadeOut.beginsAt } : {},
        };
    }
    if (fade.fractionalIntervals === undefined) {
        return legacy;
    }
    const { fadeIn, fadeOut } = fade.fractionalIntervals;
    let fractionalIntervals: {
        legacy: NativeGraphWireLegacyFade;
        fadeIn?: NativeGraphWireFadeInterval;
        fadeOut?: NativeGraphWireFadeInterval;
    } = { legacy };
    if (fadeIn !== undefined) {
        fractionalIntervals = { ...fractionalIntervals, fadeIn: serializeFadeInterval(fadeIn) };
    }
    if (fadeOut !== undefined) {
        fractionalIntervals = { ...fractionalIntervals, fadeOut: serializeFadeInterval(fadeOut) };
    }
    return { fractionalIntervals };
}
