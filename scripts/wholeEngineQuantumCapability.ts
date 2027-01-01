import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { DUTY_CYCLE } from '../crates/daw-dsp/benches/wasm/deviceRecipes.js';

import { parseJsonWithUniqueKeys } from './strictJson.ts';

const BUDGET = (128 / 48_000) * 1000;
const MEDIAN_TRUST_SPREAD = 25;
const MAX_CALIBRATION_SPREAD = 150;
const AUDIO_MEMBERS = [
    ['grand_boule_ring_consumer', 1],
    ['fermenter', 1],
    ['levain', 1],
    ['toaster', 1],
    ['crumbs', 1],
    ['grinder', 1],
    ['knead', 1],
    ['bacteria', 1],
    ['proof', 1],
    ['gluten', 3],
    ['proof_chamber_plate', 1],
] as const;
const WORKER_MEMBERS = [['grand_boule', 1]] as const;

type RecordValue = Record<string, unknown>;
export type WholeEngineCapability =
    { status: 'established' } | { status: 'unestablished'; worker: string; spreadPct: number; thresholdPct: number };

function record(value: unknown, label: string): RecordValue {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`Whole-engine ${label} must be an object`);
    }
    return Object.fromEntries(Array.from(Object.entries(value), ([key, item]) => [key, item]));
}

function finite(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`Whole-engine ${label} must be finite`);
    }
    return value;
}

function validateCalibration(row: RecordValue, id: string): number {
    const calibration = record(row.calibration, `${id} calibration`);
    const segments = finite(calibration.segments, `${id} segments`);
    const min = finite(calibration.minTicksPerMs, `${id} minimum rate`);
    const median = finite(calibration.medianTicksPerMs, `${id} median rate`);
    const max = finite(calibration.maxTicksPerMs, `${id} maximum rate`);
    const spread = finite(calibration.spreadPct, `${id} spread`);
    if (
        !Number.isInteger(segments) ||
        segments < 1 ||
        min <= 0 ||
        min > median ||
        median > max ||
        spread < 0 ||
        spread > MAX_CALIBRATION_SPREAD ||
        (segments === 1 && (min !== median || median !== max))
    ) {
        throw new Error(`Whole-engine reference row ${id} has invalid calibration`);
    }
    const computed = ((max - min) / median) * 100;
    const trustworthy = computed <= MEDIAN_TRUST_SPREAD;
    if (computed !== spread || row.medianTrustworthy !== trustworthy) {
        throw new Error(`Whole-engine reference row ${id} has contradictory calibration`);
    }
    return spread;
}

type Cost = { median: number; floor: number; upper: number; spike: number; measurable: boolean; spread: number };

function nonnegative(value: unknown, label: string): number {
    const number = finite(value, label);
    if (number < 0) {
        throw new Error(`Whole-engine ${label} must be nonnegative`);
    }
    return number;
}

function validateDutyMean(
    count: number,
    id: string,
    period: number,
    tick: number,
    idle: number,
    mean: number
): { tolerance: number; idleCount: number } {
    const tickCount = Math.max(1, Math.round(count / period));
    const idleCount = count - tickCount;
    if (idleCount === 0 && idle !== 0) {
        throw new Error(`Whole-engine reference row ${id} has invalid idle cost`);
    }
    const expected = tick * (tickCount / count) + idle * (idleCount / count);
    // Both sorted and partitioned means use naive summation over at most count values.
    const gamma = (count * Number.EPSILON) / (1 - count * Number.EPSILON);
    const tolerance = (2 * gamma + 4 * Number.EPSILON) * Math.max(tick, idle);
    if (Math.abs(mean - expected) > tolerance) {
        throw new Error(`Whole-engine reference row ${id} has invalid duty mean`);
    }
    return { tolerance, idleCount };
}

function referencePopulation(
    row: RecordValue,
    stats: RecordValue,
    id: string
): { count: number; zeroFraction: number } {
    const count = finite(row.sampleCount, `${id} sample count`);
    const zeroTicks = finite(row.zeroTickSamples, `${id} zero ticks`);
    if (
        !Number.isSafeInteger(count) ||
        count < 1 ||
        count > 2 ** 32 - 1 ||
        stats.n !== count ||
        !Number.isInteger(zeroTicks) ||
        zeroTicks < 0 ||
        zeroTicks > count ||
        row.zeroFraction !== zeroTicks / count
    ) {
        throw new Error(`Whole-engine reference row ${id} has invalid population`);
    }
    return { count, zeroFraction: zeroTicks / count };
}

