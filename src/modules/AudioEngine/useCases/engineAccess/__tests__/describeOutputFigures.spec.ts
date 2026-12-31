import { describe, expect, it } from 'vitest';

import { notRunningEngineRtDiagnostics } from '../../../models/EngineRtDiagnostics';
import { describeOutputFigures } from '../describeOutputFigures';

type Input = Parameters<typeof describeOutputFigures>[0];
type Diagnostics = NonNullable<Input['nativeStatus']['diagnostics']>;

const engineInfo = (overrides: Partial<Input['engineInfo']> = {}): Input['engineInfo'] => ({
    isReady: true,
    sampleRate: 48_000,
    state: 'running',
    masterGain: 1,
    currentTime: 0,
    baseLatency: 0.005,
    outputLatency: 0.012,
    ...overrides,
});

const webAudio = (overrides: Partial<Input['engineInfo']> = {}): Input => ({
    native: null,
    nativeStatus: { audibleCarrier: false, diagnostics: null },
    engineInfo: engineInfo(overrides),
    latencyProfile: 'lowLatency',
});

const diagnostics = (overrides: Partial<Diagnostics> = {}): Diagnostics => ({
    ...notRunningEngineRtDiagnostics,
    running: true,
    sampleRate: 48_000,
    outputBufferFrames: 512,
    ...overrides,
});

const nativeEngine = (native: Input['native'], latest: Diagnostics | null): Input => ({
    native,
    nativeStatus: { audibleCarrier: true, diagnostics: latest },
    engineInfo: engineInfo(),
    latencyProfile: 'highCapacity',
});

const NOTHING = {
    outputLatencyMs: null,
    bufferMs: null,
    bufferSamples: null,
    deviceMs: null,
    sampleRateHz: null,
};

describe('describeOutputFigures on Web Audio', () => {
    it('reports both stretches and their sum, and no buffer size in samples', () => {
        expect(describeOutputFigures(webAudio())).toEqual({
            outputLatencyMs: 17,
            bufferMs: 5,
            bufferSamples: null,
            deviceMs: 12,
            sampleRateHz: 48_000,
            latencyProfile: 'lowLatency',
        });
    });

    it('leaves the device stretch out when the browser reports none', () => {
        const figures = describeOutputFigures(webAudio({ outputLatency: 0 }));

        expect(figures).toMatchObject({ outputLatencyMs: 5, bufferMs: 5, deviceMs: null });
    });

    it('leaves the buffer stretch out when the browser reports none', () => {
        const figures = describeOutputFigures(webAudio({ baseLatency: 0 }));

        expect(figures).toMatchObject({ outputLatencyMs: 12, bufferMs: null, deviceMs: 12 });
    });

    it('has no latency at all when neither stretch is reported', () => {
        const figures = describeOutputFigures(webAudio({ baseLatency: 0, outputLatency: 0 }));

        expect(figures).toMatchObject({ outputLatencyMs: null, bufferMs: null, deviceMs: null });
    });

    it('reports nothing for a closed context, whose figures are placeholders', () => {
        const figures = describeOutputFigures(webAudio({ state: 'closed', sampleRate: 44_100 }));

        expect(figures).toEqual({ ...NOTHING, latencyProfile: null });
    });
});

describe('describeOutputFigures on the native engine', () => {
    const native = { contextSeconds: 512 / 48_000, deviceSeconds: 0.01 };

    it('reports the native buffer in frames and milliseconds, never the context figures', () => {
        const figures = describeOutputFigures(nativeEngine(native, diagnostics()));

        expect(figures.outputLatencyMs).toBeCloseTo(20.667, 3);
        expect(figures.bufferMs).toBeCloseTo(10.667, 3);
        expect(figures).toMatchObject({
            bufferSamples: 512,
            deviceMs: 10,
            sampleRateHz: 48_000,
            latencyProfile: 'highCapacity',
        });
    });

    it('keeps the buffer without a total or device figure when the backend publishes no output path', () => {
        const figures = describeOutputFigures(nativeEngine(null, diagnostics()));

        expect(figures).toMatchObject({ outputLatencyMs: null, deviceMs: null, bufferSamples: 512 });
    });

    it('leaves the device stretch out when it adds nothing', () => {
        const figures = describeOutputFigures(nativeEngine({ ...native, deviceSeconds: 0 }, diagnostics()));

        expect(figures.deviceMs).toBeNull();
    });

    it.each([{ running: false }, { outputBufferFrames: 0 }])('has no buffer figure with %o', (overrides) => {
        const figures = describeOutputFigures(nativeEngine(null, diagnostics(overrides)));

        expect(figures).toMatchObject({ bufferMs: null, bufferSamples: null, sampleRateHz: 48_000 });
    });

    it('has no sample rate or buffer before the stream has published its rate', () => {
        const figures = describeOutputFigures(nativeEngine(null, diagnostics({ sampleRate: 0 })));

        expect(figures).toMatchObject({ bufferMs: null, sampleRateHz: null });
    });

    it('reports nothing but the profile before the first native reading', () => {
        const figures = describeOutputFigures(nativeEngine(null, null));

        expect(figures).toEqual({ ...NOTHING, latencyProfile: 'highCapacity' });
    });
});
