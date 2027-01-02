import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRecordingCaptureClocks } from '../createRecordingCaptureClocks';
import { createNativeRecordingCaptureHistory, type NativeCaptureSnapshot } from '../nativeRecordingCaptureHistory';
import { prepareManualCapture } from '../prepareManualCapture';
import { recordingLifecycle } from '../recordingLifecycle';

const mocks = vi.hoisted(() => ({
    placeRecordingClipStart: vi.fn<(clipId: string, openingBeat: number) => number>(),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    admitRecordingCaptureClock: vi.fn(),
    placeRecordingClipStart: mocks.placeRecordingClipStart,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    createNativeRecordingCaptureClock: vi.fn(() => ({
        admission: null,
        last: null,
        read: () => ({ carrier: 'browser' as const }),
    })),
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureProjectRootIdentity: vi.fn(() => 'root-1'),
    getCrdtDoc: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

function createTestAudioBuffer(numberOfChannels: number, length: number, sampleRate: number): AudioBuffer {
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return {
        length,
        numberOfChannels,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: (channel: number) => {
            const data = channels[channel];
            if (!data) {
                throw new RangeError(`Channel index ${channel} out of bounds`);
            }
            return data;
        },
        copyFromChannel: (destination: Float32Array, channelNumber: number, bufferOffset = 0) => {
            const data = channels[channelNumber];
            if (!data) {
                throw new RangeError(`Channel index ${channelNumber} out of bounds`);
            }
            destination.set(data.subarray(bufferOffset, bufferOffset + destination.length));
        },
        copyToChannel: (source: Float32Array, channelNumber: number, bufferOffset = 0) => {
            const data = channels[channelNumber];
            if (!data) {
                throw new RangeError(`Channel index ${channelNumber} out of bounds`);
            }
            data.set(source, bufferOffset);
        },
    };
}

function createAudioContextMock() {
    return {
        createBuffer: vi.fn((numberOfChannels: number, length: number, sampleRate: number) =>
            createTestAudioBuffer(numberOfChannels, length, sampleRate)
        ),
    };
}

const nativeGeometry = {
    isLooping: true,
    loopStart: 8,
    loopEnd: 16,
    secondsAtBeat: (beat: number) => beat * 0.5,
    beatAtSeconds: (seconds: number) => seconds * 2,
};

function nativeSnapshot(contextSeconds: number, songSeconds: number, loopWraps: number): NativeCaptureSnapshot {
    return {
        clockIdentity: 'clock-1',
        admission: { geometry: nativeGeometry, admittedBatch: 1, serial: 1, located: false },
        contextSeconds,
        audibleContextSeconds: contextSeconds,
        songSeconds,
        loopWraps,
        forwardAuthorized: true,
        uncertaintySeconds: 0,
        calibrationAgeSeconds: 0,
        localUncertaintySeconds: null,
        quality: 'estimated',
        geometry: nativeGeometry,
    };
}

function browserClock(discontinuityAtContextSeconds: number[] = [], latencySeconds = 0.02) {
    return {
        nativeOwned: false,
        nativeHistory: createNativeRecordingCaptureHistory('track-1', null, latencySeconds, () => undefined),
        latencySeconds,
        discontinuityAtContextSeconds,
        relocation: null,
    };
}

describe('prepareManualCapture', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.placeRecordingClipStart.mockReturnValue(8);
    });

    it('keeps the original buffer untrimmed when sample zero crossed a discontinuity', () => {
        const buffer = createTestAudioBuffer(1, 480_000, 48_000);
        buffer.getChannelData(0)[0] = 42;
        const audioContext = createAudioContextMock();

        const result = prepareManualCapture({
            buffer,
            clipId: 'rec-1',
            recordPointBeat: 12,
            rollLeadBeats: 8,
            originSeconds: 1.98,
            tempoChanges: [],
            defaultTempo: 120,
            audioContext,
            captureClock: browserClock([6]),
            hold: { rolledAtContextSeconds: 0, rollTempoChanges: [], rollDefaultTempo: 120 },
            sampleZeroContextSeconds: 6.02,
            admissionChanges: [],
            admissionTempo: 120,
        });

        expect(result.kind).toBe('ready');
        if (result.kind !== 'ready') {
            throw new Error(`Expected ready result, got ${result.kind}`);
        }
        expect(result.buffer).toBe(buffer);
        expect(result.trimSeconds).toBe(0);
        expect(result.buffer.getChannelData(0)[0]).toBe(42);
        expect(audioContext.createBuffer).not.toHaveBeenCalled();
    });

    it('reports pre-roll discard when trimming leaves no audible span past the clip start', () => {
        const buffer = createTestAudioBuffer(1, 192_960, 48_000);
        const audioContext = createAudioContextMock();

        // recordPointSeconds (6) - originSeconds (1.98) = 4.02 s === buffer duration (192960 frames).
        const result = prepareManualCapture({
            buffer,
            clipId: 'rec-1',
            recordPointBeat: 12,
            rollLeadBeats: 8,
            originSeconds: 1.98,
            tempoChanges: [],
            defaultTempo: 120,
            audioContext,
            captureClock: browserClock(),
            hold: { rolledAtContextSeconds: 0, rollTempoChanges: [], rollDefaultTempo: 120 },
            sampleZeroContextSeconds: 0,
            admissionChanges: [],
            admissionTempo: 120,
        });

        expect(result).toEqual({
            kind: 'discard',
            warning: 'Recording discarded — the take was shorter than its pre-roll, so nothing audible was captured.',
        });
    });

    it('tolerates a discontinuity at the rounded sample-zero cutoff and trims one after the tolerance', () => {
        const buffer = createTestAudioBuffer(1, 480_000, 48_000);
        buffer.getChannelData(0)[0] = 42;
        const audioContext = createAudioContextMock();

        const admitted = prepareManualCapture({
            buffer,
            clipId: 'rec-1',
            recordPointBeat: 12,
            rollLeadBeats: 8,
            originSeconds: 1.98,
            tempoChanges: [],
            defaultTempo: 120,
            audioContext,
            captureClock: browserClock([50.2 + 0.2 / 2], 0.1),
            hold: { rolledAtContextSeconds: 0, rollTempoChanges: [], rollDefaultTempo: 120 },
            sampleZeroContextSeconds: 50.4,
            admissionChanges: [],
            admissionTempo: 120,
        });

        expect(admitted.kind).toBe('ready');
        if (admitted.kind !== 'ready') {
            throw new Error(`Expected ready result, got ${admitted.kind}`);
        }
        expect(admitted.buffer).toBe(buffer);
        expect(admitted.trimSeconds).toBe(0);
        expect(admitted.buffer.getChannelData(0)[0]).toBe(42);
        expect(audioContext.createBuffer).not.toHaveBeenCalled();

        const trimmed = prepareManualCapture({
            buffer,
            clipId: 'rec-1',
            recordPointBeat: 12,
            rollLeadBeats: 8,
            originSeconds: 1.98,
            tempoChanges: [],
            defaultTempo: 120,
            audioContext,
            captureClock: browserClock([50.3 + 1e-6], 0.1),
            hold: { rolledAtContextSeconds: 0, rollTempoChanges: [], rollDefaultTempo: 120 },
            sampleZeroContextSeconds: 50.4,
            admissionChanges: [],
            admissionTempo: 120,
        });

        expect(trimmed.kind).toBe('ready');
        if (trimmed.kind !== 'ready') {
            throw new Error(`Expected ready result, got ${trimmed.kind}`);
        }
        expect(trimmed.trimSeconds).toBeGreaterThan(0);
        expect(trimmed.buffer).not.toBe(buffer);
        expect(audioContext.createBuffer).toHaveBeenCalledTimes(1);
    });

    it('reports latency-offset discard when an untrimmed take ends at or before beat 0', () => {
        mocks.placeRecordingClipStart.mockReturnValue(0);
        const buffer = createTestAudioBuffer(1, 480, 48_000);
        const audioContext = createAudioContextMock();

        const result = prepareManualCapture({
            buffer,
            clipId: 'rec-1',
            recordPointBeat: 0,
            rollLeadBeats: 0,
            originSeconds: -0.02,
            tempoChanges: [],
            defaultTempo: 120,
            audioContext,
            captureClock: browserClock(),
            hold: { rolledAtContextSeconds: 0, rollTempoChanges: [], rollDefaultTempo: 120 },
            sampleZeroContextSeconds: 0,
            admissionChanges: [],
            admissionTempo: 120,
        });

        expect(result).toEqual({
            kind: 'discard',
            warning:
                'Recording discarded — the take was shorter than its latency offset, so nothing audible was captured.',
        });
    });

    it('reports pre-roll discard when rollLeadBeats > 0 even if trimSeconds is zero', () => {
        mocks.placeRecordingClipStart.mockReturnValue(12);
        const buffer = createTestAudioBuffer(1, 480, 48_000);
        const audioContext = createAudioContextMock();

        const result = prepareManualCapture({
            buffer,
            clipId: 'rec-1',
            recordPointBeat: 12,
            rollLeadBeats: 8,
            originSeconds: 5.98,
            tempoChanges: [],
            defaultTempo: 120,
            audioContext,
            captureClock: browserClock([6]),
            hold: { rolledAtContextSeconds: 0, rollTempoChanges: [], rollDefaultTempo: 120 },
            sampleZeroContextSeconds: 6.02,
            admissionChanges: [],
            admissionTempo: 120,
        });

        expect(result).toEqual({
            kind: 'discard',
            warning: 'Recording discarded — the take was shorter than its pre-roll, so nothing audible was captured.',
        });
    });
});

