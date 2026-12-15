import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';

type SinkModule = typeof import('../audioDeviceRuntimeSink');

// The registered sink is module-private state, so each case starts from a fresh
// module instance to observe the unfilled port.
async function loadSinkModule(): Promise<SinkModule> {
    vi.resetModules();
    return import('../audioDeviceRuntimeSink');
}

describe('audioDeviceRuntimeSink', () => {
    let sinkModule: SinkModule;

    beforeEach(async () => {
        sinkModule = await loadSinkModule();
    });

    it('refuses a read before the composition root has filled the port, naming the registrar', () => {
        expect(() => sinkModule.getAudioDeviceRuntimeSink()).toThrow(
            /audio device runtime sink is not registered.*configureAudioDeviceRuntimeSink.*src\/app\/configureDeviceRuntimeSink\.ts/
        );
    });

    it('returns the filled sink itself', () => {
        const sink = createNoopAudioDeviceRuntimeSink();

        sinkModule.setAudioDeviceRuntimeSink(sink);

        expect(sinkModule.getAudioDeviceRuntimeSink()).toBe(sink);
    });

    it('routes the filled callbacks', () => {
        const emitDeviceLoaded = vi.fn();

        sinkModule.setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), emitDeviceLoaded });
        sinkModule.getAudioDeviceRuntimeSink().emitDeviceLoaded({ deviceId: 'device-1', deviceType: 'toaster' });

        expect(emitDeviceLoaded).toHaveBeenCalledTimes(1);
        expect(emitDeviceLoaded).toHaveBeenCalledWith({ deviceId: 'device-1', deviceType: 'toaster' });
    });

    it('replaces the whole sink on a refill, keeping no member of the earlier one', () => {
        const emitDeviceLoaded = vi.fn();
        const replacement = createNoopAudioDeviceRuntimeSink();

        sinkModule.setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), emitDeviceLoaded });
        sinkModule.setAudioDeviceRuntimeSink(replacement);
        sinkModule.getAudioDeviceRuntimeSink().emitDeviceLoaded({ deviceId: 'device-1', deviceType: 'toaster' });

        expect(sinkModule.getAudioDeviceRuntimeSink()).toBe(replacement);
        expect(emitDeviceLoaded).not.toHaveBeenCalled();
    });
});
