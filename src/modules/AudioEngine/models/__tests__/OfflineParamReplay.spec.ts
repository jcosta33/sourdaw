import { describe, expect, it } from 'vitest';

import { listOfflineReplayedParameters } from '../OfflineParamReplay';

describe('listOfflineReplayedParameters', () => {
    it.each(['proof', 'Proof', 'PROOF'])(
        'strips ab_bypass for %s offline replay while keeping other parameters',
        (deviceType) => {
            expect(listOfflineReplayedParameters(deviceType, { ab_bypass: 1, lim_lookahead: 10 })).toEqual([
                ['lim_lookahead', 10],
            ]);
        }
    );

    it('keeps ab_bypass for non-Proof device types', () => {
        expect(listOfflineReplayedParameters('gluten', { ab_bypass: 1, threshold: -12 })).toEqual([
            ['ab_bypass', 1],
            ['threshold', -12],
        ]);
    });
});