describe('NativeRecordingCaptureHistory.hasWrappedBefore', () => {
    it('returns false before any wrap boundary or loop-wrap increment reaches sample zero', () => {
        const history = createNativeRecordingCaptureHistory(
            'track-1',
            { clockIdentity: 'clock-1', serial: 1, loopWraps: 0 },
            0.02,
            () => undefined
        );
        history.observe(nativeSnapshot(0, 2, 0));
        history.observe(nativeSnapshot(6, 4, 1));

        expect(history.hasWrappedBefore(0.5)).toBe(false);
        expect(history.hasWrappedBefore(6.01)).toBe(false);
    });

    it('returns true when a witnessed wrap boundary occurred at or before sample zero minus latency', () => {
        const history = createNativeRecordingCaptureHistory(
            'track-1',
            { clockIdentity: 'clock-1', serial: 1, loopWraps: 0 },
            0.02,
            () => undefined
        );
        const outgoing = nativeSnapshot(6, 8, 0);
        const incoming = nativeSnapshot(6, 4, 1);
        history.observe(outgoing);
        history.retain(
            {
                key: 'clock-1:1:wrap:1',
                contextSeconds: 6,
                outgoing,
                incoming,
                endBeat: 16,
                nextPassStartBeat: 8,
                planned: false,
            },
            null
        );

        expect(history.hasWrappedBefore(5.99)).toBe(false);
        expect(history.hasWrappedBefore(6.02)).toBe(true);
    });

    it('returns true when loopWraps advanced on an observation at or before sample zero minus latency', () => {
        const history = createNativeRecordingCaptureHistory(
            'track-1',
            { clockIdentity: 'clock-1', serial: 1, loopWraps: 0 },
            0.02,
            () => undefined
        );
        history.observe(nativeSnapshot(0, 2, 0));
        history.observe(nativeSnapshot(6, 4, 1));

        expect(history.hasWrappedBefore(6.02)).toBe(true);
        expect(history.hasWrappedBefore(5.99)).toBe(false);
    });

    it('scopes loopWraps comparisons to matching clockIdentity values', () => {
        const history = createNativeRecordingCaptureHistory(
            'track-1',
            { clockIdentity: 'clock-1', serial: 1, loopWraps: 0 },
            0.02,
            () => undefined
        );
        history.observe(nativeSnapshot(0, 2, 0));
        history.observe({ ...nativeSnapshot(6, 4, 2), clockIdentity: 'clock-2' });

        expect(history.hasWrappedBefore(6.02)).toBe(false);
    });

    it('returns true when two snapshots share contextSeconds with loopWraps 1 then 0', () => {
        const history = createNativeRecordingCaptureHistory(
            'track-1',
            { clockIdentity: 'clock-1', serial: 1, loopWraps: 0 },
            0.02,
            () => undefined
        );
        history.observe(nativeSnapshot(6, 4, 1));
        history.observe(nativeSnapshot(6, 4, 0));

        expect(history.hasWrappedBefore(6.02)).toBe(true);
    });
});

