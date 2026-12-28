import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { claimCarriedStrips } from '../claimCarriedStrips';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';

const boundary = { setCueNativeOwned: vi.fn(), setNativeCarriedTracks: vi.fn() } satisfies Partial<AudioEngine>;

describe('claimCarriedStrips Cue authority', () => {
    beforeEach(() => {
        fillAudioEngineToken(boundary as unknown as AudioEngine);
        boundary.setCueNativeOwned.mockClear();
        boundary.setNativeCarriedTracks.mockClear();
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.audibleCarrier = false;
        nativeLiveGraphSession.programmeCarrier = false;
        nativeLiveGraphSession.auditionOutputSuppressed = false;
        nativeLiveGraphSession.auditionOwner = null;
    });
    afterEach(() => {
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.programmeCarrier = false;
        nativeLiveGraphSession.auditionOutputSuppressed = false;
        nativeLiveGraphSession.carriedStripIds = new Set();
    });

    it('closes Cue before applying gates and rechecks the current claim after release', async () => {
        const strips = new Set(['track-a']);
        claimCarriedStrips(strips);
        expect(boundary.setCueNativeOwned).toHaveBeenCalledWith(true);
        expect(boundary.setNativeCarriedTracks).toHaveBeenCalledWith(strips);
        expect(boundary.setCueNativeOwned).toHaveBeenCalledBefore(boundary.setNativeCarriedTracks);
        claimCarriedStrips(new Set());
        await vi.waitFor(() => expect(boundary.setCueNativeOwned).toHaveBeenLastCalledWith(false));
        expect(nativeLiveGraphSession.carriedStripIds.size).toBe(0);
    });

    it('keeps native ownership when a programme is temporarily suppressed after release', async () => {
        nativeLiveGraphSession.backend = { backendId: 'native/live', apply: vi.fn(), dispose: vi.fn() };
        nativeLiveGraphSession.programmeCarrier = true;
        nativeLiveGraphSession.auditionOutputSuppressed = true;
        claimCarriedStrips(new Set());
        expect(boundary.setCueNativeOwned).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(boundary.setCueNativeOwned).toHaveBeenLastCalledWith(true));
        nativeLiveGraphSession.auditionOutputSuppressed = false;
        claimCarriedStrips(new Set());
        await vi.waitFor(() => expect(boundary.setCueNativeOwned).toHaveBeenLastCalledWith(false));
    });
});
