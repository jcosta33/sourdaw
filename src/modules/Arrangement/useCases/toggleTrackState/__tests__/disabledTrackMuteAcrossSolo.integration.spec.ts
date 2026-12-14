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

function lastTrackMute(trackId: string): boolean | undefined {
    const calls = mocks.setTrackMute.mock.calls;
    for (let i = calls.length - 1; i >= 0; i--) {
        const call = calls[i];
        if (call && call[0] === trackId) {
            return call[1];
        }
    }
    return undefined;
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

        clearSolos();
        expect(lastTrackMute('a')).toBe(false);
    });
});
