import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loopStationStore, type LoopSlot } from '../../../stores/loopStationStore';
import { resetLoopStationForProject } from '../resetLoopStationForProject';
import { stopSlot } from '../stopSlot';
import { triggerSlot } from '../triggerSlot';

const audio = vi.hoisted(() => ({
    getCachedAudioBuffer: vi.fn(),
    getTrackStrip: vi.fn(),
    openCachedAudioBufferHold: vi.fn(),
    playLoopStationBuffer: vi.fn(),
    notify: vi.fn(),
}));
const getAllTracks = vi.hoisted(() => vi.fn(() => [{ id: 't', kind: 'audio' }]));
const projectTrackToLiveStrip = vi.hoisted(() => vi.fn());
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: audio.getCachedAudioBuffer,
    getTrackStrip: audio.getTrackStrip,
    openCachedAudioBufferHold: audio.openCachedAudioBufferHold,
    playLoopStationBuffer: audio.playLoopStationBuffer,
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks,
    projectTrackToLiveStrip,
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: audio.notify }));

function makeSlot(overrides: Partial<LoopSlot> = {}): LoopSlot {
    return {
        id: 's1',
        trackId: 't',
        row: 0,
        column: 0,
        state: 'stopped',
        lengthBeats: 0,
        layers: [],
        loopCount: 0,
        volume: 1,
        quantize: true,
        ...overrides,
    };
}

const layer = { id: 'recorded', layerIndex: 0, recordedAt: '' };

function setRecordedSlot(bufferId = 'recorded'): void {
    const state = loopStationStore.value;
    if (!state) {
        throw new Error('A Loop Station session is required to seed a slot.');
    }
    loopStationStore.set({
        ...state,
        slots: [makeSlot({ audioBufferId: bufferId, layers: [{ ...layer, id: bufferId }] })],
    });
}

function makeHold() {
    return { retain: vi.fn(), release: vi.fn() };
}

