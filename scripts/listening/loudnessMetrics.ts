import { measureIntegratedLoudness } from '../../src/utils/audioMetering/measureIntegratedLoudness';
import { measureMaxWindowedLoudness } from '../../src/utils/audioMetering/measureMaxWindowedLoudness';
import { measureTruePeak } from '../../src/utils/audioMetering/measureTruePeak';

import { amplitudeToDb, type Channels } from './dsp';

const MOMENTARY_SECONDS = 0.4;
const SHORT_TERM_SECONDS = 3;
const SERIES_HOP_SECONDS = 1;
const MAX_SERIES_ENTRIES = 2000;

export type ShortTermPoint = { timeSeconds: number; lufs: number | null };

export type LoudnessMetrics = {
    integratedLufs: number | null;
    momentaryMaxLufs: number | null;
    shortTermMaxLufs: number | null;
    truePeakDbtp: number;
    shortTermSeries: ShortTermPoint[];
};

/**
 * Loudness of each 3 s window, 1 s apart. Each point is the ungated loudness of
 * its own slice (a slice exactly one window long has a single window), so it is
 * a time series for plotting and not an EBU gated reading.
 */
export function measureShortTermSeries(channels: Channels, length: number, sampleRate: number): ShortTermPoint[] {
    const windowFrames = Math.round(SHORT_TERM_SECONDS * sampleRate);
    const hopFrames = Math.round(SERIES_HOP_SECONDS * sampleRate);
    const series: ShortTermPoint[] = [];
    for (let start = 0; start + windowFrames <= length && series.length < MAX_SERIES_ENTRIES; start += hopFrames) {
        const slice = channels.map((channel) => channel.subarray(start, start + windowFrames));
        series.push({
            timeSeconds: start / sampleRate,
            lufs: measureMaxWindowedLoudness({
                channels: slice,
                length: windowFrames,
                sampleRate,
                windowSeconds: SHORT_TERM_SECONDS,
            }),
        });
    }
    return series;
}

export function measureLoudnessMetrics(channels: Channels, length: number, sampleRate: number): LoudnessMetrics {
    return {
        integratedLufs: measureIntegratedLoudness({ channels, length, sampleRate }),
        momentaryMaxLufs: measureMaxWindowedLoudness({
            channels,
            length,
            sampleRate,
            windowSeconds: MOMENTARY_SECONDS,
        }),
        shortTermMaxLufs: measureMaxWindowedLoudness({
            channels,
            length,
            sampleRate,
            windowSeconds: SHORT_TERM_SECONDS,
        }),
        // measureTruePeak returns a linear absolute peak.
        truePeakDbtp: amplitudeToDb(measureTruePeak({ channels, length })),
        shortTermSeries: measureShortTermSeries(channels, length, sampleRate),
    };
}
