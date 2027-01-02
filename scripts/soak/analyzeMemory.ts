import { type SoakMinuteSample } from './telemetry';

export type SoakMemoryViolationMetric = 'postResetMemoryRss' | 'postResetMemoryHeap' | 'postResetMemorySlope';

export type SoakMemoryViolation = {
    metric: SoakMemoryViolationMetric;
    onsetHour: number;
    breachHour: number;
    observed: number;
    limit: number;
    message: string;
};

export type PostResetMemoryResult = {
    rssGrowthBytes: number | null;
    heapGrowthBytes: number | null;
    rssSlopeBytesPerHour: number | null;
    heapSlopeBytesPerHour: number | null;
    violations: SoakMemoryViolation[];
    warning: string | null;
};

type MemoryField = 'rssBytes' | 'heapUsedBytes';

const BYTES_PER_MIB = 1024 * 1024;
const MS_PER_HOUR = 3_600_000;
const MEMORY_ONSET_NOISE_BYTES = 1 * BYTES_PER_MIB;

export function formatMib(bytes: number): string {
    return `${(bytes / BYTES_PER_MIB).toFixed(2)} MiB`;
}

function findMonotonicOnsetIndex(deltas: readonly number[], startIndex: number): number {
    let onsetIndex = startIndex;
    while (onsetIndex > 1) {
        const prevDelta = deltas[onsetIndex - 1] ?? 0;
        const currDelta = deltas[onsetIndex] ?? 0;
        if (prevDelta <= MEMORY_ONSET_NOISE_BYTES || prevDelta > currDelta) {
            break;
        }
        onsetIndex -= 1;
    }
    return onsetIndex;
}

function computeLinearSlopeBytesPerHour(postReset: readonly SoakMinuteSample[], field: MemoryField): number | null {
    if (postReset.length < 3) {
        return null;
    }
    const first = postReset[0];
    const last = postReset[postReset.length - 1];
    if (!first || !last || last.elapsedMs - first.elapsedMs < MS_PER_HOUR) {
        return null;
    }
    let sumX = 0;
    let sumY = 0;
    for (const sample of postReset) {
        sumX += (sample.elapsedMs - first.elapsedMs) / MS_PER_HOUR;
        sumY += sample.memory[field];
    }
    const meanX = sumX / postReset.length;
    const meanY = sumY / postReset.length;
    let numerator = 0;
    let denominator = 0;
    for (const sample of postReset) {
        const dx = (sample.elapsedMs - first.elapsedMs) / MS_PER_HOUR - meanX;
        const dy = sample.memory[field] - meanY;
        numerator += dx * dy;
        denominator += dx * dx;
    }
    return denominator > 0 ? numerator / denominator : null;
}

function findPostResetGrowthViolation(
    postReset: readonly SoakMinuteSample[],
    field: MemoryField,
    metric: 'postResetMemoryRss' | 'postResetMemoryHeap',
    label: string,
    limitBytes: number
): { maxDelta: number; violation: SoakMemoryViolation | null } {
    const baseline = postReset[0];
    if (!baseline) {
        return { maxDelta: 0, violation: null };
    }
    const baselineValue = baseline.memory[field];
    const deltas = postReset.map((sample) => sample.memory[field] - baselineValue);
    let maxDelta = 0;
    let breachIndex = -1;
    for (let index = 1; index < deltas.length; index += 1) {
        const delta = deltas[index] ?? 0;
        if (delta > maxDelta) {
            maxDelta = delta;
        }
        if (breachIndex === -1 && delta > limitBytes) {
            breachIndex = index;
        }
    }
    if (breachIndex === -1) {
        return { maxDelta, violation: null };
    }
    const onsetIndex = findMonotonicOnsetIndex(deltas, breachIndex);
    const onsetHour = postReset[onsetIndex]?.hourIndex ?? 1;
    const breachHour = postReset[breachIndex]?.hourIndex ?? onsetHour;
    return {
        maxDelta,
        violation: {
            metric,
            onsetHour,
            breachHour,
            observed: maxDelta,
            limit: limitBytes,
            message: [
                `Post-new-project ${label} grew by ${formatMib(maxDelta)} (limit ${formatMib(limitBytes)}),`,
                `starting in Hour ${String(onsetHour)} and breaching in Hour ${String(breachHour)}`,
            ].join(' '),
        },
    };
}

