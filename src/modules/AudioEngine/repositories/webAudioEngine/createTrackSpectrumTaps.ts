import { logger } from '#/infra/logger/appLogger';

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

function disconnectTap(source: AnalyserNode, analyser: AnalyserNode): void {
    try {
        source.disconnect(analyser);
    } catch (error) {
        logger.warn(`Could not disconnect track spectrum tap: ${String(error)}`);
    }
    try {
        analyser.disconnect();
    } catch (error) {
        logger.warn(`Could not disconnect track spectrum tap: ${String(error)}`);
    }
}

function connectTap(source: AnalyserNode, analyser: AnalyserNode, sink: GainNode): void {
    try {
        source.connect(analyser);
        analyser.connect(sink);
    } catch (error) {
        disconnectTap(source, analyser);
        throw error;
    }
}

function contextsMatch(context: AudioContext, source: AnalyserNode, sink: GainNode | null): boolean {
    if (sink === null) {
        return true;
    }
    return source.context === context && sink.context === context;
}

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
        disconnectTap(entry.source, entry.analyser);
    }

    function get(trackId: string): AnalyserNode | null {
        const strip = getTrackStrip(trackId);
        if (!strip) {
            remove(trackId);
            return null;
        }

        const context = lifecycle.context();
        const sink = lifecycle.isFallback() ? null : lifecycle.master().stereoTapSink;
        if (!contextsMatch(context, strip.analyserNode, sink)) {
            remove(trackId);
            return null;
        }

        const existing = taps.get(trackId);
        if (existing) {
            if (existing.source === strip.analyserNode && existing.context === context) {
                return existing.analyser;
            }
            remove(trackId);
        }

        const analyser = createSpectrumAnalyser(context);
        if (sink) {
            connectTap(strip.analyserNode, analyser, sink);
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
