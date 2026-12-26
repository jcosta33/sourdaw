import { describe, expect, it, vi } from 'vitest';

import { createTrackSpectrumTaps, type TrackSpectrumTapsPorts } from '../createTrackSpectrumTaps';

import type { TrackChannelStrip } from '../../../models/AudioEngineState';

type RecordedAnalyser = {
    name: string;
    context: AudioContext;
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
                context: context as unknown as AudioContext,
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

function createFakeSource(label: string, context: AudioContext) {
    return {
        label,
        context,
        connect: vi.fn(),
        disconnect: vi.fn(),
    } as unknown as AnalyserNode;
}

function createFakeSink(label: string, context: AudioContext) {
    return {
        name: label,
        context,
    } as unknown as GainNode;
}

function createHarness(options: { fallback?: boolean } = {}) {
    let currentContext = createFakeContext('ctx1');
    let fallback = options.fallback ?? false;
    let stereoTapSink = createFakeSink('sink-ctx1', currentContext.context);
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

    const addStrip = (trackId: string, source = createFakeSource(`${trackId}-source`, currentContext.context)) => {
        strips.set(trackId, { trackId, analyserNode: source } as unknown as TrackChannelStrip);
        return source;
    };

    return {
        taps,
        strips,
        addStrip,
        getContext: () => currentContext,
        getSink: () => stereoTapSink,
        setContext: (next: ReturnType<typeof createFakeContext>) => {
            currentContext = next;
        },
        setSink: (next: GainNode) => {
            stereoTapSink = next;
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
        expect(first?.connect).toHaveBeenCalledExactlyOnceWith(harness.getSink());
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

        const secondSource = createFakeSource('t1-source-2', harness.getContext().context);
        harness.addStrip('t1', secondSource);
        const secondTap = harness.taps.get('t1')!;

        expect(secondTap).not.toBe(firstTap);
        expect(firstSource.disconnect).toHaveBeenCalledExactlyOnceWith(firstTap);
        expect(firstTap.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(secondSource.connect).toHaveBeenCalledExactlyOnceWith(secondTap);
        expect(secondTap.connect).toHaveBeenCalledExactlyOnceWith(harness.getSink());
    });

    it('replaces a tap when the AudioContext changes', () => {
        const harness = createHarness();
        const firstSource = harness.addStrip('t1');
        const firstTap = harness.taps.get('t1')!;

        const nextContext = createFakeContext('ctx2');
        const nextSink = createFakeSink('sink-ctx2', nextContext.context);
        const nextSource = createFakeSource('t1-source-ctx2', nextContext.context);
        harness.setContext(nextContext);
        harness.setSink(nextSink);
        harness.addStrip('t1', nextSource);
        const secondTap = harness.taps.get('t1')!;

        expect(secondTap).not.toBe(firstTap);
        expect(firstSource.disconnect).toHaveBeenCalledExactlyOnceWith(firstTap);
        expect(firstTap.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(nextContext.analysers).toHaveLength(1);
        expect(nextSource.connect).toHaveBeenCalledExactlyOnceWith(secondTap);
        expect(secondTap.connect).toHaveBeenCalledExactlyOnceWith(nextSink);
    });

    it('removes any stale tap and returns null without creating a node when contexts mismatch', () => {
        const harness = createHarness();
        const firstSource = harness.addStrip('t1');
        const firstTap = harness.taps.get('t1')!;

        // Replace context while sink stays on ctx1.
        const nextContext = createFakeContext('ctx2');
        harness.setContext(nextContext);
        expect(harness.taps.get('t1')).toBeNull();
        expect(firstSource.disconnect).toHaveBeenCalledExactlyOnceWith(firstTap);
        expect(firstTap.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(nextContext.analysers).toHaveLength(0);

        // Move sink to ctx2 while source remains on ctx1.
        const nextSink = createFakeSink('sink-ctx2', nextContext.context);
        harness.setSink(nextSink);
        expect(harness.taps.get('t1')).toBeNull();
        expect(nextContext.analysers).toHaveLength(0);
    });

    it('rolls back both edges, rethrows, and does not cache the tap on partial connect failure', () => {
        const harness = createHarness();
        const source = harness.addStrip('t1');
        const connectError = new Error('sink connect failed');
        const originalCreate = harness.getContext().context.createAnalyser;
        let callIndex = 0;
        harness.getContext().context.createAnalyser = () => {
            const node = originalCreate.call(harness.getContext().context) as unknown as RecordedAnalyser;
            if (callIndex === 0) {
                node.connect.mockImplementationOnce(() => {
                    throw connectError;
                });
            }
            callIndex += 1;
            return node as unknown as AnalyserNode;
        };

        expect(() => harness.taps.get('t1')).toThrow(connectError);
        const [failedTap] = harness.getContext().analysers;
        expect(source.connect).toHaveBeenNthCalledWith(1, failedTap);
        expect(source.disconnect).toHaveBeenCalledExactlyOnceWith(failedTap);
        expect(failedTap?.disconnect).toHaveBeenCalledExactlyOnceWith();

        const recovered = harness.taps.get('t1');
        const retriedTap = harness.getContext().analysers[1];
        expect(recovered).toBe(retriedTap);
        expect(recovered).not.toBe(failedTap);
        expect(source.connect).toHaveBeenNthCalledWith(2, retriedTap);
        expect(retriedTap?.connect).toHaveBeenCalledExactlyOnceWith(harness.getSink());
    });

    it('treats double remove, unknown remove, and double clear as idempotent', () => {
        const harness = createHarness();
        const source1 = harness.addStrip('t1');
        const source2 = harness.addStrip('t2');
        const tap1 = harness.taps.get('t1')!;
        const tap2 = harness.taps.get('t2')!;

        harness.taps.remove('missing');
        harness.taps.remove('t1');
        harness.taps.remove('t1');
        expect(source1.disconnect).toHaveBeenCalledExactlyOnceWith(tap1);
        expect(tap1.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(source2.disconnect).not.toHaveBeenCalled();

        harness.taps.clear();
        harness.taps.clear();
        expect(source2.disconnect).toHaveBeenCalledExactlyOnceWith(tap2);
        expect(tap2.disconnect).toHaveBeenCalledExactlyOnceWith();
    });

    it('still disconnects the tap analyser when disconnecting from the source throws', () => {
        const harness = createHarness();
        const source = harness.addStrip('t1');
        const tap = harness.taps.get('t1')!;
        (source.disconnect as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
            throw new Error('source already disconnected');
        });

        expect(() => harness.taps.remove('t1')).not.toThrow();
        expect(source.disconnect).toHaveBeenCalledExactlyOnceWith(tap);
        expect(tap.disconnect).toHaveBeenCalledExactlyOnceWith();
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