describe('triggerSlot', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        audio.getCachedAudioBuffer.mockReturnValue({ length: 129 });
        audio.getTrackStrip.mockReturnValue({});
        audio.openCachedAudioBufferHold.mockImplementation(makeHold);
        loopStationStore.set({
            slots: [makeSlot()],
            sceneCount: 8,
            activeScene: 0,
            armed: true,
            syncToTransport: false,
            fixedLoopLengthBars: 0,
        });
    });
    afterEach(resetLoopStationForProject);

    it('leaves a stopped slot with no layers unchanged', () => {
        const state = loopStationStore.value;
        triggerSlot('s1');
        expect(loopStationStore.value).toBe(state);
        expect(audio.playLoopStationBuffer).not.toHaveBeenCalled();
    });

    it('plays the cached first pass once and ignores Play while it is already running', () => {
        const buffer = { length: 129 };
        audio.getCachedAudioBuffer.mockReturnValue(buffer);
        audio.playLoopStationBuffer.mockReturnValue({ ready: Promise.resolve(), stop: vi.fn() });
        setRecordedSlot();
        triggerSlot('s1');
        triggerSlot('s1');
        expect(loopStationStore.value?.slots[0]?.state).toBe('playing');
        expect(audio.playLoopStationBuffer).toHaveBeenCalledExactlyOnceWith({ trackId: 't', buffer, volume: 1 });
    });

    it('forwards an explicit anchorFrame to playLoopStationBuffer and omits it when absent', () => {
        const buffer = { length: 129 };
        audio.getCachedAudioBuffer.mockReturnValue(buffer);
        audio.playLoopStationBuffer.mockReturnValue({ ready: Promise.resolve(), stop: vi.fn() });
        setRecordedSlot();

        triggerSlot('s1', { anchorFrame: 25_500 });
        expect(audio.playLoopStationBuffer).toHaveBeenLastCalledWith({
            trackId: 't',
            buffer,
            volume: 1,
            anchorFrame: 25_500,
        });

        stopSlot('s1');
        triggerSlot('s1');
        expect(audio.playLoopStationBuffer).toHaveBeenLastCalledWith({ trackId: 't', buffer, volume: 1 });
        expect(audio.playLoopStationBuffer.mock.calls[1]?.[0]).not.toHaveProperty('anchorFrame');
    });

    it('announces an evicted buffer and keeps the layer stopped', () => {
        audio.getCachedAudioBuffer.mockReturnValue(null);
        setRecordedSlot();
        triggerSlot('s1');
        expect(loopStationStore.value?.slots[0]).toMatchObject({ state: 'stopped', layers: [layer] });
        expect(audio.notify).toHaveBeenCalledWith(expect.stringMatching(/unavailable/i), 'error');
        expect(audio.playLoopStationBuffer).not.toHaveBeenCalled();
    });

    it('refuses to play a retained recording after its project track disappears', () => {
        setRecordedSlot();
        getAllTracks.mockReturnValueOnce([]);

        triggerSlot('s1');

        expect(audio.getTrackStrip).not.toHaveBeenCalled();
        expect(audio.openCachedAudioBufferHold).not.toHaveBeenCalled();
        expect(audio.playLoopStationBuffer).not.toHaveBeenCalled();
        expect(loopStationStore.value?.slots[0]).toMatchObject({ state: 'stopped', audioBufferId: 'recorded' });
        expect(audio.notify).toHaveBeenCalledWith(expect.stringMatching(/check the audio output/i), 'error');
    });

    it('keeps a recorded slot stopped when Arrangement cannot restore the missing track strip', () => {
        setRecordedSlot();
        audio.getTrackStrip.mockReturnValueOnce(undefined);
        projectTrackToLiveStrip.mockReturnValueOnce(undefined);

        triggerSlot('s1');

        expect(projectTrackToLiveStrip).toHaveBeenCalledExactlyOnceWith({ trackId: 't' });
        expect(audio.openCachedAudioBufferHold).not.toHaveBeenCalled();
        expect(audio.playLoopStationBuffer).not.toHaveBeenCalled();
        expect(loopStationStore.value?.slots[0]).toMatchObject({ state: 'stopped', layers: [layer] });
        expect(audio.notify).toHaveBeenCalledWith(expect.stringMatching(/check the audio output/i), 'error');
    });

    it('releases a newly retained buffer when creating playback throws', () => {
        setRecordedSlot();
        const hold = makeHold();
        audio.openCachedAudioBufferHold.mockReturnValueOnce(hold);
        audio.playLoopStationBuffer.mockImplementationOnce(() => {
            throw new Error('could not connect the audio graph');
        });

        triggerSlot('s1');

        expect(hold.retain).toHaveBeenCalledExactlyOnceWith('recorded');
        expect(hold.release).toHaveBeenCalledExactlyOnceWith();
        expect(loopStationStore.value?.slots[0]).toMatchObject({ state: 'stopped', layers: [layer] });
        expect(audio.notify).toHaveBeenCalledWith(expect.stringMatching(/check the audio output/i), 'error');
    });

    it('stops the current playback after resume fails and retains its PCM for a retry', async () => {
        setRecordedSlot();
        const ready = Promise.withResolvers<void>();
        const hold = makeHold();
        const stop = vi.fn();
        const failure = new Error('resume denied');
        audio.openCachedAudioBufferHold.mockReturnValueOnce(hold);
        audio.playLoopStationBuffer.mockReturnValueOnce({ ready: ready.promise, stop });

        triggerSlot('s1');
        expect(loopStationStore.value?.slots[0]?.state).toBe('playing');
        ready.reject(failure);

        await vi.waitFor(() => expect(loopStationStore.value?.slots[0]?.state).toBe('stopped'));
        expect(stop).toHaveBeenCalledExactlyOnceWith();
        expect(hold.release).not.toHaveBeenCalled();
        expect(audio.notify).toHaveBeenCalledWith(expect.stringMatching(/check the audio output/i), 'error');
    });

    it('retires the outgoing buffer but leaves its replacement playing when the old readiness rejects', async () => {
        setRecordedSlot();
        const outgoingReady = Promise.withResolvers<void>();
        const outgoingHold = makeHold();
        const replacementHold = makeHold();
        const stopOutgoing = vi.fn();
        const stopReplacement = vi.fn();
        const failure = new Error('old context rejected resume');
        audio.openCachedAudioBufferHold.mockReturnValueOnce(outgoingHold).mockReturnValueOnce(replacementHold);
        audio.playLoopStationBuffer
            .mockReturnValueOnce({ ready: outgoingReady.promise, stop: stopOutgoing })
            .mockReturnValueOnce({ ready: Promise.resolve(), stop: stopReplacement });

        triggerSlot('s1');
        setRecordedSlot('replacement');
        triggerSlot('s1');
        outgoingReady.reject(failure);
        await expect(outgoingReady.promise).rejects.toBe(failure);

        expect(stopOutgoing).toHaveBeenCalledExactlyOnceWith();
        expect(outgoingHold.release).toHaveBeenCalledExactlyOnceWith();
        expect(replacementHold.retain).toHaveBeenCalledExactlyOnceWith('replacement');
        expect(replacementHold.release).not.toHaveBeenCalled();
        expect(stopReplacement).not.toHaveBeenCalled();
        expect(loopStationStore.value?.slots[0]).toMatchObject({ state: 'playing', audioBufferId: 'replacement' });
        expect(audio.notify).not.toHaveBeenCalled();
    });

    it('ignores an unknown slot or an uninitialized session', () => {
        const state = loopStationStore.value;
        triggerSlot('missing');
        expect(loopStationStore.value).toBe(state);
        loopStationStore.set(null);
        triggerSlot('s1');
        expect(loopStationStore.value).toBeNull();
        expect(audio.playLoopStationBuffer).not.toHaveBeenCalled();
    });
});