describe('createRecordingCaptureClocks', () => {
    const activeClocks: ReturnType<typeof createRecordingCaptureClocks>[] = [];

    afterEach(() => {
        while (activeClocks.length > 0) {
            activeClocks.pop()?.dispose();
        }
    });

    function createBrowserClocks(currentTime = 0) {
        const clocks = createRecordingCaptureClocks({ currentTime }, (beat) => beat * 0.5);
        clocks.register();
        activeClocks.push(clocks);
        return clocks;
    }

    it('tolerates sub-sample rounding at the relocation cutoff on the pending-to-freeze path', () => {
        const acceptedCases = [
            { at: 0.04, sampleZero: 0.06, latency: 0.02 },
            { at: 50.2 + 0.2 / 2, sampleZero: 50.4, latency: 0.1 },
            { at: 50.1 + 2.2 / 2, sampleZero: 51.3, latency: 0.1 },
        ];
        for (const [index, { at, sampleZero, latency }] of acceptedCases.entries()) {
            const clocks = createBrowserClocks(0);
            const clock = clocks.create(`track-accept-${index}`, latency);
            clock.setReader(() => ({ status: 'pending' }));
            recordingLifecycle.observeCaptureClock(8, at, true, undefined, 4);
            clock.freeze(sampleZero);

            expect(clock.relocation).toEqual({ contextSeconds: at, songSeconds: 4 });
            expect(clock.discontinuityAtContextSeconds).toEqual([at]);
        }

        const rejectedCases = [
            { at: 0.04 + 1e-6, sampleZero: 0.06, latency: 0.02 },
            { at: 50.3 + 1 / 48_000, sampleZero: 50.4, latency: 0.1 },
        ];
        for (const [index, { at, sampleZero, latency }] of rejectedCases.entries()) {
            const clocks = createBrowserClocks(0);
            const clock = clocks.create(`track-reject-${index}`, latency);
            clock.setReader(() => ({ status: 'pending' }));
            recordingLifecycle.observeCaptureClock(8, at, true, undefined, 4);
            clock.freeze(sampleZero);

            expect(clock.relocation).toBeNull();
            expect(clock.discontinuityAtContextSeconds).toEqual([]);
        }
    });

    it('tolerates sub-sample rounding at the relocation cutoff on the captured path', () => {
        const acceptedCases = [
            { at: 0.04, sampleZero: 0.06, latency: 0.02 },
            { at: 50.2 + 0.2 / 2, sampleZero: 50.4, latency: 0.1 },
            { at: 50.1 + 2.2 / 2, sampleZero: 51.3, latency: 0.1 },
        ];
        for (const [index, { at, sampleZero, latency }] of acceptedCases.entries()) {
            const clocks = createBrowserClocks(0);
            const clock = clocks.create(`track-accept-${index}`, latency);
            clock.setReader(() => ({
                status: 'captured',
                contextSeconds: sampleZero,
                capturedThroughContextSeconds: sampleZero,
            }));
            recordingLifecycle.observeCaptureClock(8, at, true, undefined, 4);

            expect(clock.relocation).toEqual({ contextSeconds: at, songSeconds: 4 });
            expect(clock.discontinuityAtContextSeconds).toEqual([at]);
        }

        const rejectedCases = [
            { at: 0.04 + 1e-6, sampleZero: 0.06, latency: 0.02 },
            { at: 50.3 + 1 / 48_000, sampleZero: 50.4, latency: 0.1 },
        ];
        for (const [index, { at, sampleZero, latency }] of rejectedCases.entries()) {
            const clocks = createBrowserClocks(0);
            const clock = clocks.create(`track-reject-${index}`, latency);
            clock.setReader(() => ({
                status: 'captured',
                contextSeconds: sampleZero,
                capturedThroughContextSeconds: sampleZero,
            }));
            recordingLifecycle.observeCaptureClock(8, at, true, undefined, 4);

            expect(clock.relocation).toBeNull();
            expect(clock.discontinuityAtContextSeconds).toEqual([]);
        }
    });

    it('retains an earlier-anchored browser tempo edit queued behind a discontinuity during retry', () => {
        const clocks = createBrowserClocks(0);
        const clock = clocks.create('track-1', 0.02);
        clock.setReader(() => ({ status: 'retry' }));
        const tempoSnapshot = { changes: [], defaultTempo: 140 };

        recordingLifecycle.observeCaptureClock(8, 0.05, true, undefined, 4);
        recordingLifecycle.observeCaptureClock(4, 0.03, true, 0.06, 2, false, undefined, undefined, tempoSnapshot);
        clock.freeze(0.06);

        expect(clock.relocation).toEqual({
            contextSeconds: 0.03,
            songSeconds: 2,
            effectiveFromContextSeconds: 0.06,
            tempoSnapshot,
        });
        expect(clock.discontinuityAtContextSeconds).toEqual([]);
    });
});
