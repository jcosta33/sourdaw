import { describe, it, expect } from 'vitest';

import {
    beatToSamples,
    createTempoChange,
    getConstantTempoInRange,
    getGoverningTempoChange,
    getTempoAtBeat,
    samplesToBeat,
    secondsBetweenBeats,
    splitRangeAtTempoChanges,
    type TempoChange,
} from '../TempoMap';

describe('getConstantTempoInRange', () => {
    it('admits equal-tempo rows and excludes a step on the closing beat', () => {
        const map = [createTempoChange(1, 100, 'linear'), createTempoChange(3, 100), createTempoChange(6, 130)];
        expect(getConstantTempoInRange(map, 0, 6, 120)).toBe(100);
        expect(getConstantTempoInRange(map, 6, 9, 120)).toBe(130);
    });

    it('declines a temporary step even when the endpoints have the same tempo', () => {
        const map = [createTempoChange(0, 100), createTempoChange(3, 130), createTempoChange(4, 100)];
        expect(getConstantTempoInRange(map, 2, 6, 120)).toBeNull();
    });

    it('declines the part of a ramp that lies within the range, even when its target lies beyond the range', () => {
        const map = [createTempoChange(1, 100, 'linear'), createTempoChange(12, 130)];
        expect(getConstantTempoInRange(map, 3, 6, 120)).toBeNull();
        expect(getConstantTempoInRange(map, 0, 1, 120)).toBe(100);
    });

    it('reads the first row at a shared arrival beat as the ramp target', () => {
        const map = [createTempoChange(0, 100, 'linear'), createTempoChange(6, 130), createTempoChange(6, 100)];
        expect(getConstantTempoInRange(map, 0, 6, 120)).toBeNull();
        expect(getConstantTempoInRange(map, 6, 12, 120)).toBe(100);
    });
});