function rowCost(row: RecordValue, id: string): Cost {
    const stats = record(row.stats, `${id} statistics`);
    const { count, zeroFraction } = referencePopulation(row, stats, id);
    const median = nonnegative(stats.median, `${id} median`);
    const floor = nonnegative(stats.floor, `${id} floor`);
    if (floor > median || row.floorMeasurable !== (floor > 0 && zeroFraction <= 0.01)) {
        throw new Error(`Whole-engine reference row ${id} has invalid floor evidence`);
    }
    const measurable = row.floorMeasurable === true;
    const recipe = DUTY_CYCLE[id];
    const spread = validateCalibration(row, id);
    if (row.dutyCycleSource !== (recipe === undefined ? null : recipe.source)) {
        throw new Error(`Whole-engine reference row ${id} has invalid duty source`);
    }
    if (recipe === undefined && row.dutyCycle === null) {
        return { median, floor, upper: median, spike: 0, measurable, spread };
    }
    if (recipe === undefined || row.dutyCycle === null) {
        throw new Error(`Whole-engine reference row ${id} has invalid duty cycle`);
    }
    const duty = record(row.dutyCycle, `${id} duty cycle`);
    if (duty.periodQuanta !== recipe.periodQuanta) {
        throw new Error(`Whole-engine reference row ${id} has invalid duty period`);
    }
    const dutyFloor = nonnegative(duty.amortisedFloorMs, `${id} amortised floor`);
    const tickFloor = nonnegative(duty.tickFloorMs, `${id} tick floor`);
    const idleFloor = nonnegative(duty.idleFloorMs, `${id} idle floor`);
    const upper = nonnegative(duty.amortisedMeanMs, `${id} amortised cost`);
    const tick = nonnegative(duty.tickCostMs, `${id} tick cost`);
    const idle = nonnegative(duty.idleCostMs, `${id} idle cost`);
    const { tolerance, idleCount } = validateDutyMean(count, id, recipe.periodQuanta, tick, idle, upper);
    if (
        tickFloor > tick + tolerance ||
        idleFloor > idle + tolerance ||
        (idleCount === 0 && idleFloor !== 0) ||
        (idleCount > 0 && idle > tickFloor + tolerance) ||
        dutyFloor !== idleFloor + (tickFloor - idleFloor) / recipe.periodQuanta ||
        dutyFloor > upper + tolerance
    ) {
        throw new Error(`Whole-engine reference row ${id} has invalid duty floor`);
    }
    return { median, floor: dutyFloor, upper, spike: tick - idle, measurable, spread };
}

function referenceRow(rows: RecordValue[], id: string, site: string): RecordValue {
    const matches = rows.filter((row) => row.id === id);
    if (matches.length !== 1 || matches[0]?.costSite !== site) {
        throw new Error(`Whole-engine reference row ${id} is missing, duplicated, or has the wrong cost site`);
    }
    return matches[0];
}

function assessReference(rows: RecordValue[], project: RecordValue): WholeEngineCapability {
    let audioTotal = 0;
    let audioFloor = 0;
    let spike = 0;
    const partial: string[] = [];
    for (const [id, count] of AUDIO_MEMBERS) {
        const row = referenceRow(rows, id, 'audio-thread');
        const cost = rowCost(row, id);
        if (row.medianTrustworthy === false) {
            throw new Error(`Whole-engine audio median is unreliable: ${id}`);
        }
        audioTotal += cost.upper * count;
        spike = Math.max(spike, cost.spike);
        if (cost.measurable) {
            audioFloor += cost.floor * count;
        } else {
            partial.push(id);
        }
    }
    let workerTotal = 0;
    let workerFloor = 0;
    let result: WholeEngineCapability = { status: 'established' };
    for (const [id, count] of WORKER_MEMBERS) {
        const row = referenceRow(rows, id, 'worker');
        const cost = rowCost(row, id);
        workerTotal += cost.median * count;
        workerFloor += cost.floor * count;
        if (row.medianTrustworthy === false) {
            result = { status: 'unestablished', worker: id, spreadPct: cost.spread, thresholdPct: MEDIAN_TRUST_SPREAD };
        }
    }
    if (
        project.audioWorstQuantumUpperMs !== audioTotal + spike ||
        project.audioUpperBoundMs !== audioTotal ||
        project.workerMedianMs !== workerTotal ||
        project.audioFloorMs !== audioFloor ||
        project.workerFloorMs !== workerFloor ||
        JSON.stringify(project.audioFloorPartialFrom) !== JSON.stringify(partial)
    ) {
        throw new Error('Whole-engine reference totals disagree with measured rows');
    }
    return result;
}

export function assessWholeEngineQuantumCapability(root: string): WholeEngineCapability {
    const path = resolve(root, 'crates/daw-dsp/benches/quantum-cost-table.json');
    const data = record(parseJsonWithUniqueKeys<unknown>(readFileSync(path, 'utf8'), path), 'measurement');
    const project = record(data.referenceProject, 'reference project');
    const audio = finite(project.audioWorstQuantumUpperMs, 'audio upper bound');
    const worker = finite(project.workerMedianMs, 'worker median');
    if (data.budgetMs !== BUDGET || audio < 0 || audio >= BUDGET || worker < 0 || worker >= BUDGET) {
        throw new Error('Whole-engine measured reference project exceeds its render budget');
    }
    if (
        JSON.stringify(project.audioThread) !== JSON.stringify(AUDIO_MEMBERS) ||
        JSON.stringify(project.worker) !== JSON.stringify(WORKER_MEMBERS) ||
        !Array.isArray(data.rows)
    ) {
        throw new Error('Whole-engine reference project membership is invalid');
    }
    return assessReference(
        data.rows.map((row) => record(row, 'row')),
        project
    );
}
