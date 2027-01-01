import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';

import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import { stoppedEngineTransportPosition, type NativeFermenterReading } from '../../../models/EngineTransportPosition';
import { getEngineTransportPosition } from '../../../repositories/engineTransport/getEngineTransportPosition';
import { nativeEnginePlayheadFeed, pollNativeEnginePlayheadOnce } from '../nativeEnginePlayheadFeedState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { startNativeEnginePlayheadFeed } from '../startNativeEnginePlayheadFeed';
import { stopNativeEnginePlayheadFeed } from '../stopNativeEnginePlayheadFeed';

vi.mock('../../../repositories/engineTransport/getEngineTransportPosition', () => ({
    getEngineTransportPosition: vi.fn(),
}));
vi.mock('#/utils/DOM/AnimationScheduler', () => ({
    animationScheduler: { register: vi.fn(), unregister: vi.fn() },
}));

const updateNativeFermenterTelemetry = vi.fn();

const NATIVE_FERMENTER: NativeFermenterReading = {
    activeVoices: 4,
    peakL: 0.9,
    peakR: 0.4,
    scope: Array.from({ length: 128 }, (_, index) => index / 128),
};

describe('stopping the native engine playhead feed', () => {
    beforeEach(() => {
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), updateNativeFermenterTelemetry });
        stopNativeEnginePlayheadFeed();
        updateNativeFermenterTelemetry.mockReset();
        nativeEnginePlayheadFeed.inFlightEpoch = null;
        nativeLiveGraphSession.audibleCarrier = true;
        nativeLiveGraphSession.carriedStripIds = new Set(['track-1']);
        nativeLiveGraphSession.nativeChainByStripId = new Map([['track-1', ['d-fermenter']]]);
    });

    afterEach(() => {
        stopNativeEnginePlayheadFeed();
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        nativeLiveGraphSession.audibleCarrier = false;
        nativeLiveGraphSession.carriedStripIds = new Set();
        nativeLiveGraphSession.nativeChainByStripId = new Map();
    });

    it('clears the native Fermenter source when a running feed stops', async () => {
        vi.mocked(getEngineTransportPosition).mockResolvedValue({
            ...stoppedEngineTransportPosition,
            running: true,
            fermenterTelemetry: { 'd-fermenter': NATIVE_FERMENTER },
        });
        startNativeEnginePlayheadFeed();

        pollNativeEnginePlayheadOnce();
        await vi.waitFor(() => expect(updateNativeFermenterTelemetry).toHaveBeenCalledTimes(1));
        const [published] = updateNativeFermenterTelemetry.mock.calls[0] as [
            Record<string, { activeVoices: number; peakL: number; peakR: number; scopeBuffer: Float32Array }>,
        ];
        expect(Object.keys(published)).toEqual(['d-fermenter']);
        expect(published['d-fermenter']).toMatchObject({ activeVoices: 4, peakL: 0.9, peakR: 0.4 });
        expect(published['d-fermenter']?.scopeBuffer).toHaveLength(128);

        stopNativeEnginePlayheadFeed();

        expect(updateNativeFermenterTelemetry).toHaveBeenCalledTimes(2);
        expect(updateNativeFermenterTelemetry).toHaveBeenLastCalledWith({});
    });

    it('does not touch the sink when the feed is already stopped', () => {
        const sink = vi.fn(() => {
            throw new Error('an already-stopped feed must not need the runtime sink');
        });
        setAudioDeviceRuntimeSink({ ...createNoopAudioDeviceRuntimeSink(), updateNativeFermenterTelemetry: sink });

        expect(() => stopNativeEnginePlayheadFeed()).not.toThrow();
        expect(sink).not.toHaveBeenCalled();
    });

    it('reports a sink failure raised while clearing a running feed', () => {
        setAudioDeviceRuntimeSink({
            ...createNoopAudioDeviceRuntimeSink(),
            updateNativeFermenterTelemetry: () => {
                throw new Error('the runtime sink refused the Fermenter clear');
            },
        });
        startNativeEnginePlayheadFeed();

        expect(() => stopNativeEnginePlayheadFeed()).toThrow('the runtime sink refused the Fermenter clear');
    });
});