describe('getGoverningTempoChange', () => {
    const beatZeroMap: TempoChange[] = [
        { id: 'tc-0', beat: 0, tempo: 90, curve: 'instant' },
        { id: 'tc-4', beat: 4, tempo: 140, curve: 'instant' },
    ];

    it('returns the change at beat 0 when the playhead is at the project start', () => {
        expect(getGoverningTempoChange(beatZeroMap, 0)?.change.id).toBe('tc-0');
    });

    it('returns the latest change at or before the beat', () => {
        expect(getGoverningTempoChange(beatZeroMap, 3.99)?.change.id).toBe('tc-0');
        expect(getGoverningTempoChange(beatZeroMap, 4)?.change.id).toBe('tc-4');
        expect(getGoverningTempoChange(beatZeroMap, 400)?.change.id).toBe('tc-4');
    });

    it('returns the first change when the beat precedes every change', () => {
        const lateMap: TempoChange[] = [{ id: 'tc-16', beat: 16, tempo: 100, curve: 'instant' }];

        expect(getGoverningTempoChange(lateMap, 0)?.change.id).toBe('tc-16');
    });

    it('sorts before resolving so an unsorted map still picks the right change', () => {
        const unsorted: TempoChange[] = [
            { id: 'tc-8', beat: 8, tempo: 150, curve: 'instant' },
            { id: 'tc-0', beat: 0, tempo: 90, curve: 'instant' },
        ];

        expect(getGoverningTempoChange(unsorted, 2)?.change.id).toBe('tc-0');
    });

    it('agrees with getTempoAtBeat about the tempo, not merely about the change', () => {
        const governing = getGoverningTempoChange(beatZeroMap, 2);

        expect(governing?.interpolated).toBe(false);
        expect(governing?.change.tempo).toBe(getTempoAtBeat(beatZeroMap, 2, 240));
    });

    it('reports an interpolated segment rather than pretending the ramp start governs', () => {
        // 90 at beat 0 ramping to 130 at beat 8: the tempo in force at beat 4 is
        // 110, which is neither event's own value. A caller that assigned a typed
        // BPM to `change.tempo` here would move the readout somewhere else again.
        const rampMap: TempoChange[] = [
            { id: 'tc-a', beat: 0, tempo: 90, curve: 'linear' },
            { id: 'tc-b', beat: 8, tempo: 130, curve: 'instant' },
        ];
        const governing = getGoverningTempoChange(rampMap, 4);

        expect(governing?.change.id).toBe('tc-a');
        expect(governing?.interpolated).toBe(true);
        expect(getTempoAtBeat(rampMap, 4, 240)).toBe(110);
        expect(governing?.change.tempo).not.toBe(getTempoAtBeat(rampMap, 4, 240));
    });

    it('does not report a ramp at the ramp event’s own beat, where the write is well defined', () => {
        // Drives between two positions on the same `linear` segment: beat 0, the
        // ramp event's own start point, and beat 4, strictly inside it. At beat 0
        // the interpolation factor is 0, so `getTempoAtBeat` returns the event's
        // own 90 — the readout *is* that event's value and writing to it is
        // exactly defined. Reporting `interpolated` there made a map whose first
        // change is at beat 0 with `curve: 'linear'` read-only at the default
        // playhead position, and a map of all-`linear` changes read-only
        // everywhere except after the last change.
        const rampFromZero: TempoChange[] = [
            { id: 'tc-a', beat: 0, tempo: 90, curve: 'linear' },
            { id: 'tc-b', beat: 8, tempo: 130, curve: 'instant' },
        ];

        const atRampStart = getGoverningTempoChange(rampFromZero, 0);
        expect(atRampStart?.change.id).toBe('tc-a');
        expect(atRampStart?.interpolated).toBe(false);
        expect(getTempoAtBeat(rampFromZero, 0, 240)).toBe(90);

        const insideRamp = getGoverningTempoChange(rampFromZero, 4);
        expect(insideRamp?.change.id).toBe('tc-a');
        expect(insideRamp?.interpolated).toBe(true);
        expect(getTempoAtBeat(rampFromZero, 4, 240)).toBe(110);
    });

    it('keeps the ramp’s own start point writable at a beat other than 0', () => {
        // The equality clause must key on the *event's* beat, not on a hardcoded
        // 0: driving between beat 8 (the second ramp event's own start) and beat
        // 12 (inside its segment) fails a `beat === 0` shortcut.
        const laterRamp: TempoChange[] = [
            { id: 'tc-a', beat: 0, tempo: 90, curve: 'instant' },
            { id: 'tc-b', beat: 8, tempo: 120, curve: 'linear' },
            { id: 'tc-c', beat: 16, tempo: 160, curve: 'instant' },
        ];

        expect(getGoverningTempoChange(laterRamp, 8)?.change.id).toBe('tc-b');
        expect(getGoverningTempoChange(laterRamp, 8)?.interpolated).toBe(false);
        expect(getTempoAtBeat(laterRamp, 8, 240)).toBe(120);

        expect(getGoverningTempoChange(laterRamp, 12)?.interpolated).toBe(true);
        expect(getTempoAtBeat(laterRamp, 12, 240)).toBe(140);
    });

    it('does not report a ramp on the last change, which has nothing to ramp toward', () => {
        const trailingRamp: TempoChange[] = [{ id: 'tc-a', beat: 0, tempo: 90, curve: 'linear' }];

        expect(getGoverningTempoChange(trailingRamp, 4)?.interpolated).toBe(false);
        expect(getGoverningTempoChange(trailingRamp, 4)?.change.tempo).toBe(getTempoAtBeat(trailingRamp, 4, 240));
    });

    it('resolves a non-finite beat to the same change getTempoAtBeat reports', () => {
        // `beat > NaN` is false for every change, so a scan looking for "the last
        // change at or before the beat" walks off the end and answers with the
        // *last* change while the reported tempo comes from the first.
        expect(getTempoAtBeat(beatZeroMap, Number.NaN, 240)).toBe(90);
        expect(getGoverningTempoChange(beatZeroMap, Number.NaN)?.change.id).toBe('tc-0');
        expect(getGoverningTempoChange(beatZeroMap, Number.POSITIVE_INFINITY)?.change.id).toBe('tc-4');
    });

    it('returns undefined for an empty map, where the default tempo still governs', () => {
        expect(getGoverningTempoChange([], 0)).toBeUndefined();
    });
});

describe('createTempoChange', () => {
    it('should clamp tempo into the supported range', () => {
        expect(createTempoChange(0, 10).tempo).toBe(20);
        expect(createTempoChange(0, 2000).tempo).toBe(999);
    });
});

