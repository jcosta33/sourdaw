import { describe, expect, it } from 'vitest';

import { type ClipGainEnvelope } from '#/modules/Arrangement/stores';

import { createEnvelopeGain } from '../waveformGain';

const envelopeOf = (...gainDbs: number[]): ClipGainEnvelope => ({
    clipId: 'clip-1',
    enabled: true,
    points: gainDbs.map((gainDb, index) => ({ id: `p${index}`, beatOffset: index * 4, gainDb })),
});

describe('createEnvelopeGain', () => {
    it('limits a point beyond what playback plays', () => {
        expect(createEnvelopeGain(envelopeOf(24))(0)).toBeCloseTo(10 ** (12 / 20), 6);
        expect(createEnvelopeGain(envelopeOf(-120))(0)).toBeCloseTo(0.001, 6);
    });

    it('ramps towards the limit, not towards a point beyond it', () => {
        // Half way from 0 dB to the -60 dB floor.
        expect(createEnvelopeGain(envelopeOf(0, -120))(2)).toBeCloseTo(10 ** (-30 / 20), 6);
    });
});
