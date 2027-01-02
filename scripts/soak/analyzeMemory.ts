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
    slopeBytesPerHour: number | null;
    violations: SoakMemoryViolation[];
    warning: string | null;
};

const BYTES_PER_MIB = 1024 * 1024;
const MS_PER_HOUR = 3_600_000;
const MEMORY_ONSET_NOISE_BYTES = 1 * BYTES_PER_MIB;

export function formatMib(bytes: number): string {
    return `${(bytes / BYTES_PER_MIB).toFixed(2)} MiB`;
}

function computeLinearSlopeBytesPerHour(postReset: readonly SoakMinuteSample[]): number | null {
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
        sumY += sample.memory.heapUsedBytes;
    }
    const meanX = sumX / postReset.length;
    const meanY = sumY / postReset.length;
    let numerator = 0;
    let denominator = 0;
    for (const sample of postReset) {
        const dx = (sample.elapsedMs - first.elapsedMs) / MS_PER_HOUR - meanX;
        const dy = sample.memory.heapUsedBytes - meanY;
        numerator += dx * dy;
        denominator += dx * dx;
    }
    return denominator > 0 ? numerator / denominator : null;
}

function findPostResetGrowthViolation(
    postReset: readonly SoakMinuteSample[],
    field: 'rssBytes' | 'heapUsedBytes',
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
    let onsetIndex = breachIndex;
    while (onsetIndex > 1) {
        const prevDelta = deltas[onsetIndex - 1] ?? 0;
        const currDelta = deltas[onsetIndex] ?? 0;
        if (prevDelta <= MEMORY_ONSET_NOISE_BYTES || prevDelta > currDelta) {
            break;
        }
        onsetIndex -= 1;
    }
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
            message:
                `Post-new-project ${label} grew by ${formatMib(maxDelta)} ` +
                `(limit ${formatMib(limitBytes)}), starting in Hour ${String(onsetHour)} ` +
                `and breaching in Hour ${String(breachHour)}`,
        },
    };
}

function findSlopeOnsetHour(postReset: readonly SoakMinuteSample[], baselineHeapBytes: number): number {
    const deltas = postReset.map((sample) => sample.memory.heapUsedBytes - baselineHeapBytes);
    for (let index = 1; index < deltas.length; index += 1) {
        if ((deltas[index] ?? 0) <= MEMORY_ONSET_NOISE_BYTES) {
            continue;
        }
        let stayedPositive = true;
        for (let follow = index; follow < deltas.length; follow += 1) {
            if ((deltas[follow] ?? 0) <= 0) {
                stayedPositive = false;
                break;
            }
        }
        if (stayedPositive) {
            return postReset[index]?.hourIndex ?? 1;
        }
    }
    return postReset[1]?.hourIndex ?? 1;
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
            slopeBytesPerHour: null,
            violations: [],
            warning:
                'Fewer than 2 post-new-project checkpoints; post-reset memory leak check had insufficient baseline data',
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

    const slopeBytesPerHour = computeLinearSlopeBytesPerHour(postReset);
    const baseline = postReset[0];
    const last = postReset[postReset.length - 1];
    if (
        slopeBytesPerHour !== null &&
        heapResult.violation === null &&
        slopeBytesPerHour > maxSlopeBytesPerHour &&
        baseline &&
        last
    ) {
        const onsetHour = findSlopeOnsetHour(postReset, baseline.memory.heapUsedBytes);
        violations.push({
            metric: 'postResetMemorySlope',
            onsetHour,
            breachHour: last.hourIndex,
            observed: slopeBytesPerHour,
            limit: maxSlopeBytesPerHour,
            message:
                `Post-new-project heap slope reached ${formatMib(slopeBytesPerHour)}/hr ` +
                `(limit ${formatMib(maxSlopeBytesPerHour)}/hr), ` +
                `starting in Hour ${String(onsetHour)}`,
        });
    }

    return {
        rssGrowthBytes: rssResult.maxDelta,
        heapGrowthBytes: heapResult.maxDelta,
        slopeBytesPerHour,
        violations,
        warning: null,
    };
}
