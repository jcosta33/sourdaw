import { describe, expect, it, vi } from 'vitest';

import type { TrackChannelStrip } from '../../../models/AudioEngineState';
import { createTrackSpectrumTaps, type TrackSpectrumTapsPorts } from '../createTrackSpectrumTaps';

type RecordedAnalyser = {
    name: string;
    fftSize: number;
    smoothingTimeConstant: number;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

function createFakeContext(label: string) {
    let created = 0;
    const analysers: RecordedAnalyser[] = [];
    const context = {
        label,
        createAnalyser: () => {
            const node: RecordedAnalyser = {
                name: `${label}-analyser${created++}`,
                fftSize: 2048,
                smoothingTimeConstant: 0,
                connect: vi.fn(),
                disconnect: vi.fn(),
            };
            analysers.push(node);
            return node;
        },
    };
    return { context: context as unknown as AudioContext, analysers };
}

function createFakeSource(label: string) {
    return {
        label,
        connect: vi.fn(),
        disconnect: vi.fn(),
    } as unknown as AnalyserNode;
}

function createHarness(options: { fallback?: boolean } = {}) {
    let currentContext = createFakeContext('ctx1');
    let fallback = options.fallback ?? false;
    const stereoTapSink = { name: 'stereoTapSink' } as unknown as GainNode;
    const strips = new Map<string, TrackChannelStrip>();

    const lifecycle: TrackSpectrumTapsPorts['lifecycle'] = {
        context: () => currentContext.context,
        master: () => ({ stereoTapSink }) as ReturnType<TrackSpectrumTapsPorts['lifecycle']['master']>,
        isFallback: () => fallback,
    };

    const taps = createTrackSpectrumTaps({
        lifecycle,
        getTrackStrip: (trackId) => strips.get(trackId),
    });

    const addStrip = (trackId: string, source = createFakeSource(`${trackId}-source`)) => {
        strips.set(trackId, { trackId, analyserNode: source } as unknown as TrackChannelStrip);
        return source;
    };

    return {
        taps,
        strips,
        stereoTapSink,
        addStrip,
        getContext: () => currentContext,
        setContext: (next: ReturnType<typeof createFakeContext>) => {
            currentContext = next;
        },
        setFallback: (value: boolean) => {
            fallback = value;
        },
    };
}

describe('createTrackSpectrumTaps', () => {
    it('lazily creates a 4096-point smoothed tap wired source -> analyser -> stereoTapSink and reuses it', () => {
        const harness = createHarness();
        const source = harness.addStrip('t1');

        const first = harness.taps.get('t1');
        const second = harness.taps.get('t1');

        expect(first).not.toBeNull();
        expect(second).toBe(first);
        expect(first?.fftSize).toBe(4096);
        expect(first?.smoothingTimeConstant).toBe(0.8);
        expect(harness.getContext().analysers).toHaveLength(1);
        expect(source.connect).toHaveBeenCalledExactlyOnceWith(first);
        expect(first?.connect).toHaveBeenCalledExactlyOnceWith(harness.stereoTapSink);
    });

    it('returns null and removes a stale tap when the strip disappears', () => {
        const harness = createHarness();
        const source = harness.addStrip('t1');
        const tap = harness.taps.get('t1')!;

        harness.strips.delete('t1');
        const after = harness.taps.get('t1');

        expect(after).toBeNull();
        expect(source.disconnect).toHaveBeenCalledExactlyOnceWith(tap);
        expect(tap.disconnect).toHaveBeenCalledExactlyOnceWith();
    });

    it('replaces a tap with targeted disconnect when the strip analyser node changes', () => {
        const harness = createHarness();
        const firstSource = harness.addStrip('t1');
        const firstTap = harness.taps.get('t1')!;

        const secondSource = createFakeSource('t1-source-2');
        harness.addStrip('t1', secondSource);
        const secondTap = harness.taps.get('t1')!;

        expect(secondTap).not.toBe(firstTap);
        expect(firstSource.disconnect).toHaveBeenCalledExactlyOnceWith(firstTap);
        expect(firstTap.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(secondSource.connect).toHaveBeenCalledExactlyOnceWith(secondTap);
        expect(secondTap.connect).toHaveBeenCalledExactlyOnceWith(harness.stereoTapSink);
    });

    it('replaces a tap when the AudioContext changes', () => {
        const harness = createHarness();
        const source = harness.addStrip('t1');
        const firstTap = harness.taps.get('t1')!;

        const nextContext = createFakeContext('ctx2');
        harness.setContext(nextContext);
        const secondTap = harness.taps.get('t1')!;

        expect(secondTap).not.toBe(firstTap);
        expect(source.disconnect).toHaveBeenCalledExactlyOnceWith(firstTap);
        expect(firstTap.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(nextContext.analysers).toHaveLength(1);
    });

    it('clears all tracked taps on remove() and clear() using targeted disconnects', () => {
        const harness = createHarness();
        const source1 = harness.addStrip('t1');
        const source2 = harness.addStrip('t2');
        const tap1 = harness.taps.get('t1')!;
        const tap2 = harness.taps.get('t2')!;

        harness.taps.remove('t1');
        expect(source1.disconnect).toHaveBeenCalledExactlyOnceWith(tap1);
        expect(tap1.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(source2.disconnect).not.toHaveBeenCalled();

        harness.taps.clear();
        expect(source2.disconnect).toHaveBeenCalledExactlyOnceWith(tap2);
        expect(tap2.disconnect).toHaveBeenCalledExactlyOnceWith();
    });

    it('creates an unwired tap in fallback mode', () => {
        const harness = createHarness({ fallback: true });
        const source = harness.addStrip('t1');

        const tap = harness.taps.get('t1');

        expect(tap).not.toBeNull();
        expect(tap?.fftSize).toBe(4096);
        expect(tap?.smoothingTimeConstant).toBe(0.8);
        expect(source.connect).not.toHaveBeenCalled();
        expect(tap?.connect).not.toHaveBeenCalled();
    });
});
