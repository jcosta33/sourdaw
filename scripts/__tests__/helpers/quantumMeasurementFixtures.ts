import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect } from 'vitest';

import {
    calibrateQuantumMeasurementRows,
    type QuantumMeasurementCalibrationInput,
} from '../../quantumMeasurementCalibration';

export const repositoryRoot = resolve(import.meta.dirname, '../../..');
const runnerPath = resolve(repositoryRoot, 'crates/daw-dsp/benches/wasm/run.mjs');
const helperUrl = pathToFileURL(resolve(repositoryRoot, 'scripts/quantumMeasurementCalibration.ts')).href;
const temporaryDirectories: string[] = [];

export function clearTemporaryDirectories(): void {
    for (const directory of temporaryDirectories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
}

export function createTemporaryDirectory(prefix: string): string {
    const directory = mkdtempSync(join(tmpdir(), prefix));
    temporaryDirectories.push(directory);
    return directory;
}

function extractBetween(source: string, start: string, end: string): string {
    const startIndex = source.indexOf(start);
    const endIndex = source.indexOf(end, startIndex);
    if (startIndex < 0 || endIndex < 0) {
        throw new Error(`Missing runner source boundary: ${start} ... ${end}`);
    }
    return source.slice(startIndex, endIndex);
}

export function runnerFixtureSource(): string {
    const source = readFileSync(runnerPath, 'utf8');
    const reporter = extractBetween(
        source,
        'function reportFailedRun(',
        '/**\n * The reference project, defined here because'
    );
    const admission = extractBetween(
        source,
        '    const calibration = calibrateQuantumMeasurementPayload(payload);',
        '    let calibratedRowIndex = 0;'
    );
    return `
import { writeFileSync } from 'node:fs';
import {
    calibrateQuantumMeasurementPayload,
    calibrationFailureReport,
} from ${JSON.stringify(helperUrl)};

${reporter}

async function exercise() {
    const payload = {
        results: [{
            id: 'grand_boule',
            samplesTicks: [20000],
            segmentIndex: [1],
            segmentRates: [100000, 0, 200000],
        }],
    };
    const machine = { platform: 'fixture' };
    const options = { json: process.argv[2] };
${admission}
    console.log('SUCCESS TABLE');
}

await exercise();
`;
}

export function successfulRunnerFixtureSource(): string {
    const source = readFileSync(runnerPath, 'utf8');
    const statisticalHelpers = extractBetween(source, 'function quantile(', 'function machineRecord(');
    const reporter = extractBetween(
        source,
        'function reportFailedRun(',
        '/**\n * The reference project, defined here because'
    );
    const analysis = extractBetween(
        source,
        '    const calibration = calibrateQuantumMeasurementPayload(payload);',
        '    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));'
    );
    return `
import { writeFileSync } from 'node:fs';
import {
    calibrateQuantumMeasurementPayload,
    calibrationFailureReport,
} from ${JSON.stringify(helperUrl)};

const FLOOR_QUANTILE = 0.01;
const STATIONARITY_TOLERANCE_PCT = 10;
const MEDIAN_TRUSTWORTHY_SPREAD_PCT = 25;
const MAX_ZERO_TICK_FRACTION = 0.01;
const COST_SITE = { grand_boule: 'fixture' };
const DUTY_CYCLE = {};
const os = { loadavg: () => [1] };

${statisticalHelpers}
${reporter}

async function exercise() {
    const sampleCount = 20_000;
    const payload = {
        results: [{
            id: 'grand_boule',
            label: 'Grand Boule',
            note: 'fixture',
            samplesTicks: Array.from({ length: sampleCount }, () => 20_000),
            segmentIndex: Array.from({ length: sampleCount }, () => 2),
            segmentRates: [100_000, 0, 200_000, 400_000],
            harnessFloorTicks: [20_000],
            warmupTotalTicks: 80_000_000,
            mainThreadWallMs: 2_400,
            timedStartedAtMs: 0,
            timedFinishedAtMs: 20,
            warmVerify: { ok: true, detail: 'fixture' },
            lateVerify: { ok: true, detail: 'fixture' },
            zeroTickSamples: 0,
        }],
    };
    const machine = { platform: 'fixture' };
    const options = { json: null };
    const loadTimeline = [{ atMs: 10, load: 1 }];
    const calibrationAttempts = [2];
${analysis}
    const row = rows[0];
    console.log(JSON.stringify({
        id: row.id,
        calibrationAttempts: row.calibration.attempts,
        sampleCount: row.samplesMs.length,
        firstSampleMs: row.samplesMs[0],
        stats: {
            n: row.stats.n,
            floor: row.stats.floor,
            median: row.stats.median,
            p95: row.stats.p95,
        },
        medianTicksPerMs: row.calibration.medianTicksPerMs,
        timedTotalMs: row.timedTotalMs,
    }));
}

await exercise();
`;
}

/**
 * Drives the runner's own re-measure loop and spread gate over one row whose
 * attempt N measures the spread `attemptSpreads[N - 1]`, and prints what the
 * gate admitted or refused.
 */
function remeasureFixtureSource(): string {
    const source = readFileSync(runnerPath, 'utf8');
    const ceilings = extractBetween(
        source,
        'const MAX_CALIBRATION_SPREAD_PCT = ',
        '/**\n * Fraction of samples that may read zero ticks'
    );
    const statisticalHelpers = extractBetween(source, 'function quantile(', 'function machineRecord(');
    return `
const FLOOR_QUANTILE = 0.01;
${ceilings}
${statisticalHelpers}

const attemptSpreads = JSON.parse(process.argv[2]);
const rowFor = (attempt) => {
    const spread = attemptSpreads[attempt - 1];
    if (spread === undefined) {
        throw new Error('no fixture spread for attempt ' + attempt);
    }
    return { id: 'bacteria_smudge', attempt, segmentRates: [100_000, 100_000, 100_000 * (1 + spread / 100)] };
};
const remeasured = [];
const { row, attempts } = await measureWithinCalibrationCeiling(rowFor(1), async (previous, attempt) => {
    remeasured.push({ previousAttempt: previous.attempt, attempt });
    return rowFor(attempt);
});
const spreadPct = calibrationSpreadPct(row.segmentRates);
console.log(JSON.stringify({
    maxAttempts: MAX_CALIBRATION_ATTEMPTS,
    measuredAttempt: row.attempt,
    attempts,
    remeasured,
    spreadPct,
    refusal: calibrationSpreadRefusal({ id: row.id, calibration: { spreadPct, attempts } }),
}));
`;
}

export function runRemeasure(attemptSpreads: readonly number[]): unknown {
    const directory = createTemporaryDirectory('sourdaw-quantum-remeasure-');
    const programPath = join(directory, 'runner-remeasure.mjs');
    writeFileSync(programPath, remeasureFixtureSource());

    const result = spawnSync(process.execPath, [programPath, JSON.stringify(attemptSpreads)], { encoding: 'utf8' });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const outcome: unknown = JSON.parse(result.stdout);
    return outcome;
}

/**
 * Drives the runner's own post-measurement wiring — `remeasureDriftingRows`
 * against a stub page, the substitution into `payload.results` and
 * `calibrationAttempts`, the row analysis and the gates loop — over a
 * three-row first pass in non-alphabetical order:
 *
 * - `toaster` is within the ceiling, with unsorted rates whose median differs
 *   from their minimum (spread 80% against the median, 160% against the min);
 * - `bacteria_smudge` is over the ceiling on its first pass and then follows
 *   the variant's re-measure queue;
 * - `gluten` sits exactly at the ceiling, so it is neither re-measured nor
 *   refused.
 *
 * The stub serves a re-measure only from that row's queue, answering an empty
 * `deviceIds` with every row as the page does, so re-measuring the wrong rows
 * throws.
 */
function runnerWiringFixtureSource(): string {
    const source = readFileSync(runnerPath, 'utf8');
    const constants = extractBetween(source, 'const STATIONARITY_TOLERANCE_PCT = ', '/**\n * @param {string[]} argv');
    const statisticalHelpers = extractBetween(source, 'function quantile(', 'function machineRecord(');
    const reporting = extractBetween(source, 'function sig2(', '/**\n * The reference project, defined here because');
    const wiring = extractBetween(
        source,
        '        const admitted = await remeasureDriftingRows(',
        '        payload.browser = browser.version();'
    );
    const analysis = extractBetween(
        source,
        '    const calibration = calibrateQuantumMeasurementPayload(payload);',
        '    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));'
    );
    const gates = extractBetween(
        source,
        '    // -- gates, all evaluated BEFORE anything is printed',
        '    if (failures.length > 0) {'
    );
    return `
import { writeFileSync } from 'node:fs';
import {
    calibrateQuantumMeasurementPayload,
    calibrationFailureReport,
} from ${JSON.stringify(helperUrl)};

const COST_SITE = {};
const DUTY_CYCLE = {};
const os = { loadavg: () => [1] };

${constants}
${statisticalHelpers}
${reporting}

const ROW_IDS = ['toaster', 'bacteria_smudge', 'gluten'];
const DRIFTING_REMEASURES = {
    settles: [[100_000, 100_000, 140_000]],
    stuck: [
        [100_000, 100_000, 270_000],
        [100_000, 100_000, 280_000],
        [100_000, 100_000, 290_000],
    ],
}[process.argv[2]];

const pageRow = (id, segmentRates, attempt) => ({
    id,
    label: id,
    note: id + ' attempt ' + attempt,
    samplesTicks: [20_000, 20_000, 20_000],
    segmentIndex: [0, 1, 2],
    segmentRates,
    harnessFloorTicks: [1_000],
    warmupTotalTicks: 0,
    mainThreadWallMs: 1_000,
    timedStartedAtMs: 0,
    timedFinishedAtMs: 20,
    warmVerify: { ok: true, detail: 'fixture' },
    lateVerify: { ok: true, detail: 'fixture' },
    zeroTickSamples: 0,
});

const remeasureQueues = {
    bacteria_smudge: DRIFTING_REMEASURES.map((segmentRates, index) => ({ segmentRates, attempt: index + 2 })),
};
const calls = [];
const page = {
    evaluate: async (_pageFunction, config) => {
        calls.push(config);
        const ids = config.deviceIds.length > 0 ? config.deviceIds : ROW_IDS;
        return {
            results: ids.map((id) => {
                const next = remeasureQueues[id]?.shift();
                if (next === undefined) {
                    throw new Error('unexpected re-measure of ' + id);
                }
                return pageRow(id, next.segmentRates, next.attempt);
            }),
        };
    },
};

async function exercise() {
    const tableConfig = { warmupQuanta: 4_000, measureQuanta: 20_000, segmentTargetMs: 1_000, deviceIds: [] };
    const payload = {
        pageCrossOriginIsolated: true,
        userAgent: 'fixture',
        results: [
            pageRow('toaster', [260_000, 100_000, 200_000], 1),
            pageRow('bacteria_smudge', [100_000, 100_000, 260_000], 1),
            pageRow('gluten', [100_000, 250_000, 100_000], 1),
        ],
    };
    let calibrationAttempts;
    const machine = { platform: 'fixture' };
    const options = { json: null };
    const loadTimeline = [{ atMs: 10, load: 1 }];
${wiring}
${analysis}
${gates}
    console.log(JSON.stringify({
        calls,
        calibrationAttempts,
        rows: rows.map((row) => ({
            id: row.id,
            note: row.note,
            spreadPct: row.calibration.spreadPct,
            attempts: row.calibration.attempts,
        })),
        failures,
    }));
}

await exercise();
`;
}

export function runRunnerWiring(variant: 'settles' | 'stuck'): { log: string[]; outcome: unknown } {
    const directory = createTemporaryDirectory('sourdaw-quantum-wiring-');
    const programPath = join(directory, 'runner-wiring.mjs');
    writeFileSync(programPath, runnerWiringFixtureSource());

    const result = spawnSync(process.execPath, [programPath, variant], { encoding: 'utf8' });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const lines = result.stdout.trim().split('\n');
    const outcome: unknown = JSON.parse(lines.at(-1) ?? '');
    return { log: lines.slice(0, -1), outcome };
}

export function input(overrides: Partial<QuantumMeasurementCalibrationInput> = {}): QuantumMeasurementCalibrationInput {
    return {
        deviceId: 'grand_boule',
        samplesTicks: [10_000, 20_000, 60_000],
        segmentIndex: [0, 1, 2],
        segmentRates: [100_000, 200_000, 300_000],
        ...overrides,
    };
}

export function expectRefusal(overrides: Partial<QuantumMeasurementCalibrationInput>) {
    const result = calibrateQuantumMeasurementRows([input(overrides)]);
    expect(result.status).toBe('refused');
    if (result.status !== 'refused') {
        throw new TypeError('Expected calibration refusal');
    }
    return result.failure;
}
