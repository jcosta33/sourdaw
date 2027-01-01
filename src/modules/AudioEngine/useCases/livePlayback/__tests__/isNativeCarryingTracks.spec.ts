import { afterEach, describe, expect, it } from 'vitest';

import { isNativeCarryingTracks } from '../isNativeCarryingTracks';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';

afterEach(() => {
    nativeLiveGraphSession.carriedStripIds = new Set();
    nativeLiveGraphSession.audibleCarrier = false;
});

describe('isNativeCarryingTracks', () => {
    it('is true while any track is claimed from Web Audio, before the session is audible', () => {
        nativeLiveGraphSession.carriedStripIds = new Set(['audio-1']);

        expect(isNativeCarryingTracks()).toBe(true);
    });

    it('is false once the claim is released, though a parked session stays the audible carrier', () => {
        nativeLiveGraphSession.audibleCarrier = true;

        expect(isNativeCarryingTracks()).toBe(false);
    });
});
