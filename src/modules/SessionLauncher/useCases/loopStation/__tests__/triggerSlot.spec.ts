import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loopStationStore, type LoopSlot } from '../../../stores/loopStationStore';
import { resetLoopStationForProject } from '../resetLoopStationForProject';
import { triggerSlot } from '../triggerSlot';

const audio = vi.hoisted(() => ({ getCachedAudioBuffer: vi.fn(), playLoopStationBuffer: vi.fn(), notify: vi.fn() }));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: audio.getCachedAudioBuffer,
    getTrackStrip: vi.fn(() => ({})),
    openCachedAudioBufferHold: () => ({ retain: vi.fn(), release: vi.fn() }),
    playLoopStationBuffer: audio.playLoopStationBuffer,
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks: () => [{ id: 't', kind: 'audio' }],
    projectTrackToLiveStrip: vi.fn(),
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
        fadeBeats: 0,
        ...overrides,
    };
}

const layer = { id: 'recorded', layerIndex: 0, recordedAt: '', muted: false, volume: 1 };

describe('triggerSlot', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        loopStationStore.set({
            slots: [makeSlot()],
            sceneCount: 8,
            activeScene: 0,
            armed: true,
            syncToTransport: false,
            fixedLoopLength: 0,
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
        loopStationStore.set({
            ...loopStationStore.value!,
            slots: [makeSlot({ audioBufferId: 'recorded', layers: [layer] })],
        });
        triggerSlot('s1');
        triggerSlot('s1');
        expect(loopStationStore.value?.slots[0]?.state).toBe('playing');
        expect(audio.playLoopStationBuffer).toHaveBeenCalledExactlyOnceWith({ trackId: 't', buffer, volume: 1 });
    });

    it('announces an evicted buffer and keeps the layer stopped', () => {
        audio.getCachedAudioBuffer.mockReturnValue(null);
        loopStationStore.set({
            ...loopStationStore.value!,
            slots: [makeSlot({ audioBufferId: 'recorded', layers: [layer] })],
        });
        triggerSlot('s1');
        expect(loopStationStore.value?.slots[0]).toMatchObject({ state: 'stopped', layers: [layer] });
        expect(audio.notify).toHaveBeenCalledWith(expect.stringMatching(/unavailable/i), 'error');
        expect(audio.playLoopStationBuffer).not.toHaveBeenCalled();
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