describe('getTempoAtBeat', () => {
    it('should return the default when there are no changes', () => {
        expect(getTempoAtBeat([], 4, 120)).toBe(120);
    });

    it('should use the first change tempo when beat is before all changes', () => {
        const changes: TempoChange[] = [
            { id: 'a', beat: 4, tempo: 140, curve: 'instant' },
            { id: 'b', beat: 8, tempo: 160, curve: 'instant' },
        ];
        expect(getTempoAtBeat(changes, 2, 120)).toBe(140);
    });

    it('should use the last change tempo when beat is after all changes', () => {
        const changes: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'b', beat: 4, tempo: 200, curve: 'instant' },
        ];
        expect(getTempoAtBeat(changes, 99, 120)).toBe(200);
    });

    it('should interpolate when the active segment uses a linear curve', () => {
        const changes: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
            { id: 'b', beat: 10, tempo: 200, curve: 'instant' },
        ];
        expect(getTempoAtBeat(changes, 5, 120)).toBe(150);
    });

    it('should hold the previous tempo for instant curves until the next point', () => {
        const changes: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'b', beat: 10, tempo: 200, curve: 'instant' },
        ];
        expect(getTempoAtBeat(changes, 9, 120)).toBe(100);
    });
});

describe('integrated tempo-map coordinates', () => {
    const changes: TempoChange[] = [
        { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
        { id: 'b', beat: 4, tempo: 240, curve: 'instant' },
        { id: 'c', beat: 6, tempo: 60, curve: 'instant' },
    ];

    it('keeps one monotonic sample timeline across multiple tempo changes', () => {
        expect(beatToSamples(changes, 3, 120, 48000)).toBe(72000);
        expect(beatToSamples(changes, 4, 120, 48000)).toBe(96000);
        expect(beatToSamples(changes, 5, 120, 48000)).toBe(108000);
        expect(beatToSamples(changes, 6, 120, 48000)).toBe(120000);
        expect(beatToSamples(changes, 7, 120, 48000)).toBe(168000);
    });

    it('inverts exact tempo-boundary samples without changing boundary ownership', () => {
        expect(samplesToBeat(changes, 96000, 120, 48000)).toBe(4);
        expect(samplesToBeat(changes, 120000, 120, 48000)).toBe(6);
        expect(samplesToBeat(changes, 168000, 120, 48000)).toBe(7);
    });

    it('splits only at interior tempo changes and never creates zero-length boundary blocks', () => {
        expect(splitRangeAtTempoChanges(changes, 3, 7)).toEqual([
            { fromBeat: 3, toBeat: 4 },
            { fromBeat: 4, toBeat: 6 },
            { fromBeat: 6, toBeat: 7 },
        ]);
        expect(splitRangeAtTempoChanges(changes, 4, 6)).toEqual([{ fromBeat: 4, toBeat: 6 }]);
    });
});

describe('linear tempo-ramp coordinates', () => {
    const sampleRate = 48_000;
    const defaultTempo = 120;
    const ramp: TempoChange[] = [
        { id: 'ramp-start', beat: 0, tempo: 60, curve: 'linear' },
        { id: 'ramp-end', beat: 8, tempo: 180, curve: 'instant' },
    ];

    // Independent integral: BPM(b) = 60 + 15b, so elapsed seconds are
    // 4 * ln(1 + b / 4). These rounded samples are intentionally hard-coded.
    const rampCoordinates = [
        { beat: 0, samples: 0 },
        { beat: 2, samples: 77_849 },
        { beat: 5, samples: 155_699 },
        { beat: 8, samples: 210_934 },
    ] as const;

    it('matches independently integrated interior coordinates', () => {
        for (const coordinate of rampCoordinates) {
            expect(beatToSamples(ramp, coordinate.beat, defaultTempo, sampleRate)).toBe(coordinate.samples);
        }
    });

    it('inverts ramp start, interior, and end coordinates within one sample', () => {
        for (const coordinate of rampCoordinates) {
            const recoveredBeat = samplesToBeat(ramp, coordinate.samples, defaultTempo, sampleRate);
            const independentlyRecoveredSamples =
                recoveredBeat === 0 ? 0 : 4 * Math.log1p(recoveredBeat / 4) * sampleRate;

            expect(Math.abs(independentlyRecoveredSamples - coordinate.samples)).toBeLessThanOrEqual(1);
        }
    });

    it('stays continuous across adjacent ramp and instant boundaries', () => {
        const adjacentChanges: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 90, curve: 'linear' },
            { id: 'b', beat: 4, tempo: 180, curve: 'instant' },
            { id: 'c', beat: 6, tempo: 120, curve: 'linear' },
            { id: 'd', beat: 9, tempo: 240, curve: 'instant' },
            { id: 'e', beat: 12, tempo: 60, curve: 'instant' },
        ];
        const boundaryCoordinates = [
            { beat: 0, samples: 0 },
            { beat: 4, samples: 88_723 },
            { beat: 6, samples: 120_723 },
            { beat: 9, samples: 170_629 },
            { beat: 12, samples: 206_629 },
        ] as const;
        const epsilonBeat = 0.000_01;

        for (const boundary of boundaryCoordinates) {
            const exact = beatToSamples(adjacentChanges, boundary.beat, defaultTempo, sampleRate);
            const immediatelyLeft = beatToSamples(
                adjacentChanges,
                boundary.beat - epsilonBeat,
                defaultTempo,
                sampleRate
            );
            const immediatelyRight = beatToSamples(
                adjacentChanges,
                boundary.beat + epsilonBeat,
                defaultTempo,
                sampleRate
            );

            expect(exact).toBe(boundary.samples);
            expect(immediatelyLeft).toBeLessThanOrEqual(exact);
            expect(immediatelyRight).toBeGreaterThanOrEqual(exact);
            expect(exact - immediatelyLeft).toBeLessThanOrEqual(1);
            expect(immediatelyRight - exact).toBeLessThanOrEqual(1);
        }
    });

    it('keeps a numerically challenging valid ramp finite, monotonic, and sample-accurate', () => {
        const challengingRamp: TempoChange[] = [
            { id: 'near-flat-start', beat: 0, tempo: 120, curve: 'linear' },
            { id: 'near-flat-end', beat: 100_000, tempo: 120.000_000_000_1, curve: 'instant' },
        ];
        const expectedSamples = [0, 2_400_000_000, 4_800_000_000, 7_200_000_000, 9_600_000_000];
        const beats = [0, 25_000, 50_000, 75_000, 100_000];
        const coordinates = beats.map((beat) => beatToSamples(challengingRamp, beat, defaultTempo, 192_000));

        expect(coordinates).toEqual(expectedSamples);
        for (let index = 0; index < coordinates.length; index++) {
            expect(Number.isFinite(coordinates[index])).toBe(true);
            if (index > 0) {
                expect(coordinates[index]!).toBeGreaterThan(coordinates[index - 1]!);
            }
        }
    });
});

