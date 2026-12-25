import { createSpectrumAnalyser } from './createSpectrumAnalyser';

import type { TrackChannelStrip } from '../../models/AudioEngineState';
import type { EngineLifecycle } from './createEngineLifecycle';

type SpectrumTapEntry = Readonly<{
    source: AnalyserNode;
    context: AudioContext;
    analyser: AnalyserNode;
}>;

export type TrackSpectrumTaps = Readonly<{
    get(trackId: string): AnalyserNode | null;
    remove(trackId: string): void;
    clear(): void;
}>;

export type TrackSpectrumTapsPorts = Readonly<{
    lifecycle: Pick<EngineLifecycle, 'context' | 'master' | 'isFallback'>;
    getTrackStrip: (trackId: string) => TrackChannelStrip | undefined;
}>;

/**
 * Lazily attaches one high-resolution spectrum analyser per viewed track,
 * keeping each track's own 256-point meter analyser untouched.
 */
export function createTrackSpectrumTaps({ lifecycle, getTrackStrip }: TrackSpectrumTapsPorts): TrackSpectrumTaps {
    const taps = new Map<string, SpectrumTapEntry>();

    function remove(trackId: string): void {
        const entry = taps.get(trackId);
        if (!entry) {
            return;
        }
        taps.delete(trackId);
        try {
            entry.source.disconnect(entry.analyser);
        } catch {
            // already disconnected
        }
        try {
            entry.analyser.disconnect();
        } catch {
            // already disconnected
        }
    }

    function get(trackId: string): AnalyserNode | null {
        const strip = getTrackStrip(trackId);
        if (!strip) {
            remove(trackId);
            return null;
        }

        const context = lifecycle.context();
        const fallback = lifecycle.isFallback();
        const sink = fallback ? null : lifecycle.master().stereoTapSink;
        if (!fallback && (strip.analyserNode.context !== context || sink?.context !== context)) {
            remove(trackId);
            return null;
        }

        const existing = taps.get(trackId);
        if (existing && existing.source === strip.analyserNode && existing.context === context) {
            return existing.analyser;
        }
        if (existing) {
            remove(trackId);
        }

        const analyser = createSpectrumAnalyser(context);
        if (sink) {
            try {
                strip.analyserNode.connect(analyser);
                analyser.connect(sink);
            } catch (error) {
                try {
                    strip.analyserNode.disconnect(analyser);
                } catch {
                    // never connected or already disconnected
                }
                try {
                    analyser.disconnect();
                } catch {
                    // never connected or already disconnected
                }
                throw error;
            }
        }
        taps.set(trackId, { source: strip.analyserNode, context, analyser });
        return analyser;
    }

    function clear(): void {
        for (const trackId of Array.from(taps.keys())) {
            remove(trackId);
        }
    }

    return { get, remove, clear };
}
