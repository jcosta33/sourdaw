import { describe, expect, it } from 'vitest';

import { type TempoSourceClock } from '#/modules/Transport/stores';

import { resolveAudibleSourceSpans } from '../resolveAudibleSourceSpans';

describe('resolveAudibleSourceSpans', () => {
    it('returns an empty array when there is no clip', () => {
        expect(resolveAudibleSourceSpans(null, 120)).toEqual([]);
    });

    it('integrates a stepped tempo change for a non-looped clip', () => {
        const clock: TempoSourceClock = {
            tempo: 120,
            changes: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 't1', beat: 4, tempo: 60, curve: 'instant' },
            ],
        };
        const spans = resolveAudibleSourceSpans({ startBeat: 0, endBeat: 8, audioOffsetSeconds: 0 }, 120, clock);

        expect(spans).toEqual([{ startBeats: 0, endBeats: 12 }]);
    });

    it('integrates a linear tempo ramp rather than using a scalar start or midpoint tempo', () => {
        const clock: TempoSourceClock = {
            tempo: 60,
            changes: [
                { id: 't0', beat: 0, tempo: 60, curve: 'linear' },
                { id: 't1', beat: 4, tempo: 120, curve: 'instant' },
            ],
        };
        const spans = resolveAudibleSourceSpans({ startBeat: 0, endBeat: 4, audioOffsetSeconds: 0 }, 120, clock);

        expect(spans).toHaveLength(1);
        expect(spans[0]?.startBeats).toBe(0);
        // Exact integral of 60 -> 120 BPM linear ramp over 4 beats is 4 * ln(2) s = 8 * ln(2) source beats at 120 BPM.
        // Scalar start (60 BPM) would give 8; midpoint (90 BPM) would give 5.333...; end (120 BPM) would give 4.
        expect(spans[0]?.endBeats).toBeCloseTo(8 * Math.LN2, 6);
    });

    it('merges looped passes across a stepped tempo change so the slower pass extends the undimmed span', () => {
        const clock: TempoSourceClock = {
            tempo: 120,
            changes: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 't1', beat: 4, tempo: 60, curve: 'instant' },
            ],
        };
        const spans = resolveAudibleSourceSpans(
            {
                startBeat: 0,
                endBeat: 8,
                audioOffsetSeconds: 0,
                loopEnabled: true,
                loopLength: 4,
            },
            120,
            clock
        );

        expect(spans).toEqual([{ startBeats: 0, endBeats: 8 }]);
    });

    it('applies stretchRatio when stretched and ignores it when stretchMode is off', () => {
        const clock: TempoSourceClock = { tempo: 120, changes: [] };

        expect(
            resolveAudibleSourceSpans(
                { startBeat: 0, endBeat: 4, audioOffsetSeconds: 0, stretchMode: 'repitch', stretchRatio: 2 },
                120,
                clock
            )
        ).toEqual([{ startBeats: 0, endBeats: 8 }]);

        expect(
            resolveAudibleSourceSpans(
                { startBeat: 0, endBeat: 4, audioOffsetSeconds: 0, stretchMode: 'off', stretchRatio: 2 },
                120,
                clock
            )
        ).toEqual([{ startBeats: 0, endBeats: 4 }]);
    });

    it('converts a legacy audioOffsetBeats at the tempo map tempo at clip start into sourceTempo beats', () => {
        const clock: TempoSourceClock = {
            tempo: 120,
            changes: [
                { id: 't0', beat: 0, tempo: 120, curve: 'instant' },
                { id: 't1', beat: 4, tempo: 60, curve: 'instant' },
            ],
        };
        const spans = resolveAudibleSourceSpans({ startBeat: 4, endBeat: 8, audioOffsetBeats: 2 }, 120, clock);

        // At beat 4, tempo is 60 BPM: 2 legacy beats = 2 s = 4 beats at 120 BPM sourceTempo.
        // Beats 4..8 at 60 BPM = 4 s = 8 beats at 120 BPM sourceTempo -> [4, 12].
        expect(spans).toEqual([{ startBeats: 4, endBeats: 12 }]);
    });
});