describe('a ramp that arrives on a beat shared by two changes', () => {
    const sampleRate = 48_000;
    // The first change on beat 4 is where the ramp from beat 0 arrives (140);
    // the last governs from there (160 ramping to 200 at beat 8).
    const step: TempoChange[] = [
        { id: 'ramp', beat: 0, tempo: 100, curve: 'linear' },
        { id: 'arrival', beat: 4, tempo: 140, curve: 'instant' },
        { id: 'governing', beat: 4, tempo: 160, curve: 'linear' },
        { id: 'end', beat: 8, tempo: 200, curve: 'instant' },
    ];

    it('integrates the ramp up to the arrival tempo, not the tempo that governs from the beat', () => {
        // BPM(b) = 100 + 10b, so beats 0..4 take 6 * ln(1.4) seconds.
        expect(secondsBetweenBeats(step, 0, 4, 120)).toBeCloseTo(6 * Math.log(1.4), 9);
        expect(secondsBetweenBeats(step, 4, 8, 120)).toBeCloseTo(6 * Math.log(1.25), 9);
        expect(secondsBetweenBeats(step, 0, 8, 120)).toBeCloseTo(6 * Math.log(1.4) + 6 * Math.log(1.25), 9);
    });

    it('integrates a span that ends inside the ramp that precedes the shared beat', () => {
        expect(secondsBetweenBeats(step, 0, 2, 120)).toBeCloseTo(6 * Math.log(1.2), 9);
        expect(secondsBetweenBeats(step, 2, 4, 120)).toBeCloseTo(6 * Math.log(1.4 / 1.2), 9);
    });

    it('round-trips beats across the step through samples', () => {
        for (const beat of [1, 3.999, 4, 4.001, 6]) {
            const samples = beatToSamples(step, beat, 120, sampleRate);

            expect(samplesToBeat(step, samples, 120, sampleRate)).toBeCloseTo(beat, 3);
        }
    });

    it('reads the arrival just before the shared beat and the governing change on it', () => {
        expect(getTempoAtBeat(step, 3.999999, 120)).toBeCloseTo(140, 3);
        expect(getTempoAtBeat(step, 4, 120)).toBe(160);
    });
});

