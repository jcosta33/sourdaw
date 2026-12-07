import { describe, expect, it, vi } from 'vitest';

import { claimCarriedStrips } from '../claimCarriedStrips';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';

const boundary = vi.hoisted(() => ({ setCueNativeOwned: vi.fn(), setNativeCarriedTracks: vi.fn() }));
vi.mock('../../../repositories/createWebAudioEngine', () => ({
    audioEngine: { setCueNativeOwned: boundary.setCueNativeOwned },
}));
vi.mock('../../trackAudioControls/setNativeCarriedTracks', () => ({
    setNativeCarriedTracks: boundary.setNativeCarriedTracks,
}));

describe('claimCarriedStrips Cue authority', () => {
    it('closes Cue synchronously on an optimistic claim and re-evaluates after release', async () => {
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.audibleCarrier = false;
        nativeLiveGraphSession.programmeCarrier = false;
        boundary.setCueNativeOwned.mockClear();
        const strips = new Set(['track-a']);
        claimCarriedStrips(strips);
        expect(boundary.setCueNativeOwned).toHaveBeenCalledWith(true);
        expect(boundary.setNativeCarriedTracks).toHaveBeenCalledWith(strips);
        claimCarriedStrips(new Set());
        await vi.waitFor(() => expect(boundary.setCueNativeOwned).toHaveBeenLastCalledWith(false));
        expect(nativeLiveGraphSession.carriedStripIds.size).toBe(0);
    });
});
