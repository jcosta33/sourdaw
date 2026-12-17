import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    sendNativeLiveMidiControl: vi.fn(async () => true),
    isDeviceCarriedByNativeSession: vi.fn(() => false),
    stripAvailable: true,
    startNativeGrandBoulePreviewNote: vi.fn(),
    controls: { ready: true, allNotesOff: vi.fn() },
    otherControls: { ready: true, allNotesOff: vi.fn() },
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks: () => [{ id: 'track-1', devices: [{ id: 'grand-1' }, { id: 'grand-2' }] }],
}));
vi.mock('#/modules/AudioEngine/useCases', () => {
    const getStrip = () =>
        mocks.stripAvailable
            ? {
                  deviceNodes: [
                      { deviceId: 'grand-1', grandBouleControls: mocks.controls },
                      { deviceId: 'grand-2', grandBouleControls: mocks.otherControls },
                  ],
                  analyserNode: null,
              }
            : null;
    return {
        ensureTrackStrip: getStrip,
        getTrackStrip: getStrip,
        getAudioSampleRate: () => 48_000,
        isDeviceCarriedByNativeSession: mocks.isDeviceCarriedByNativeSession,
        startNativeGrandBoulePreviewNote: mocks.startNativeGrandBoulePreviewNote,
        sendNativeLiveMidiControl: mocks.sendNativeLiveMidiControl,
        writeNativeBuiltinParameters: vi.fn(),
    };
});

import { panicGrandBoule } from '../panicGrandBoule';
import { resolveGrandBouleEngine } from '../resolveGrandBouleEngine';

describe('Grand Boule panel panic', () => {
    beforeEach(() => {
        mocks.stripAvailable = true;
        mocks.controls.ready = true;
        mocks.controls.allNotesOff.mockClear();
        mocks.otherControls.allNotesOff.mockClear();
        mocks.sendNativeLiveMidiControl.mockClear();
        mocks.isDeviceCarriedByNativeSession.mockReset().mockReturnValue(false);
        mocks.startNativeGrandBoulePreviewNote.mockClear();
    });

    it('silences the addressed ready Web and native bodies', () => {
        panicGrandBoule({ engine: resolveGrandBouleEngine({ deviceId: 'grand-1' }) });

        expect(mocks.controls.allNotesOff).toHaveBeenCalledOnce();
        expect(mocks.otherControls.allNotesOff).not.toHaveBeenCalled();
        expect(mocks.sendNativeLiveMidiControl).toHaveBeenCalledExactlyOnceWith({
            trackId: 'track-1',
            deviceId: 'grand-1',
            controller: 120,
            value: 0,
            channel: 0,
        });
    });

    it('sends panic to the addressed native body even before Web controls are ready', () => {
        mocks.controls.ready = false;
        panicGrandBoule({ engine: resolveGrandBouleEngine({ deviceId: 'grand-1', runtimeControls: null }) });

        expect(mocks.controls.allNotesOff).not.toHaveBeenCalled();
        expect(mocks.otherControls.allNotesOff).not.toHaveBeenCalled();
        expect(mocks.sendNativeLiveMidiControl).toHaveBeenCalledExactlyOnceWith({
            trackId: 'track-1',
            deviceId: 'grand-1',
            controller: 120,
            value: 0,
            channel: 0,
        });
    });

    it('sends native panic when the owning track has no Web strip', () => {
        mocks.stripAvailable = false;
        mocks.isDeviceCarriedByNativeSession.mockReturnValue(true);
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1', runtimeControls: null });
        expect(engine.isReady()).toBe(false);
        expect(engine.startPreviewNote({ midiNote: 60, velocity: 0.5 })).toBeUndefined();
        expect(mocks.startNativeGrandBoulePreviewNote).not.toHaveBeenCalled();
        panicGrandBoule({ engine });
        expect(mocks.controls.allNotesOff).not.toHaveBeenCalled();
        expect(mocks.sendNativeLiveMidiControl).toHaveBeenCalledExactlyOnceWith({
            trackId: 'track-1',
            deviceId: 'grand-1',
            controller: 120,
            value: 0,
            channel: 0,
        });
    });

    it('does nothing for a device without an owning track', () => {
        panicGrandBoule({ engine: resolveGrandBouleEngine({ deviceId: 'unknown' }) });

        expect(mocks.controls.allNotesOff).not.toHaveBeenCalled();
        expect(mocks.otherControls.allNotesOff).not.toHaveBeenCalled();
        expect(mocks.sendNativeLiveMidiControl).not.toHaveBeenCalled();
    });
});