describe('secondsBetweenBeats', () => {
    const shortChanges: TempoChange[] = [
        { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
        { id: 'fast', beat: 0.25, tempo: 240, curve: 'instant' },
        { id: 'return', beat: 0.45, tempo: 120, curve: 'instant' },
    ];

    it('keeps the three-row signed-source clock on frame 4800 without sample rounding', () => {
        expect([0.25, 0.45, 0.5, 1, 1.5, 2].map((beat) => secondsBetweenBeats(shortChanges, 0, beat, 120))).toEqual([
            0.125, 0.175, 0.2, 0.45, 0.7, 0.95,
        ]);
        const entry = -0.1 + secondsBetweenBeats(shortChanges, 0, 0.5, 120);
        expect(entry).toBe(0.1);
        expect(entry * 48_000).toBe(4_800);
    });

    it('retains genuinely fractional source frames through the same short tempo map', () => {
        const entry = -0.1 + secondsBetweenBeats(shortChanges, 0, 0.50001, 120);
        const frame = entry * 48_000;
        expect(frame).toBeGreaterThan(4_800);
        expect(frame).toBeLessThan(4_801);
        expect(frame).not.toBe(Math.round(frame));
    });

    it('uses the same short-span clock when a linear segment has constant tempo', () => {
        const changes: TempoChange[] = [
            ...shortChanges.slice(0, 2),
            { id: 'flat-linear', beat: 0.45, tempo: 120, curve: 'linear' },
            { id: 'flat-end', beat: 1, tempo: 120, curve: 'instant' },
        ];
        expect(secondsBetweenBeats(changes, 0, 0.5, 120)).toBe(0.2);
    });

    it('preserves a nonfinite elapsed sum across multiple public tempo segments', () => {
        const changes: TempoChange[] = [
            { id: 'start', beat: 0, tempo: 20, curve: 'instant' },
            { id: 'later', beat: 1e308, tempo: 20, curve: 'instant' },
        ];
        expect(secondsBetweenBeats(changes, 0, 1.1e308, 20)).toBe(Infinity);
    });

    it('preserves negative absolute coordinates and their sample inverse', () => {
        expect(secondsBetweenBeats(shortChanges, -0.25, 0, 120)).toBe(0.125);
        expect(secondsBetweenBeats(shortChanges, 0, -0.25, 120)).toBe(-0.125);
        expect(beatToSamples(shortChanges, -0.25, 120, 48_000)).toBe(-6_000);
        expect(samplesToBeat(shortChanges, -6_000, 120, 48_000)).toBe(-0.25);
    });

    it('falls back to the default tempo when the map is empty', () => {
        expect(secondsBetweenBeats([], 0, 8, 120)).toBeCloseTo(4, 12);
    });

    it('charges each segment its own tempo across an instant change', () => {
        const changes: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'b', beat: 2, tempo: 240, curve: 'instant' },
        ];
        // 2 beats at 120 (1 s) + 2 beats at 240 (0.5 s). A flat reading at either
        // endpoint's tempo gives 2 s or 1 s — never 1.5 s.
        expect(secondsBetweenBeats(changes, 0, 4, 120)).toBeCloseTo(1.5, 12);
    });

    it('is antisymmetric, so a span behind the playhead reads negative', () => {
        const changes: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'b', beat: 2, tempo: 240, curve: 'instant' },
        ];
        expect(secondsBetweenBeats(changes, 4, 0, 120)).toBeCloseTo(-1.5, 12);
        expect(secondsBetweenBeats(changes, 3, 3, 120)).toBe(0);
    });

    it('integrates a linear ramp rather than averaging its endpoints', () => {
        const changes: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 60, curve: 'linear' },
            { id: 'b', beat: 4, tempo: 120, curve: 'instant' },
        ];
        // Tempo rises linearly 60 → 120 over 4 beats. The exact integral is
        // (4 * 60 / 60) * ln(2) / 1 = 4 ln 2 ≈ 2.7726 s. Averaging the endpoints
        // (90 BPM) would give 2.667 s.
        expect(secondsBetweenBeats(changes, 0, 4, 120)).toBeCloseTo(4 * Math.LN2, 9);
    });

    it('reads an unsorted change list in beat order, and repeats agree', () => {
        // The sorted view is cached by list identity, so a second call must give
        // the same answer as the first — a cache that outlived a real edit would
        // show up here as a disagreement.
        const changes: TempoChange[] = [
            { id: 'b', beat: 2, tempo: 240, curve: 'instant' },
            { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
        ];
        expect(secondsBetweenBeats(changes, 0, 4, 120)).toBeCloseTo(1.5, 12);
        expect(secondsBetweenBeats(changes, 0, 4, 120)).toBeCloseTo(1.5, 12);
        // A replaced list (the only way the store ever writes) is a different
        // object, so it is read afresh rather than served from the first one.
        const edited: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'b', beat: 2, tempo: 60, curve: 'instant' },
        ];
        expect(secondsBetweenBeats(edited, 0, 4, 120)).toBeCloseTo(3, 12);
    });

    it('agrees with beatToSamples, which the MIDI path converts through', () => {
        const changes: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'b', beat: 2, tempo: 240, curve: 'instant' },
        ];
        const sampleRate = 48000;
        const viaSamples =
            (beatToSamples(changes, 4, 120, sampleRate) - beatToSamples(changes, 1, 120, sampleRate)) / sampleRate;
        expect(secondsBetweenBeats(changes, 1, 4, 120)).toBeCloseTo(viaSamples, 6);
    });
});

