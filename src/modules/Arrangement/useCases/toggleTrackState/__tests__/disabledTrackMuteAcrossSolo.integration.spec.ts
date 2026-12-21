import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { soloModeStore } from '../../../stores/soloModeStore';
import { trackStore } from '../../../stores/trackStore';
import { applySoloLogic } from '../applySoloLogic';
import { clearSolos } from '../clearSolos';
import { disableTrack } from '../disableTrack';
import { muteTrack } from '../muteTrack';
import { soloTrack } from '../soloTrack';

const mocks = vi.hoisted(() => ({
    setTrackGain: vi.fn<(trackId: string, gain: number) => void>(),
    setTrackMute: vi.fn<(trackId: string, muted: boolean) => void>(),
    setTrackSoloGate: vi.fn<(trackId: string, gated: boolean) => void>(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        setTrackGain: mocks.setTrackGain,
        setTrackMute: mocks.setTrackMute,
        setTrackSoloGate: mocks.setTrackSoloGate,
    };
});

function lastTrackCallArg<T>(calls: [string, T][], trackId: string): T | undefined {
    for (let i = calls.length - 1; i >= 0; i--) {
        const call = calls[i];
        if (call && call[0] === trackId) {
            return call[1];
        }
    }
    return undefined;
}

function lastTrackMute(trackId: string): boolean | undefined {
    return lastTrackCallArg(mocks.setTrackMute.mock.calls, trackId);
}

function lastTrackSoloGate(trackId: string): boolean | undefined {
    return lastTrackCallArg(mocks.setTrackSoloGate.mock.calls, trackId);
}

function lastTrackGain(trackId: string): number | undefined {
    return lastTrackCallArg(mocks.setTrackGain.mock.calls, trackId);
}

describe('disabled track mute across solo', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        soloModeStore.set({ soloMode: 'sip' });
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'a', name: 'A', muted: false, disabled: false }),
                TrackDummy.create({ id: 'b', name: 'B', muted: false, disabled: false }),
            ],
            selectedTrackId: null,
        });
        applySoloLogic({ resetSavedGains: true, applyActions: false });
    });

    it('keeps a disabled track muted across solo, clearSolos, and mute updates, then restores its unmuted state on enable', () => {
        disableTrack('a', true);
        expect(lastTrackMute('a')).toBe(true);

        soloTrack('b', true);
        expect(lastTrackMute('a')).toBe(true);
        expect(lastTrackMute('b')).toBe(false);

        clearSolos();
        expect(lastTrackMute('a')).toBe(true);
        expect(lastTrackMute('b')).toBe(false);

        muteTrack('b', true);
        expect(lastTrackMute('a')).toBe(true);
        expect(lastTrackMute('b')).toBe(true);

        muteTrack('b', false);
        expect(lastTrackMute('a')).toBe(true);
        expect(lastTrackMute('b')).toBe(false);

        disableTrack('a', false);
        expect(lastTrackMute('a')).toBe(false);
    });

    it('preserves a disabled track own mute across solo and restores muted on enable', () => {
        muteTrack('a', true);
        disableTrack('a', true);
        soloTrack('b', true);
        clearSolos();
        expect(lastTrackMute('a')).toBe(true);

        disableTrack('a', false);
        expect(lastTrackMute('a')).toBe(true);
    });

    it('keeps a re-enabled track muted while another track is soloed until solo is cleared', () => {
        disableTrack('a', true);
        soloTrack('b', true);
        disableTrack('a', false);
        expect(lastTrackMute('a')).toBe(true);
        expect(lastTrackSoloGate('a')).toBe(true);

        clearSolos();
        expect(lastTrackMute('a')).toBe(false);
        expect(lastTrackSoloGate('a')).toBe(false);
    });

    it('reconciles solo and gate state when disabling and re-enabling a soloed track in SIP', () => {
        soloTrack('a', true);
        expect(lastTrackMute('a')).toBe(false);
        expect(lastTrackSoloGate('a')).toBe(false);
        expect(lastTrackMute('b')).toBe(true);
        expect(lastTrackSoloGate('b')).toBe(true);

        disableTrack('a', true);
        expect(lastTrackMute('a')).toBe(true);
        expect(lastTrackSoloGate('a')).toBe(true);
        expect(lastTrackMute('b')).toBe(false);
        expect(lastTrackSoloGate('b')).toBe(false);

        disableTrack('a', false);
        expect(lastTrackMute('a')).toBe(false);
        expect(lastTrackSoloGate('a')).toBe(false);
        expect(lastTrackMute('b')).toBe(true);
        expect(lastTrackSoloGate('b')).toBe(true);
    });

    it('reconciles routed feeders and other tracks when disabling and re-enabling a soloed bus in SIP', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'bus', name: 'Bus', kind: 'bus', muted: false, disabled: false }),
                TrackDummy.create({ id: 'feeder', name: 'Feeder', outputId: 'bus', muted: false, disabled: false }),
                TrackDummy.create({ id: 'other', name: 'Other', muted: false, disabled: false }),
            ],
            selectedTrackId: null,
        });
        applySoloLogic({ resetSavedGains: true, applyActions: false });

        soloTrack('bus', true);
        expect(lastTrackMute('bus')).toBe(false);
        expect(lastTrackSoloGate('bus')).toBe(false);
        expect(lastTrackMute('feeder')).toBe(false);
        expect(lastTrackSoloGate('feeder')).toBe(false);
        expect(lastTrackMute('other')).toBe(true);
        expect(lastTrackSoloGate('other')).toBe(true);

        disableTrack('bus', true);
        expect(lastTrackMute('bus')).toBe(true);
        expect(lastTrackSoloGate('bus')).toBe(true);
        expect(lastTrackMute('feeder')).toBe(false);
        expect(lastTrackSoloGate('feeder')).toBe(false);
        expect(lastTrackMute('other')).toBe(false);
        expect(lastTrackSoloGate('other')).toBe(false);

        disableTrack('bus', false);
        expect(lastTrackMute('bus')).toBe(false);
        expect(lastTrackSoloGate('bus')).toBe(false);
        expect(lastTrackMute('feeder')).toBe(false);
        expect(lastTrackSoloGate('feeder')).toBe(false);
        expect(lastTrackMute('other')).toBe(true);
        expect(lastTrackSoloGate('other')).toBe(true);
    });

    it('restores and re-saves PFL gains when disabling and re-enabling a soloed track in PFL', () => {
        soloModeStore.set({ soloMode: 'pfl' });
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'a', name: 'A', gain: 0.4, muted: false, disabled: false }),
                TrackDummy.create({ id: 'b', name: 'B', gain: 0.8, muted: false, disabled: false }),
            ],
            selectedTrackId: null,
        });
        applySoloLogic({ resetSavedGains: true, applyActions: false });

        soloTrack('a', true);
        expect(lastTrackGain('a')).toBe(1.0);
        expect(lastTrackMute('a')).toBe(false);
        expect(lastTrackMute('b')).toBe(true);
        expect(lastTrackSoloGate('b')).toBe(true);

        disableTrack('a', true);
        expect(lastTrackGain('a')).toBe(0.4);
        expect(lastTrackMute('a')).toBe(true);
        expect(lastTrackMute('b')).toBe(false);
        expect(lastTrackSoloGate('b')).toBe(false);

        mocks.setTrackGain.mockClear();
        disableTrack('a', false);
        expect(lastTrackGain('a')).toBe(1.0);
        expect(lastTrackMute('a')).toBe(false);
        expect(lastTrackMute('b')).toBe(true);
        expect(lastTrackSoloGate('b')).toBe(true);

        clearSolos();
        expect(lastTrackGain('a')).toBe(0.4);
    });

    it('keeps a disabled track with a pre-fader send solo-gated across disable, solo, clearSolos, and un-gates on enable', () => {
        trackStore.set({
            tracks: [
                TrackDummy.create({
                    id: 'a',
                    name: 'A',
                    muted: false,
                    disabled: false,
                    sends: [{ busId: 'bus', level: 0.8, preFader: true }],
                }),
                TrackDummy.create({ id: 'b', name: 'B', muted: false, disabled: false }),
                TrackDummy.create({ id: 'bus', name: 'Bus', kind: 'bus', muted: false, disabled: false }),
            ],
            selectedTrackId: null,
        });
        applySoloLogic({ resetSavedGains: true, applyActions: false });

        disableTrack('a', true);
        expect(lastTrackMute('a')).toBe(true);
        expect(lastTrackSoloGate('a')).toBe(true);

        soloTrack('b', true);
        expect(lastTrackMute('a')).toBe(true);
        expect(lastTrackSoloGate('a')).toBe(true);
        expect(lastTrackMute('b')).toBe(false);
        expect(lastTrackSoloGate('b')).toBe(false);

        clearSolos();
        expect(lastTrackMute('a')).toBe(true);
        expect(lastTrackSoloGate('a')).toBe(true);
        expect(lastTrackMute('b')).toBe(false);
        expect(lastTrackSoloGate('b')).toBe(false);

        disableTrack('a', false);
        expect(lastTrackMute('a')).toBe(false);
        expect(lastTrackSoloGate('a')).toBe(false);
    });
});
