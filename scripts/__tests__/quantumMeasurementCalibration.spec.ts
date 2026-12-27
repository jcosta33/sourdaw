import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    calibrateQuantumMeasurementPayload,
    calibrateQuantumMeasurementRows,
    calibrationFailureReport,
} from '../quantumMeasurementCalibration';

import {
    clearTemporaryDirectories,
    createTemporaryDirectory,
    expectRefusal,
    input,
    repositoryRoot,
    runnerFixtureSource,
    successfulRunnerFixtureSource,
} from './helpers/quantumMeasurementFixtures.ts';

afterEach(clearTemporaryDirectories);

describe('quantum harness scoped type-aware lint', () => {
    it('passes the scoped oxlint pass over the typed harness files (#4398)', () => {
        // The census-pinned files (deviceRecipes.js, quantumCostProcessor.js) are
        // deliberately excluded: typing them moves recorded digests and forces a
        // reference-machine re-measurement — a sequencing decision the issue keeps
        // separate. run.mjs and pageHarness.d.mts join the set because tsgolint
        // resolves this directory's node: imports through the project the runner's
        // annotations establish; linting a file alone reports the imports as
        // error-typed, which is an artifact of the standalone parse, not the code.
        const result = spawnSync(
            process.execPath,
            [
                'node_modules/oxlint/bin/oxlint',
                '--config',
                '.oxlintrc.json',
                'crates/daw-dsp/benches/wasm/run.mjs',
                'crates/daw-dsp/benches/wasm/measurementCensus.mjs',
                'crates/daw-dsp/benches/wasm/renderTable.mjs',
                'crates/daw-dsp/benches/wasm/server.mjs',
                'crates/daw-dsp/benches/wasm/pageHarness.d.mts',
            ],
            { cwd: repositoryRoot, encoding: 'utf8' }
        );
        expect(
            result.status,
            `oxlint signal: ${result.signal}; error: ${result.error?.message ?? 'none'}\n${result.stdout?.slice(0, 8000) ?? ''}\n${result.stderr?.slice(0, 8000) ?? ''}`
        ).toBe(0);
    });
});