describe('samplesToBeat exactness across flat and ramped maps', () => {
    const sampleRate = 48_000;

    function referenceBisect(changes: readonly TempoChange[], targetSeconds: number, defaultTempo: number): number {
        let lowerBeat = targetSeconds < 0 ? -1 : 0;
        let upperBeat = targetSeconds < 0 ? 0 : 1;
        if (targetSeconds < 0) {
            while (secondsBetweenBeats(changes, 0, lowerBeat, defaultTempo) > targetSeconds) {
                lowerBeat *= 2;
            }
        } else {
            while (secondsBetweenBeats(changes, 0, upperBeat, defaultTempo) < targetSeconds) {
                upperBeat *= 2;
            }
        }
        for (let iteration = 0; iteration < 64; iteration++) {
            const midpoint = (lowerBeat + upperBeat) / 2;
            if (secondsBetweenBeats(changes, 0, midpoint, defaultTempo) < targetSeconds) {
                lowerBeat = midpoint;
            } else {
                upperBeat = midpoint;
            }
        }
        return (lowerBeat + upperBeat) / 2;
    }

    it('inverts empty maps directly for positive and negative samples', () => {
        expect(samplesToBeat([], 24_000, 120, sampleRate)).toBe(1);
        expect(samplesToBeat([], 120_000, 120, sampleRate)).toBe(5);
        expect(samplesToBeat([], -48_000, 120, sampleRate)).toBe(-2);
    });

    it('inverts single-change maps at beat 0 and beat > 0 for positive and negative samples', () => {
        const atZero: TempoChange[] = [{ id: 'tc-0', beat: 0, tempo: 120, curve: 'instant' }];
        expect(samplesToBeat(atZero, 48_000, 90, sampleRate)).toBe(2);
        expect(samplesToBeat(atZero, -24_000, 90, sampleRate)).toBe(-1);
        expect(samplesToBeat(atZero, 1e-13, 90, 1)).toBe(0);
        expect(samplesToBeat(atZero, -1e-13, 90, 1)).toBe(0);

        const afterZero: TempoChange[] = [{ id: 'tc-8', beat: 8, tempo: 150, curve: 'instant' }];
        expect(samplesToBeat(afterZero, 19_200, 90, sampleRate)).toBe(1);
        expect(samplesToBeat(afterZero, -19_200, 90, sampleRate)).toBe(-1);
        expect(samplesToBeat(afterZero, 153_600, 90, sampleRate)).toBe(8);
        expect(samplesToBeat(afterZero, 192_000, 90, sampleRate)).toBe(10);

        const nearZero: TempoChange[] = [{ id: 'tc-tiny', beat: 1e-13, tempo: 120, curve: 'instant' }];
        expect(samplesToBeat(nearZero, -1e-13, 120, 1)).toBe(1e-13);
    });

    it('inverts multi-change constant-tempo maps accurately', () => {
        const constant: TempoChange[] = [
            { id: 'tc-0', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'tc-4', beat: 4, tempo: 120, curve: 'instant' },
            { id: 'tc-8', beat: 8, tempo: 120, curve: 'linear' },
            { id: 'tc-16', beat: 16, tempo: 120, curve: 'instant' },
        ];
        for (const beat of [-2, 0, 2.5, 4, 6.25, 11.5, 16, 20.75]) {
            const samples = beatToSamples(constant, beat, 90, sampleRate);
            expect(samplesToBeat(constant, samples, 90, sampleRate)).toBeCloseTo(beat, 4);
        }
    });

    it('snaps to the earliest change within 1e-12 seconds and respects shared-beat steps', () => {
        const clustered: TempoChange[] = [
            { id: 'tc-0', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'tc-tiny', beat: 1e-12, tempo: 120, curve: 'instant' },
            { id: 'tc-4a', beat: 4, tempo: 140, curve: 'instant' },
            { id: 'tc-4b', beat: 4, tempo: 60, curve: 'instant' },
        ];
        expect(samplesToBeat(clustered, 2e-13, 120, 1)).toBe(0);
        const secondsAt4 = secondsBetweenBeats(clustered, 0, 4, 120);
        expect(samplesToBeat(clustered, secondsAt4 + 5e-13, 120, 1)).toBe(4);
        expect(samplesToBeat(clustered, secondsAt4 - 5e-13, 120, 1)).toBe(4);
        expect(samplesToBeat(clustered, secondsAt4 + 1, 120, 1)).toBeCloseTo(5, 12);

        const clusteredAfterZero: TempoChange[] = [
            { id: 'tc-a', beat: 4, tempo: 120, curve: 'instant' },
            { id: 'tc-b', beat: 4 + 1e-12, tempo: 240, curve: 'instant' },
        ];
        const secondsAtFirst = secondsBetweenBeats(clusteredAfterZero, 0, 4, 120);
        expect(samplesToBeat(clusteredAfterZero, secondsAtFirst + 2e-13, 120, 1)).toBe(4);
        expect(samplesToBeat(clusteredAfterZero, secondsAtFirst + 7e-13, 120, 1)).toBe(4);
    });

    it('preserves precision across ultra-wide and huge-beat ramps', () => {
        const wide: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
            { id: 'b', beat: 1e12, tempo: 200, curve: 'instant' },
        ];
        const recovered = samplesToBeat(wide, 1e-12, 120, 1);
        expect(Math.abs(secondsBetweenBeats(wide, 0, recovered, 120) - 1e-12)).toBeLessThan(1e-18);

        const huge: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 100, curve: 'linear' },
            { id: 'b', beat: 1e17, tempo: 200, curve: 'instant' },
        ];
        const hugeTarget = secondsBetweenBeats(huge, 0, 10, 120);
        expect(Math.abs(samplesToBeat(huge, hugeTarget, 120, 1) - 10)).toBeLessThan(1e-12);

        const beyond53: TempoChange[] = [
            { id: 'a', beat: 1e17, tempo: 100, curve: 'linear' },
            { id: 'b', beat: 1e17 + 1e25, tempo: 200, curve: 'instant' },
        ];
        const beyond53Target = secondsBetweenBeats(beyond53, 0, 1e17 + 16, 120);
        expect(samplesToBeat(beyond53, beyond53Target, 120, 1)).toBe(1e17 + 16);

        const beyond53Narrow: TempoChange[] = [
            { id: 'a', beat: 1e17, tempo: 100, curve: 'linear' },
            { id: 'b', beat: 1e17 + 1e20, tempo: 200, curve: 'instant' },
        ];
        const beyond53NarrowTarget = secondsBetweenBeats(beyond53Narrow, 0, 1e17 + 16, 120);
        expect(samplesToBeat(beyond53Narrow, beyond53NarrowTarget, 120, 1)).toBe(1e17 + 16);
    });

    it('keeps sub-epsilon positive samples unsnapped when no change sits at beat 0 and preserves -0', () => {
        const afterZero: TempoChange[] = [{ id: 'tc-4', beat: 4, tempo: 120, curve: 'instant' }];
        expect(samplesToBeat(afterZero, 1e-13, 120, 1)).toBeCloseTo(2e-13, 25);

        const negZero: TempoChange[] = [{ id: 'nz', beat: -0, tempo: 120, curve: 'instant' }];
        expect(Object.is(samplesToBeat(negZero, 1e-13, 120, 1), -0)).toBe(true);
        expect(Object.is(samplesToBeat(negZero, -1e-13, 120, 1), -0)).toBe(true);
    });

    it('preserves compensated beat recovery after a tiny non-dyadic segment', () => {
        const compensated: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 20, curve: 'instant' },
            { id: 'b', beat: 1000, tempo: 137, curve: 'instant' },
            { id: 'c', beat: 1000.0001, tempo: 999, curve: 'instant' },
        ];
        const targetBeat = 1000.0001 + 10;
        const targetSeconds = secondsBetweenBeats(compensated, 0, targetBeat, 120);
        const recovered = samplesToBeat(compensated, targetSeconds, 120, 1);
        expect(Math.abs(recovered - targetBeat)).toBeLessThan(1e-12);
    });

    it('falls back accurately when the first change sits at a negative beat', () => {
        const withNegative: TempoChange[] = [
            { id: 'tc-neg', beat: -4, tempo: 60, curve: 'instant' },
            { id: 'tc-pos', beat: 4, tempo: 120, curve: 'instant' },
        ];
        expect(samplesToBeat(withNegative, -2, 120, 1)).toBeCloseTo(-2, 12);
        expect(samplesToBeat(withNegative, -4, 120, 1)).toBe(-4);
        expect(samplesToBeat(withNegative, -5, 120, 1)).toBeCloseTo(-5, 12);
        expect(samplesToBeat(withNegative, 4, 120, 1)).toBe(4);
        expect(samplesToBeat(withNegative, 5, 120, 1)).toBeCloseTo(6, 12);
    });

    it('matches reference bisection within 1e-9 beats across linear ramps and flat-linear spans', () => {
        const mixed: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 80, curve: 'linear' },
            { id: 'b', beat: 6, tempo: 160, curve: 'linear' },
            { id: 'c', beat: 10, tempo: 160, curve: 'instant' },
            { id: 'd', beat: 14, tempo: 120, curve: 'linear' },
            { id: 'e', beat: 20, tempo: 200, curve: 'instant' },
        ];
        const maxSeconds = secondsBetweenBeats(mixed, 0, 24, 120);
        for (let step = 1; step <= 40; step++) {
            const targetSeconds = (maxSeconds * step) / 40;
            const actual = samplesToBeat(mixed, targetSeconds, 120, 1);
            const expected = referenceBisect(mixed, targetSeconds, 120);
            expect(Math.abs(actual - expected)).toBeLessThan(1e-9);
            expect(Math.abs(secondsBetweenBeats(mixed, 0, actual, 120) - targetSeconds)).toBeLessThan(1e-9);
        }
    });

    it('returns non-finite targets without entering bisection', () => {
        const changes: TempoChange[] = [{ id: 'tc-0', beat: 0, tempo: 120, curve: 'instant' }];
        expect(Number.isNaN(samplesToBeat(changes, Number.NaN, 120, sampleRate))).toBe(true);
        expect(samplesToBeat(changes, Number.POSITIVE_INFINITY, 120, sampleRate)).toBe(Number.POSITIVE_INFINITY);
        expect(samplesToBeat(changes, Number.NEGATIVE_INFINITY, 120, sampleRate)).toBe(Number.NEGATIVE_INFINITY);
    });
});