function findSlopeOnsetHour(postReset: readonly SoakMinuteSample[], field: MemoryField, baselineValue: number): number {
    const deltas = postReset.map((sample) => sample.memory[field] - baselineValue);
    let peakIndex = deltas.length - 1;
    let peakDelta = deltas[peakIndex] ?? 0;
    for (let index = 1; index < deltas.length; index += 1) {
        const delta = deltas[index] ?? 0;
        if (delta > peakDelta) {
            peakDelta = delta;
            peakIndex = index;
        }
    }
    const onsetIndex = findMonotonicOnsetIndex(deltas, peakIndex);
    return postReset[onsetIndex]?.hourIndex ?? 1;
}

function checkMemorySlope(input: {
    postReset: readonly SoakMinuteSample[];
    field: MemoryField;
    label: string;
    hasGrowthViolation: boolean;
    maxSlopeBytesPerHour: number;
    slopeBytesPerHour: number | null;
    violations: SoakMemoryViolation[];
}): void {
    const baseline = input.postReset[0];
    const last = input.postReset[input.postReset.length - 1];
    if (
        input.hasGrowthViolation ||
        input.slopeBytesPerHour === null ||
        input.slopeBytesPerHour <= input.maxSlopeBytesPerHour ||
        !baseline ||
        !last
    ) {
        return;
    }
    const onsetHour = findSlopeOnsetHour(input.postReset, input.field, baseline.memory[input.field]);
    input.violations.push({
        metric: 'postResetMemorySlope',
        onsetHour,
        breachHour: last.hourIndex,
        observed: input.slopeBytesPerHour,
        limit: input.maxSlopeBytesPerHour,
        message: [
            `Post-new-project ${input.label} slope reached ${formatMib(input.slopeBytesPerHour)}/hr`,
            `(limit ${formatMib(input.maxSlopeBytesPerHour)}/hr), starting in Hour ${String(onsetHour)}`,
        ].join(' '),
    });
}

export function analyzePostResetMemory(
    ordered: readonly SoakMinuteSample[],
    maxGrowthBytes: number,
    maxSlopeBytesPerHour: number
): PostResetMemoryResult {
    const postReset = ordered.filter((sample) => sample.memory.afterNewProject);
    if (postReset.length < 2) {
        return {
            rssGrowthBytes: null,
            heapGrowthBytes: null,
            rssSlopeBytesPerHour: null,
            heapSlopeBytesPerHour: null,
            violations: [],
            warning: [
                'Fewer than 2 post-new-project checkpoints;',
                'post-reset memory leak check had insufficient baseline data',
            ].join(' '),
        };
    }

    const violations: SoakMemoryViolation[] = [];
    const rssResult = findPostResetGrowthViolation(
        postReset,
        'rssBytes',
        'postResetMemoryRss',
        'RSS',
        maxGrowthBytes
    );
    if (rssResult.violation !== null) {
        violations.push(rssResult.violation);
    }

    const heapResult = findPostResetGrowthViolation(
        postReset,
        'heapUsedBytes',
        'postResetMemoryHeap',
        'heap',
        maxGrowthBytes
    );
    if (heapResult.violation !== null) {
        violations.push(heapResult.violation);
    }

    const rssSlopeBytesPerHour = computeLinearSlopeBytesPerHour(postReset, 'rssBytes');
    const heapSlopeBytesPerHour = computeLinearSlopeBytesPerHour(postReset, 'heapUsedBytes');
    checkMemorySlope({
        postReset,
        field: 'rssBytes',
        label: 'RSS',
        hasGrowthViolation: rssResult.violation !== null,
        maxSlopeBytesPerHour,
        slopeBytesPerHour: rssSlopeBytesPerHour,
        violations,
    });
    checkMemorySlope({
        postReset,
        field: 'heapUsedBytes',
        label: 'heap',
        hasGrowthViolation: heapResult.violation !== null,
        maxSlopeBytesPerHour,
        slopeBytesPerHour: heapSlopeBytesPerHour,
        violations,
    });

    return {
        rssGrowthBytes: rssResult.maxDelta,
        heapGrowthBytes: heapResult.maxDelta,
        rssSlopeBytesPerHour,
        heapSlopeBytesPerHour,
        violations,
        warning: null,
    };
}
