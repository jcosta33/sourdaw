import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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
    return Object.fromEntries(Object.entries(value));
}

function finite(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`Whole-engine ${label} must be finite`);
    }
    return value;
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
    const rows = data.rows.map((row) => record(row, 'row'));
    let result: WholeEngineCapability = { status: 'established' };
    let audioTotal = 0;
    let workerTotal = 0;
    let largestSpike = 0;
    for (const [members, site] of [
        [AUDIO_MEMBERS, 'audio-thread'],
        [WORKER_MEMBERS, 'worker'],
    ] as const) {
        for (const [id, count] of members) {
            const matches = rows.filter((row) => row.id === id);
            if (matches.length !== 1 || matches[0]?.costSite !== site) {
                throw new Error(`Whole-engine reference row ${id} is missing, duplicated, or has the wrong cost site`);
            }
            const row = matches[0];
            const stats = record(row.stats, `${id} statistics`);
            const medianCost = finite(stats.median, `${id} median cost`);
            if (medianCost < 0) throw new Error(`Whole-engine reference row ${id} has negative cost`);
            if (site === 'worker') {
                workerTotal += medianCost * count;
            } else if (row.dutyCycle === null) {
                audioTotal += medianCost * count;
            } else {
                const duty = record(row.dutyCycle, `${id} duty cycle`);
                const mean = finite(duty.amortisedMeanMs, `${id} amortised cost`);
                const tick = finite(duty.tickCostMs, `${id} tick cost`);
                const idle = finite(duty.idleCostMs, `${id} idle cost`);
                if (mean < 0 || tick < 0 || idle < 0)
                    throw new Error(`Whole-engine reference row ${id} has negative cost`);
                audioTotal += mean * count;
                largestSpike = Math.max(largestSpike, tick - idle);
            }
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
            if (row.medianTrustworthy === false) {
                if (site === 'audio-thread') {
                    throw new Error(`Whole-engine audio median is unreliable: ${id}`);
                }
                result = { status: 'unestablished', worker: id, spreadPct: spread, thresholdPct: MEDIAN_TRUST_SPREAD };
            }
        }
    }
    if (audio !== audioTotal + largestSpike || worker !== workerTotal) {
        throw new Error('Whole-engine reference totals disagree with measured rows');
    }
    return result;
}