describe('samplesToBeat degenerate tempos and extreme beat magnitudes', () => {
    it('returns NaN instead of hanging when the default tempo is not positive finite', () => {
        expect(samplesToBeat([], 1, -120, 1)).toBeNaN();
        expect(samplesToBeat([], -1, -120, 1)).toBeNaN();
        expect(samplesToBeat([], 1, 0, 1)).toBeNaN();
        expect(samplesToBeat([], 0, -120, 1)).toBe(0);
    });

    it('returns NaN instead of hanging when a map change has a non-positive tempo', () => {
        const negativeMap: TempoChange[] = [{ id: 'a', beat: 0, tempo: -120, curve: 'instant' }];
        expect(samplesToBeat(negativeMap, 1, 120, 1)).toBeNaN();
        expect(samplesToBeat(negativeMap, -1, 120, 1)).toBeNaN();

        const laterNegative: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'b', beat: 4, tempo: -120, curve: 'instant' },
        ];
        expect(samplesToBeat(laterNegative, 10, 120, 1)).toBeNaN();
    });

    it('uses an overflow-safe midpoint on huge-beat ramps near 1e308', () => {
        const hugeRamp: TempoChange[] = [
            { id: 'a', beat: 0, tempo: 999, curve: 'instant' },
            { id: 'b', beat: 1e308, tempo: 999, curve: 'linear' },
            { id: 'c', beat: 1.02e308, tempo: 998, curve: 'instant' },
        ];
        const targetBeat = 1.01e308;
        const targetSeconds = secondsBetweenBeats(hugeRamp, 0, targetBeat, 120);
        expect(Number.isFinite(targetSeconds)).toBe(true);

        const recovered = samplesToBeat(hugeRamp, targetSeconds, 120, 1);
        expect(Number.isFinite(recovered)).toBe(true);
        expect(Math.abs(recovered - targetBeat) / targetBeat).toBeLessThan(1e-12);
    });
});
