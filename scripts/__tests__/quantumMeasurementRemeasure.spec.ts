import { afterEach, describe, expect, it } from 'vitest';

import { clearTemporaryDirectories, runRemeasure, runRunnerWiring } from './helpers/quantumMeasurementFixtures.ts';

afterEach(clearTemporaryDirectories);

describe('quantum measurement re-measure of a drifting row (#5110)', () => {
    it('re-measures a row over the ceiling and admits its first attempt within it', () => {
        const outcome = runRemeasure([160, 40, 40]);

        expect(outcome).toEqual({
            maxAttempts: 3,
            measuredAttempt: 2,
            attempts: 2,
            remeasured: [{ previousAttempt: 1, attempt: 2 }],
            spreadPct: expect.closeTo(40),
            refusal: null,
        });
    });

    it('refuses a row over the ceiling on every attempt and names the attempt count', () => {
        const outcome = runRemeasure([160, 170, 180, 190]);

        expect(outcome).toEqual({
            maxAttempts: 3,
            measuredAttempt: 3,
            attempts: 3,
            remeasured: [
                { previousAttempt: 1, attempt: 2 },
                { previousAttempt: 2, attempt: 3 },
            ],
            spreadPct: expect.closeTo(180),
            refusal:
                'bacteria_smudge: the tick rate moved 180.0% across its own timed window (ceiling 150%) — ' +
                'the segmentation is meaningless, not even a floor survives ' +
                '(over the ceiling on every one of 3 attempts)',
        });
    });

    it('never re-measures a row within the ceiling on its first attempt', () => {
        const outcome = runRemeasure([40, 160]);

        expect(outcome).toEqual({
            maxAttempts: 3,
            measuredAttempt: 1,
            attempts: 1,
            remeasured: [],
            spreadPct: expect.closeTo(40),
            refusal: null,
        });
    });
});

describe('quantum runner re-measure wiring (#5110)', () => {
    const singleRowCall = {
        warmupQuanta: 4_000,
        measureQuanta: 20_000,
        segmentTargetMs: 1_000,
        deviceIds: ['bacteria_smudge'],
    };

    it('re-measures only the drifting row and substitutes its admitted attempt in row order', () => {
        const { log, outcome } = runRunnerWiring('settles');

        expect(log).toEqual([
            're-measuring bacteria_smudge alone: its tick rate moved 160.0% across its own timed window ' +
                '(ceiling 150%), attempt 2 of 3',
        ]);
        expect(outcome).toEqual({
            calls: [singleRowCall],
            calibrationAttempts: [1, 2, 1],
            rows: [
                { id: 'toaster', note: 'toaster attempt 1', spreadPct: expect.closeTo(80), attempts: 1 },
                {
                    id: 'bacteria_smudge',
                    note: 'bacteria_smudge attempt 2',
                    spreadPct: expect.closeTo(40),
                    attempts: 2,
                },
                { id: 'gluten', note: 'gluten attempt 1', spreadPct: 150, attempts: 1 },
            ],
            failures: [],
        });
    });

    it('refuses the run through the gates when the drifting row stays over the ceiling', () => {
        const { outcome } = runRunnerWiring('stuck');

        expect(outcome).toEqual({
            calls: [singleRowCall, singleRowCall],
            calibrationAttempts: [1, 3, 1],
            rows: [
                { id: 'toaster', note: 'toaster attempt 1', spreadPct: expect.closeTo(80), attempts: 1 },
                {
                    id: 'bacteria_smudge',
                    note: 'bacteria_smudge attempt 3',
                    spreadPct: expect.closeTo(180),
                    attempts: 3,
                },
                { id: 'gluten', note: 'gluten attempt 1', spreadPct: 150, attempts: 1 },
            ],
            failures: [
                'bacteria_smudge: the tick rate moved 180.0% across its own timed window (ceiling 150%) — ' +
                    'the segmentation is meaningless, not even a floor survives ' +
                    '(over the ceiling on every one of 3 attempts)',
            ],
        });
    });
});
