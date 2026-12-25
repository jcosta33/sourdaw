import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNativeRecordingCaptureHistory, type NativeCaptureSnapshot } from '../nativeRecordingCaptureHistory';
import { prepareManualCapture } from '../prepareManualCapture';

const mocks = vi.hoisted(() => ({
    placeRecordingClipStart: vi.fn<(clipId: string, openingBeat: number) => number>(),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    admitRecordingCaptureClock: vi.fn(),
    placeRecordingClipStart: mocks.placeRecordingClipStart,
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

function nativeSnapshot(contextSeconds: number, songSeconds: number, loopWraps: number): NativeCaptureSnapshot {
    return {
        clockIdentity: 'clock-1',
        admission: { serial: 1 },
        contextSeconds,
        audibleContextSeconds: contextSeconds,
        songSeconds,
        loopWraps,
        forwardAuthorized: true,
        quality: 'verified',
        geometry: {
            isLooping: true,
            loopStart: 8,
            loopEnd: 16,
            secondsAtBeat: (beat: number) => beat * 0.5,
            beatAtSeconds: (seconds: number) => seconds * 2,
        },
    } as NativeCaptureSnapshot;
}

function browserClock(discontinuityAtContextSeconds: number[] = []) {
    return {
        nativeOwned: false,
        nativeHistory: createNativeRecordingCaptureHistory('track-1', null, 0.02, () => undefined),
        latencySeconds: 0.02,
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
        const history = createNativeRecordingCaptureHistory('track-1', { serial: 1 }, 0.02, () => undefined);
        history.observe(nativeSnapshot(0, 2, 0));
        history.observe(nativeSnapshot(6, 4, 1));

        expect(history.hasWrappedBefore(0.5)).toBe(false);
        expect(history.hasWrappedBefore(6.01)).toBe(false);
    });

    it('returns true when a witnessed wrap boundary occurred at or before sample zero minus latency', () => {
        const history = createNativeRecordingCaptureHistory('track-1', { serial: 1 }, 0.02, () => undefined);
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
        const history = createNativeRecordingCaptureHistory('track-1', { serial: 1 }, 0.02, () => undefined);
        history.observe(nativeSnapshot(0, 2, 0));
        history.observe(nativeSnapshot(6, 4, 1));

        expect(history.hasWrappedBefore(6.02)).toBe(true);
        expect(history.hasWrappedBefore(5.99)).toBe(false);
    });

    it('scopes loopWraps comparisons to matching clockIdentity values', () => {
        const history = createNativeRecordingCaptureHistory('track-1', { serial: 1 }, 0.02, () => undefined);
        history.observe(nativeSnapshot(0, 2, 0));
        history.observe({ ...nativeSnapshot(6, 4, 2), clockIdentity: 'clock-2' });

        expect(history.hasWrappedBefore(6.02)).toBe(false);
    });
});
