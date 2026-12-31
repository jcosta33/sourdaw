import { describe, expect, it } from 'vitest';

import { BEAT_EPSILON } from '../../../models/TempoMap';
import { resolveTempoMapAddOffer } from '../resolveTempoMapAddOffer';

describe('tempo-map add offer', () => {
    const changes = [
        { id: 'arrival', beat: 4, tempo: 100, curve: 'instant' as const },
        { id: 'head', beat: 4, tempo: 380 / 3, curve: 'linear' as const },
        { id: 'end', beat: 16, tempo: 160, curve: 'instant' as const },
    ];

    it('offers the last colliding row unrounded, including epsilon collisions', () => {
        expect(resolveTempoMapAddOffer({ changes, beat: 4 + BEAT_EPSILON / 2, defaultTempo: 120 })).toEqual({
            tempo: 380 / 3,
            curve: 'linear',
        });
    });

    it('offers the interpolated tempo with an instant curve at an empty beat', () => {
        const offer = resolveTempoMapAddOffer({ changes, beat: 10, defaultTempo: 120 });
        expect(offer.tempo).toBeCloseTo((380 / 3 + 160) / 2, 12);
        expect(offer.curve).toBe('instant');
    });
});
