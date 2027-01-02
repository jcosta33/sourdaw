import { describe, it, expect, vi, beforeEach } from 'vitest';

import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';

import { SILENCE_FLOOR_DB } from '../../services/mixAnalysisHelpers';
import { analyzeMix } from '../analyzeMix';

const SAMPLE_RATE = 48_000;

const mocks = vi.hoisted(() => ({
    getLastClipEndBeat: vi.fn<() => number>(),
    getTrackStoreState: vi.fn(),
    getTrackEligibility: vi.fn(),
    renderAgentMeasurementScope: vi.fn(),
    captureProjectRevision: vi.fn<() => string>(),
    readSecondsAtBeat: vi.fn<(input: { beat: number }) => number>(),
    readBeatAtSamples: vi.fn<(input: { samples: number; sampleRate: number }) => number>(),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    getLastClipEndBeat: mocks.getLastClipEndBeat,
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    getTrackEligibility: mocks.getTrackEligibility,
}));

vi.mock('#/modules/AudioRendering/useCases', () => ({
    renderAgentMeasurementScope: mocks.renderAgentMeasurementScope,
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectRevision: mocks.captureProjectRevision,
}));

vi.mock('#/modules/Transport/stores', () => ({
    readSecondsAtBeat: mocks.readSecondsAtBeat,
    readBeatAtSamples: mocks.readBeatAtSamples,
}));

function makePinkBuffer(frames = SAMPLE_RATE * 2, channels = 2): AudioBuffer {
    const buffer = MockAudioBuffer.create(channels, frames, SAMPLE_RATE);
    let seed = 0x12345678;
    const nextUniform = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return (seed / 0xffffffff) * 2 - 1;
    };

    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    const warmup = 4096;
    const mono = new Float32Array(frames);

    for (let i = 0; i < warmup + frames; i++) {
        const white = nextUniform();
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.969 * b2 + white * 0.153852;
        b3 = 0.8665 * b3 + white * 0.3104856;
        b4 = 0.55 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.016898;
        const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.04;
        b6 = white * 0.115926;
        if (i >= warmup) {
            mono[i - warmup] = pink;
        }
    }

    for (let ch = 0; ch < channels; ch++) {
        buffer.getChannelData(ch).set(mono);
    }
    return buffer;
}

function makeSummedSineBuffer(
    partials: ReadonlyArray<{ hz: number; amplitude: number }>,
    frames = SAMPLE_RATE * 2,
    channels = 2
): AudioBuffer {
    const buffer = MockAudioBuffer.create(channels, frames, SAMPLE_RATE);
    for (let ch = 0; ch < channels; ch++) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < frames; i++) {
            let sum = 0;
            for (const { hz, amplitude } of partials) {
                sum += amplitude * Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE);
            }
            data[i] = sum;
        }
    }
    return buffer;
}

function makeSilentBuffer(frames = SAMPLE_RATE, channels = 2): AudioBuffer {
    return MockAudioBuffer.create(channels, frames, SAMPLE_RATE);
}

function renderedScope(
    buffer: AudioBuffer,
    targetId = 'master',
    targetKind: 'master' | 'track' = 'master',
    liveAudibility: 'audible' | 'muted' | 'solo-suppressed' | 'disabled' = 'audible'
) {
    return {
        status: 'rendered' as const,
        soloActive: false,
        targets: [
            {
                targetId,
                targetKind,
                route: targetKind === 'master' ? ('mixdown' as const) : ('isolated-subgraph' as const),
                liveAudibility,
                buffer,
                artifact: {
                    contentAddress: `addr-${targetId}`,
                    sampleRate: buffer.sampleRate,
                    frameCount: buffer.length,
                    channelCount: buffer.numberOfChannels,
                    durationSeconds: buffer.length / buffer.sampleRate,
                },
            },
        ],
        warnings: [],
    };
}