describe('quantum measurement calibration', () => {
    it('converts every sample with its original segment rate', () => {
        expect(calibrateQuantumMeasurementRows([input()])).toEqual({
            status: 'calibrated',
            rows: [{ deviceId: 'grand_boule', samplesMs: [0.1, 0.1, 0.2] }],
        });
    });

    it('does not renumber samples after an invalid middle calibration segment', () => {
        expect(
            calibrateQuantumMeasurementRows([
                input({ samplesTicks: [20_000], segmentIndex: [2], segmentRates: [100_000, 0, 200_000, 400_000] }),
            ])
        ).toEqual({
            status: 'calibrated',
            rows: [{ deviceId: 'grand_boule', samplesMs: [0.1] }],
        });
    });

    it('calibrates the producer payload through the runner boundary', () => {
        expect(
            calibrateQuantumMeasurementPayload({
                results: [
                    {
                        id: 'grand_boule',
                        samplesTicks: [20_000],
                        segmentIndex: [2],
                        segmentRates: [100_000, 0, 200_000, 400_000],
                    },
                ],
            })
        ).toEqual({
            status: 'calibrated',
            rows: [{ deviceId: 'grand_boule', samplesMs: [0.1] }],
        });
    });

    it.each([
        ['first zero', [0, 200_000, 300_000], 0],
        ['middle negative', [100_000, -1, 300_000], 1],
        ['last nonfinite', [100_000, 200_000, Number.NaN], 2],
    ] as const)('refuses a referenced %s rate', (_label, segmentRates, originalSegmentIndex) => {
        const failure = expectRefusal({ samplesTicks: [20_000], segmentIndex: [originalSegmentIndex], segmentRates });
        expect(failure).toMatchObject({
            deviceId: 'grand_boule',
            sampleIndex: 0,
            originalSegmentIndex,
            reason: 'invalid-rate',
        });
    });

    it.each([
        ['missing', [], '<missing>'],
        ['fractional', [0.5], '0.5'],
        ['negative', [-1], '-1'],
        ['out of range', [3], '3'],
    ] as const)('refuses a %s sample segment index', (_label, segmentIndex, indexEvidence) => {
        const failure = expectRefusal({ samplesTicks: [20_000], segmentIndex });
        expect(failure).toMatchObject({
            deviceId: 'grand_boule',
            sampleIndex: 0,
            indexEvidence,
        });
    });

    it('rates an unrated tail sample with the last closed segment rate (#6508)', () => {
        expect(
            calibrateQuantumMeasurementRows([
                input({
                    samplesTicks: [10_000, 20_000, 30_000, 40_000, 50_000],
                    segmentIndex: [0, 0, 1, 1, 2],
                    segmentRates: [100_000, 200_000],
                }),
            ])
        ).toEqual({
            status: 'calibrated',
            rows: [{ deviceId: 'grand_boule', samplesMs: [0.1, 0.2, 0.15, 0.2, 0.25] }],
        });
    });

    it('rates a multi-sample unrated tail with the last closed segment rate (#6508)', () => {
        expect(
            calibrateQuantumMeasurementRows([
                input({
                    samplesTicks: [10_000, 20_000, 40_000, 60_000],
                    segmentIndex: [0, 1, 2, 2],
                    segmentRates: [100_000, 200_000],
                }),
            ])
        ).toEqual({
            status: 'calibrated',
            rows: [{ deviceId: 'grand_boule', samplesMs: [0.1, 0.1, 0.2, 0.3] }],
        });
    });

    it('rates a short tail after a closed segment from that segment (#6508)', () => {
        expect(
            calibrateQuantumMeasurementRows([
                input({
                    samplesTicks: [20_000, 40_000, 90_000],
                    segmentIndex: [0, 1, 2],
                    segmentRates: [100_000, 300_000],
                }),
            ])
        ).toEqual({
            status: 'calibrated',
            rows: [{ deviceId: 'grand_boule', samplesMs: [0.2, 40_000 / 300_000, 0.3] }],
        });
    });

    it('calibrates the unrated tail through the producer payload boundary (#6508)', () => {
        expect(
            calibrateQuantumMeasurementPayload({
                results: [
                    {
                        id: 'grand_boule',
                        samplesTicks: [10_000, 20_000, 30_000, 40_000, 50_000],
                        segmentIndex: [0, 0, 1, 1, 2],
                        segmentRates: [100_000, 200_000],
                    },
                ],
            })
        ).toEqual({
            status: 'calibrated',
            rows: [{ deviceId: 'grand_boule', samplesMs: [0.1, 0.2, 0.15, 0.2, 0.25] }],
        });
    });

    it.each([
        ['an unrated index followed by a smaller index', [0, 2, 1], [100_000, 200_000], 1],
        ['an index beyond the unrated tail', [0, 1, 3], [100_000, 200_000], 2],
        ['an unrated index with no rates at all', [0], [], 0],
        ['a row made entirely of tail samples', [2, 2], [100_000, 200_000], 0],
        ['a tail after a gap in segment indices', [0, 0, 2], [100_000, 200_000], 2],
        ['a tail in a row that decreases before it', [1, 0, 1, 2], [100_000, 200_000], 3],
        ['a tail in a row that decreases mid-way', [0, 2, 1, 2], [100_000, 200_000], 1],
        ['a lone index equal to the rate count', [3], [100_000, 200_000, 300_000], 0],
    ] as const)('keeps refusing %s', (_label, segmentIndex, segmentRates, sampleIndex) => {
        const failure = expectRefusal({
            samplesTicks: segmentIndex.map(() => 20_000),
            segmentIndex,
            segmentRates,
        });
        expect(failure).toMatchObject({ sampleIndex, reason: 'invalid-segment-index' });
    });

    it.each([0, Number.NaN, -1] as const)(
        'refuses at the closed segment sample when its rate %s would rate the tail',
        (rate) => {
            const failure = expectRefusal({
                samplesTicks: [10_000, 20_000, 30_000],
                segmentIndex: [0, 1, 2],
                segmentRates: [100_000, rate],
            });
            expect(failure).toMatchObject({ sampleIndex: 1, reason: 'invalid-rate' });
        }
    );

    it('refuses mismatched sample and index lengths in either direction', () => {
        expect(expectRefusal({ samplesTicks: [10_000, 20_000], segmentIndex: [0] }).reason).toBe('length-mismatch');
        expect(expectRefusal({ samplesTicks: [10_000], segmentIndex: [0, 1] }).reason).toBe('length-mismatch');
    });

    it('tolerates an unused invalid trailing segment but refuses a sample that references it', () => {
        expect(
            calibrateQuantumMeasurementRows([
                input({ samplesTicks: [10_000], segmentIndex: [0], segmentRates: [100_000, 0] }),
            ])
        ).toEqual({
            status: 'calibrated',
            rows: [{ deviceId: 'grand_boule', samplesMs: [0.1] }],
        });
        expectRefusal({ samplesTicks: [10_000], segmentIndex: [1], segmentRates: [100_000, 0] });
    });

    it('keeps original segment identity across a mixed long population', () => {
        const sampleCount = 20_000;
        const segmentRates = [100_000, 0, 200_000, 400_000];
        const samplesTicks = Array.from({ length: sampleCount }, (_, index) => (index % 2 === 0 ? 20_000 : 40_000));
        const segmentIndex = Array.from({ length: sampleCount }, (_, index) => (index % 2 === 0 ? 2 : 3));

        const result = calibrateQuantumMeasurementRows([input({ samplesTicks, segmentIndex, segmentRates })]);

        expect(result.status).toBe('calibrated');
        if (result.status !== 'calibrated') {
            throw new TypeError('Expected calibrated population');
        }
        expect(result.rows[0]?.samplesMs).toHaveLength(sampleCount);
        expect(new Set(result.rows[0]?.samplesMs)).toEqual(new Set([0.1]));
    });

    it('builds the runner failure diagnostic and failed JSON without successful rows', () => {
        const failure = expectRefusal({
            samplesTicks: [20_000],
            segmentIndex: [1],
            segmentRates: [100_000, 0, 300_000],
        });
        const report = calibrationFailureReport(failure);

        expect(report.diagnostic).toContain('grand_boule');
        expect(report.diagnostic).toContain('sample 0');
        expect(report.diagnostic).toContain('original segment 1');
        expect(report.diagnostic).toContain('rate 0');
        expect(report.failedRun).toEqual({
            failures: [report.diagnostic],
            calibrationFailures: [failure],
        });
        expect(report.failedRun).not.toHaveProperty('rows');
    });

    it('executes the actual runner refusal before statistics or successful output', () => {
        const directory = createTemporaryDirectory('sourdaw-quantum-calibration-');
        const programPath = join(directory, 'runner-admission.mjs');
        const jsonPath = join(directory, 'failed.json');
        writeFileSync(programPath, runnerFixtureSource());

        const result = spawnSync(process.execPath, [programPath, jsonPath], { encoding: 'utf8' });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('NOT PUBLISHABLE');
        expect(result.stderr).toContain('grand_boule');
        expect(result.stderr).toContain('original segment 1, rate 0, ticks 20000');
        expect(result.stdout).not.toContain('SUCCESS TABLE');
        const failedRun: unknown = JSON.parse(readFileSync(jsonPath, 'utf8'));
        expect(failedRun).toMatchObject({
            machine: { platform: 'fixture' },
            failures: [expect.stringContaining('calibration refusal')],
            calibrationFailures: [
                {
                    deviceId: 'grand_boule',
                    sampleIndex: 0,
                    originalSegmentIndex: 1,
                    originalSegmentRate: 0,
                    reason: 'invalid-rate',
                },
            ],
        });
        expect(failedRun).not.toHaveProperty('rows');
    });

    it('executes actual runner row analysis with original sparse segment identity', () => {
        const directory = createTemporaryDirectory('sourdaw-quantum-calibration-');
        const programPath = join(directory, 'runner-analysis.mjs');
        writeFileSync(programPath, successfulRunnerFixtureSource());

        const result = spawnSync(process.execPath, [programPath], { encoding: 'utf8' });

        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        const summary: unknown = JSON.parse(result.stdout);
        expect(summary).toEqual({
            id: 'grand_boule',
            calibrationAttempts: 2,
            sampleCount: 20_000,
            firstSampleMs: 0.1,
            stats: {
                n: 20_000,
                floor: 0.1,
                median: 0.1,
                p95: 0.1,
            },
            medianTicksPerMs: 200_000,
            timedTotalMs: expect.closeTo(2_000),
        });
    });
});
