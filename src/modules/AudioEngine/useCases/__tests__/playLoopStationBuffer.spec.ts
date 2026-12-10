import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createMockAudioContext, createMockAudioNode, MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';

import { playLoopStationBuffer } from '../playLoopStationBuffer';

const getTrackStrip = vi.hoisted(() => vi.fn());
const isAudioAvailable = vi.hoisted(() => vi.fn());

vi.mock('../../repositories/createWebAudioEngine', () => ({
    audioEngine: {
        get context() {
            return context;
        },
        getTrackStrip,
        isAudioAvailable,
        resume: () => context.resume(),
    },
}));

const SAMPLE_RATE = 48_000;
const TRACK_ID = 'loop-track';
const VOLUME = 0.37;
let context: ReturnType<typeof createMockAudioContext>;
let source: ReturnType<typeof createMockAudioNode<'buffer-source'>>;
let slotGain: ReturnType<typeof createMockAudioNode<'gain'>>;
let trackGain: ReturnType<typeof createMockAudioNode<'gain'>>;

const buffer = MockAudioBuffer.create(2, 129, SAMPLE_RATE);
const input = { trackId: TRACK_ID, buffer, volume: VOLUME };

describe('playLoopStationBuffer', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillAudioEngineToken();
        context = createMockAudioContext();
        context.currentTime = 1_000.25 / SAMPLE_RATE;
        source = createMockAudioNode('buffer-source');
        slotGain = createMockAudioNode('gain');
        trackGain = createMockAudioNode('gain');
        context.createBufferSource.mockReturnValue(source);
        context.createGain.mockReturnValue(slotGain);
        getTrackStrip.mockReturnValue({ nativeCarried: false, gainNode: trackGain });
        isAudioAvailable.mockReturnValue(true);
    });

    it('rounds the lead time up to frame 1481 and routes a repeating buffer through the slot gain and track', async () => {
        const playback = playLoopStationBuffer(input);
        await playback.ready;

        expect(getTrackStrip).toHaveBeenCalledExactlyOnceWith(TRACK_ID);
        expect(context.resume).toHaveBeenCalledExactlyOnceWith();
        expect(playback).toMatchObject({ startFrame: 1_481, sampleRate: SAMPLE_RATE });
        expect(source.start).toHaveBeenCalledExactlyOnceWith(1_481 / SAMPLE_RATE, 0);
        expect(source.loop).toBe(true);
        expect(source.buffer).toBe(buffer);
        expect(source.connect).toHaveBeenCalledExactlyOnceWith(slotGain);
        expect(slotGain.gain.value).toBe(VOLUME);
        expect(slotGain.connect).toHaveBeenCalledExactlyOnceWith(trackGain);

        playback.stop();
        playback.stop();

        expect(source.stop).toHaveBeenCalledExactlyOnceWith();
        expect(source.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(slotGain.disconnect).toHaveBeenCalledExactlyOnceWith();
    });

    it('refuses a native-carried track before allocating Web Audio nodes', () => {
        getTrackStrip.mockReturnValue({ nativeCarried: true, gainNode: trackGain });

        expect(() => playLoopStationBuffer(input)).toThrow('The track has no available Web Audio playback route.');
        expect(context.createBufferSource).not.toHaveBeenCalled();
        expect(context.createGain).not.toHaveBeenCalled();
        expect(context.resume).not.toHaveBeenCalled();
    });

    it.each([
        { description: 'empty PCM', frameCount: 0, volume: VOLUME },
        { description: 'non-finite gain', frameCount: 129, volume: Number.NaN },
        { description: 'gain above unity', frameCount: 129, volume: 1.01 },
    ])('refuses $description before allocating a playback source', ({ frameCount, volume }) => {
        const buffer = MockAudioBuffer.create(2, frameCount, SAMPLE_RATE);

        expect(() => playLoopStationBuffer({ trackId: TRACK_ID, buffer, volume })).toThrow(
            'The loop has no playable audio or has an invalid level.'
        );
        expect(context.createBufferSource).not.toHaveBeenCalled();
        expect(context.resume).not.toHaveBeenCalled();
    });

    it('disconnects both nodes when the track connection fails after the source was connected', () => {
        const failure = new Error('track strip disappeared');
        slotGain.connect.mockImplementationOnce(() => {
            throw failure;
        });

        expect(() => playLoopStationBuffer(input)).toThrow(failure);
        expect(source.connect).toHaveBeenCalledExactlyOnceWith(slotGain);
        expect(slotGain.connect).toHaveBeenCalledExactlyOnceWith(trackGain);
        expect(source.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(slotGain.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(source.start).not.toHaveBeenCalled();
        expect(context.resume).not.toHaveBeenCalled();
    });

    it('stops the scheduled source and rejects readiness if the audio context cannot resume', async () => {
        const resume = Promise.withResolvers<void>();
        const failure = new Error('audio context resume denied');
        context.resume.mockReturnValueOnce(resume.promise);

        const playback = playLoopStationBuffer(input);
        expect(source.start).toHaveBeenCalledExactlyOnceWith(1_481 / SAMPLE_RATE, 0);
        expect(source.stop).not.toHaveBeenCalled();
        resume.reject(failure);

        await expect(playback.ready).rejects.toBe(failure);
        playback.stop();
        expect(source.stop).toHaveBeenCalledExactlyOnceWith();
        expect(source.disconnect).toHaveBeenCalledExactlyOnceWith();
        expect(slotGain.disconnect).toHaveBeenCalledExactlyOnceWith();
    });
});