describe('analyzeMix', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getLastClipEndBeat.mockReturnValue(16);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null });
        mocks.getTrackEligibility.mockImplementation((kind: string) => ({
            rendersTrackContent: kind === 'audio' || kind === 'midi',
        }));
        mocks.captureProjectRevision.mockReturnValue('rev-1');
        // 120 BPM => 0.5 s per beat
        mocks.readSecondsAtBeat.mockImplementation(({ beat }) => beat * 0.5);
        mocks.readBeatAtSamples.mockImplementation(({ samples, sampleRate }) => (samples / sampleRate) * 2);
    });

    it('produces deterministic offline measurements across repeated calls', async () => {
        const pink = makePinkBuffer();
        mocks.renderAgentMeasurementScope.mockResolvedValue(renderedScope(pink));

        const first = await analyzeMix();
        const second = await analyzeMix();

        expect(first.status).toEqual({
            availability: 'measured',
            provenance: 'offline-render',
            range: { startBeat: 0, endBeat: 16, durationSeconds: 8, truncated: false },
        });
        expect(first.overallLevel).toEqual(second.overallLevel);
        expect(first.frequencyBalance).toEqual(second.frequencyBalance);
        expect(first.issues).toEqual(second.issues);
        expect(first.suggestions).toEqual(second.suggestions);
    });

    it('measures neutral pink noise end-to-end with finite LUFS, true peak, sub energy, and no muddy/harsh warnings', async () => {
        const pink = makePinkBuffer();
        mocks.renderAgentMeasurementScope.mockResolvedValue(renderedScope(pink));

        const out = await analyzeMix();

        expect(out.status.availability).toBe('measured');
        expect(Number.isFinite(out.overallLevel.peakDb)).toBe(true);
        expect(Number.isFinite(out.overallLevel.rmsDb)).toBe(true);
        expect(out.overallLevel.loudnessLufs).not.toBeNull();
        expect(Number.isFinite(out.overallLevel.loudnessLufs!)).toBe(true);
        expect(out.frequencyBalance.sub).not.toBeNull();
        expect(Number.isFinite(out.frequencyBalance.sub!)).toBe(true);
        expect(out.issues.some((issue) => issue.message.includes('muddy'))).toBe(false);
        expect(out.issues.some((issue) => issue.message.includes('harsh'))).toBe(false);
    });

    it('detects genuinely muddy master audio and clipping tracks', async () => {
        const muddyMaster = makeSummedSineBuffer([
            { hz: 45, amplitude: 0.35 },
            { hz: 120, amplitude: 0.35 },
            { hz: 1000, amplitude: 0.02 },
            { hz: 10000, amplitude: 0.02 },
        ]);
        const clippingTrack = makeSummedSineBuffer([{ hz: 1000, amplitude: 1.2 }]);

        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', name: 'Bass', kind: 'audio', muted: false, soloed: false, disabled: false }],
            selectedTrackId: null,
        });
        mocks.renderAgentMeasurementScope
            .mockResolvedValueOnce(renderedScope(muddyMaster, 'master', 'master'))
            .mockResolvedValueOnce(renderedScope(clippingTrack, 't1', 'track'));

        const out = await analyzeMix();

        expect(out.trackLevels).toHaveLength(1);
        expect(out.trackLevels[0]!.isClipping).toBe(true);
        expect(out.issues.some((issue) => issue.severity === 'critical' && issue.message.includes('dBTP'))).toBe(true);
        expect(out.issues.some((issue) => issue.message.includes('muddy'))).toBe(true);
    });

    it('caps measurement ranges exceeding 600 seconds and notes truncation', async () => {
        mocks.getLastClipEndBeat.mockReturnValue(2000); // 1000 s at 0.5 s/beat
        mocks.renderAgentMeasurementScope.mockResolvedValue(renderedScope(makePinkBuffer()));

        const out = await analyzeMix();

        expect(out.status).toEqual({
            availability: 'measured',
            provenance: 'offline-render',
            range: { startBeat: 0, endBeat: 1200, durationSeconds: 600, truncated: true },
        });
        expect(mocks.renderAgentMeasurementScope).toHaveBeenCalledWith(
            expect.objectContaining({
                scope: { kind: 'master' },
                startBeat: 0,
                endBeat: 1200,
                sourceRevision: 'rev-1',
            })
        );
        expect(out.issues.some((issue) => issue.severity === 'info' && issue.message.includes('capped'))).toBe(true);
    });

    it('returns no-clips without rendering when the arrangement has no clips', async () => {
        mocks.getLastClipEndBeat.mockReturnValue(0);

        const out = await analyzeMix();

        expect(out.status).toEqual({
            availability: 'insufficient',
            reason: 'no-clips',
            provenance: 'offline-render',
            range: null,
        });
        expect(mocks.renderAgentMeasurementScope).not.toHaveBeenCalled();
        expect(out.suggestions).not.toContain('Mix has good frequency balance and healthy levels');
    });

    it('returns no-signal for silent master renders and empty-render refusals', async () => {
        mocks.renderAgentMeasurementScope.mockResolvedValueOnce(renderedScope(makeSilentBuffer()));
        const silentOut = await analyzeMix();
        expect(silentOut.status).toEqual({
            availability: 'insufficient',
            reason: 'no-signal',
            provenance: 'offline-render',
            range: { startBeat: 0, endBeat: 16, durationSeconds: 8, truncated: false },
        });

        mocks.renderAgentMeasurementScope.mockResolvedValueOnce({
            status: 'refused',
            code: 'empty-render',
            targetId: 'master',
            contributorId: null,
        });
        const refusedOut = await analyzeMix();
        expect(refusedOut.status).toMatchObject({ availability: 'insufficient', reason: 'no-signal' });
    });

    it('maps render-busy, render-failed, and stale-revision refusals to insufficient states', async () => {
        for (const [code, expectedReason] of [
            ['render-busy', 'render-busy'],
            ['render-failed', 'render-failed'],
            ['stale-revision', 'stale-revision'],
        ] as const) {
            mocks.renderAgentMeasurementScope.mockResolvedValueOnce({
                status: 'refused',
                code,
                targetId: 'master',
                contributorId: null,
            });
            const out = await analyzeMix();
            expect(out.status).toEqual({
                availability: 'insufficient',
                reason: expectedReason,
                provenance: 'offline-render',
                range: { startBeat: 0, endBeat: 16, durationSeconds: 8, truncated: false },
            });
        }
    });

    it('aborts cleanly on pre-aborted signals or cancelled renders', async () => {
        const controller = new AbortController();
        const reason = new Error('cancelled');
        controller.abort(reason);

        await expect(analyzeMix(controller.signal)).rejects.toBe(reason);
        expect(mocks.renderAgentMeasurementScope).not.toHaveBeenCalled();

        mocks.renderAgentMeasurementScope.mockResolvedValueOnce({ status: 'cancelled' });
        await expect(analyzeMix()).rejects.toThrow(/aborted/i);
    });

    it('skips folder/master tracks, skips rendering muted/disabled tracks, and handles track stale-revision', async () => {
        const pink = makePinkBuffer();
        const activeTone = makeSummedSineBuffer([{ hz: 440, amplitude: 0.25 }]);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 'folder-1', name: 'Folder', kind: 'folder', muted: false, soloed: false, disabled: false },
                { id: 'master-1', name: 'Master', kind: 'master', muted: false, soloed: false, disabled: false },
                { id: 'muted-1', name: 'Muted', kind: 'audio', muted: true, soloed: false, disabled: false },
                { id: 'disabled-1', name: 'Disabled', kind: 'midi', muted: false, soloed: false, disabled: true },
                { id: 'active-1', name: 'Lead', kind: 'audio', muted: false, soloed: true, disabled: false },
            ],
            selectedTrackId: null,
        });
        mocks.renderAgentMeasurementScope
            .mockResolvedValueOnce(renderedScope(pink, 'master', 'master'))
            .mockResolvedValueOnce(renderedScope(activeTone, 'active-1', 'track'));

        const out = await analyzeMix();

        expect(mocks.renderAgentMeasurementScope).toHaveBeenCalledTimes(2);
        expect(out.trackLevels.map((tl) => tl.trackId)).toEqual(['muted-1', 'disabled-1', 'active-1']);
        expect(out.trackLevels[0]).toMatchObject({
            trackId: 'muted-1',
            peakDb: SILENCE_FLOOR_DB,
            loudnessLufs: null,
            isMuted: true,
            isClipping: false,
        });
        expect(out.trackLevels[1]).toMatchObject({
            trackId: 'disabled-1',
            peakDb: SILENCE_FLOOR_DB,
            loudnessLufs: null,
            isClipping: false,
        });
        expect(out.trackLevels[2]).toMatchObject({
            trackId: 'active-1',
            isSoloed: true,
            isClipping: false,
        });
        expect(out.issues.some((issue) => issue.message === 'Muted is muted')).toBe(true);

        // Stale revision on a track render invalidates the whole run.
        mocks.renderAgentMeasurementScope
            .mockResolvedValueOnce(renderedScope(pink, 'master', 'master'))
            .mockResolvedValueOnce({
                status: 'refused',
                code: 'stale-revision',
                targetId: 'active-1',
                contributorId: null,
            });
        const staleOut = await analyzeMix();
        expect(staleOut.status).toMatchObject({ availability: 'insufficient', reason: 'stale-revision' });
    });

    it('returns insufficient on per-track render-busy and render-failed refusals', async () => {
        const pink = makePinkBuffer();
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 'active-1', name: 'Lead', kind: 'audio', muted: false, soloed: false, disabled: false }],
            selectedTrackId: null,
        });

        for (const code of ['render-busy', 'render-failed'] as const) {
            mocks.renderAgentMeasurementScope
                .mockResolvedValueOnce(renderedScope(pink, 'master', 'master'))
                .mockResolvedValueOnce({
                    status: 'refused',
                    code,
                    targetId: 'active-1',
                    contributorId: null,
                });

            const out = await analyzeMix();
            expect(out.status).toEqual({
                availability: 'insufficient',
                reason: code,
                provenance: 'offline-render',
                range: { startBeat: 0, endBeat: 16, durationSeconds: 8, truncated: false },
            });
        }
    });

    it('treats solo-suppressed tracks as silent and non-clipping even when their isolated render is hot', async () => {
        const pink = makePinkBuffer();
        const hotSuppressed = makeSummedSineBuffer([{ hz: 1000, amplitude: 1.2 }]);
        const suppressedRender = renderedScope(hotSuppressed, 'suppressed-1', 'track', 'solo-suppressed');

        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                { id: 'solo-1', name: 'Solo', kind: 'audio', muted: false, soloed: true, disabled: false },
                { id: 'suppressed-1', name: 'Suppressed', kind: 'audio', muted: false, soloed: false, disabled: false },
            ],
            selectedTrackId: null,
        });
        mocks.renderAgentMeasurementScope
            .mockResolvedValueOnce(renderedScope(pink, 'master', 'master'))
            .mockResolvedValueOnce(
                renderedScope(makeSummedSineBuffer([{ hz: 440, amplitude: 0.25 }]), 'solo-1', 'track')
            )
            .mockResolvedValueOnce(suppressedRender);

        const out = await analyzeMix();

        expect(out.status.availability).toBe('measured');
        expect(out.trackLevels).toHaveLength(2);
        expect(out.trackLevels[1]).toMatchObject({
            trackId: 'suppressed-1',
            peakDb: SILENCE_FLOOR_DB,
            rmsDb: SILENCE_FLOOR_DB,
            loudnessLufs: null,
            isClipping: false,
        });
        expect(out.issues.some((issue) => issue.severity === 'critical')).toBe(false);
    });

    it('withholds spectral balance when the rendered buffer is shorter than one FFT frame', async () => {
        const shortBuffer = makeSummedSineBuffer([{ hz: 440, amplitude: 0.25 }], 1024);
        mocks.renderAgentMeasurementScope.mockResolvedValueOnce(renderedScope(shortBuffer));

        const out = await analyzeMix();

        expect(out.status.availability).toBe('measured');
        expect(out.frequencyBalance.sub).toBeNull();
        expect(out.issues.some((issue) => issue.message.includes('too short for spectral balance'))).toBe(true);
    });
});
