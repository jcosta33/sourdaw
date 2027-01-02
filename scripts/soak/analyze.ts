import { analyzePostResetMemory, formatMib } from './analyzeMemory';
import { type SoakEngine, type SoakMinuteSample } from './telemetry';

export type SoakThresholds = {
    maxPostResetMemoryGrowthBytes: number;
    maxPostResetMemorySlopeBytesPerHour: number;
    maxClockAudioDriftMs: number;
    maxDropoutsPerMinute: number;
    maxTotalDropouts: number;
    maxUndoDurationMs: number;
    maxSaveDurationMs: number;
};

export const DEFAULT_SOAK_THRESHOLDS: Readonly<SoakThresholds> = {
    maxPostResetMemoryGrowthBytes: 64 * 1024 * 1024,
    maxPostResetMemorySlopeBytesPerHour: 16 * 1024 * 1024,
    maxClockAudioDriftMs: 50,
    maxDropoutsPerMinute: 0,
    maxTotalDropouts: 0,
    maxUndoDurationMs: 250,
    maxSaveDurationMs: 2_000,
};

export type SoakViolationMetric =
    | 'postResetMemoryRss'
    | 'postResetMemoryHeap'
    | 'postResetMemorySlope'
    | 'clockAudioDrift'
    | 'dropouts'
    | 'undoDuration'
    | 'saveDuration';

export type SoakViolation = {
    metric: SoakViolationMetric;
    onsetHour: number;
    breachHour: number;
    observed: number;
    limit: number;
    message: string;
};

export type SoakSummary = {
    totalDropouts: number;
    maxDropoutsPerMinute: number;
    maxAbsClockAudioDriftMs: number;
    maxUndoDurationMs: number;
    maxSaveDurationMs: number;
    postResetRssGrowthBytes: number | null;
    postResetHeapGrowthBytes: number | null;
    postResetRssSlopeBytesPerHour: number | null;
    postResetHeapSlopeBytesPerHour: number | null;
};

export type SoakAnalysisReport = {
    ok: boolean;
    mode: 'strict' | 'observe-only';
    engine: SoakEngine | 'mixed' | 'unknown';
    sampleCount: number;
    postResetSampleCount: number;
    durationMs: number;
    hoursObserved: number;
    thresholds: SoakThresholds;
    summary: SoakSummary;
    violations: SoakViolation[];
    warnings: string[];
};

export type AnalyzeSoakOptions = {
    thresholds?: Partial<SoakThresholds>;
    observeOnly?: boolean;
};

const DRIFT_ONSET_NOISE_MS = 5;

function formatOptionalMib(bytes: number | null): string {
    return bytes === null ? 'n/a' : formatMib(bytes);
}

function resolveEngine(samples: readonly SoakMinuteSample[]): SoakEngine | 'mixed' | 'unknown' {
    if (samples.length === 0) {
        return 'unknown';
    }
    const first = samples[0]?.engine;
    if (!first) {
        return 'unknown';
    }
    for (const sample of samples) {
        if (sample.engine !== first) {
            return 'mixed';
        }
    }
    return first;
}

function analyzeClockDrift(
    ordered: readonly SoakMinuteSample[],
    maxDriftMs: number,
    violations: SoakViolation[]
): number {
    let maxAbsDriftMs = 0;
    let breachIndex = -1;
    for (let index = 0; index < ordered.length; index += 1) {
        const sample = ordered[index];
        if (!sample) {
            continue;
        }
        const absDrift = Math.abs(sample.clockAudioDriftMs);
        if (absDrift > maxAbsDriftMs) {
            maxAbsDriftMs = absDrift;
        }
        if (breachIndex === -1 && absDrift > maxDriftMs) {
            breachIndex = index;
        }
    }
    if (breachIndex === -1) {
        return maxAbsDriftMs;
    }
    const breachSample = ordered[breachIndex];
    if (!breachSample) {
        return maxAbsDriftMs;
    }
    const sign = Math.sign(breachSample.clockAudioDriftMs);
    let onsetIndex = breachIndex;
    while (onsetIndex > 0) {
        const prev = ordered[onsetIndex - 1];
        const curr = ordered[onsetIndex];
        if (!prev || !curr) {
            break;
        }
        const prevAbs = Math.abs(prev.clockAudioDriftMs);
        if (
            Math.sign(prev.clockAudioDriftMs) !== sign ||
            prevAbs <= DRIFT_ONSET_NOISE_MS ||
            prevAbs > Math.abs(curr.clockAudioDriftMs)
        ) {
            break;
        }
        onsetIndex -= 1;
    }
    const onsetHour = ordered[onsetIndex]?.hourIndex ?? breachSample.hourIndex;
    violations.push({
        metric: 'clockAudioDrift',
        onsetHour,
        breachHour: breachSample.hourIndex,
        observed: maxAbsDriftMs,
        limit: maxDriftMs,
        message: [
            `Clock-vs-audio drift reached ${maxAbsDriftMs.toFixed(1)} ms (limit ${String(maxDriftMs)} ms),`,
            `starting in Hour ${String(onsetHour)} and breaching in Hour ${String(breachSample.hourIndex)}`,
        ].join(' '),
    });
    return maxAbsDriftMs;
}

function analyzeDropouts(
    ordered: readonly SoakMinuteSample[],
    thresholds: SoakThresholds,
    violations: SoakViolation[]
): { totalDropouts: number; maxDropoutsPerMinute: number } {
    let totalDropouts = 0;
    let maxDropoutsPerMinute = 0;
    let perMinuteBreachHour: number | null = null;
    let firstDropoutHour: number | null = null;
    let totalBreachHour: number | null = null;

    for (const sample of ordered) {
        totalDropouts += sample.dropouts;
        if (sample.dropouts > maxDropoutsPerMinute) {
            maxDropoutsPerMinute = sample.dropouts;
        }
        if (firstDropoutHour === null && sample.dropouts > 0) {
            firstDropoutHour = sample.hourIndex;
        }
        if (perMinuteBreachHour === null && sample.dropouts > thresholds.maxDropoutsPerMinute) {
            perMinuteBreachHour = sample.hourIndex;
        }
        if (totalBreachHour === null && totalDropouts > thresholds.maxTotalDropouts) {
            totalBreachHour = sample.hourIndex;
        }
    }

    if (perMinuteBreachHour !== null) {
        violations.push({
            metric: 'dropouts',
            onsetHour: perMinuteBreachHour,
            breachHour: perMinuteBreachHour,
            observed: maxDropoutsPerMinute,
            limit: thresholds.maxDropoutsPerMinute,
            message: [
                `Audio dropouts peaked at ${String(maxDropoutsPerMinute)}/min`,
                `(limit ${String(thresholds.maxDropoutsPerMinute)}/min) in Hour ${String(perMinuteBreachHour)}`,
            ].join(' '),
        });
    } else if (totalBreachHour !== null) {
        const onsetHour = firstDropoutHour ?? totalBreachHour;
        violations.push({
            metric: 'dropouts',
            onsetHour,
            breachHour: totalBreachHour,
            observed: totalDropouts,
            limit: thresholds.maxTotalDropouts,
            message: [
                `Total audio dropouts reached ${String(totalDropouts)}`,
                `(limit ${String(thresholds.maxTotalDropouts)}), starting in Hour ${String(onsetHour)}`,
            ].join(' '),
        });
    }

    return { totalDropouts, maxDropoutsPerMinute };
}

function analyzeDurationLimit(
    ordered: readonly SoakMinuteSample[],
    field: 'undoDurationMs' | 'saveDurationMs',
    metric: 'undoDuration' | 'saveDuration',
    label: string,
    limitMs: number,
    violations: SoakViolation[]
): number {
    let maxMs = 0;
    let breachHour: number | null = null;
    for (const sample of ordered) {
        const value = sample[field];
        if (value > maxMs) {
            maxMs = value;
        }
        if (breachHour === null && value > limitMs) {
            breachHour = sample.hourIndex;
        }
    }
    if (breachHour !== null) {
        violations.push({
            metric,
            onsetHour: breachHour,
            breachHour,
            observed: maxMs,
            limit: limitMs,
            message: [
                `${label} peaked at ${maxMs.toFixed(1)} ms`,
                `(limit ${String(limitMs)} ms) in Hour ${String(breachHour)}`,
            ].join(' '),
        });
    }
    return maxMs;
}

export function analyzeSoakSamples(
    samples: readonly SoakMinuteSample[],
    options: AnalyzeSoakOptions = {}
): SoakAnalysisReport {
    const thresholds: SoakThresholds = {
        ...DEFAULT_SOAK_THRESHOLDS,
        ...options.thresholds,
    };
    const observeOnly = options.observeOnly === true;
    const ordered = [...samples].sort((left, right) => left.elapsedMs - right.elapsedMs);
    const warnings: string[] = [];

    if (ordered.length === 0) {
        warnings.push('No soak samples recorded');
    }

    const memoryStats = analyzePostResetMemory(
        ordered,
        thresholds.maxPostResetMemoryGrowthBytes,
        thresholds.maxPostResetMemorySlopeBytesPerHour
    );
    if (memoryStats.warning !== null) {
        warnings.push(memoryStats.warning);
    }

    const violations: SoakViolation[] = [...memoryStats.violations];
    const maxAbsClockAudioDriftMs = analyzeClockDrift(ordered, thresholds.maxClockAudioDriftMs, violations);
    const dropoutStats = analyzeDropouts(ordered, thresholds, violations);
    const maxUndoDurationMs = analyzeDurationLimit(
        ordered,
        'undoDurationMs',
        'undoDuration',
        'Undo latency',
        thresholds.maxUndoDurationMs,
        violations
    );
    const maxSaveDurationMs = analyzeDurationLimit(
        ordered,
        'saveDurationMs',
        'saveDuration',
        'Save latency',
        thresholds.maxSaveDurationMs,
        violations
    );

    const firstElapsed = ordered[0]?.elapsedMs ?? 0;
    const lastElapsed = ordered[ordered.length - 1]?.elapsedMs ?? 0;
    let hoursObserved = 0;
    for (const sample of ordered) {
        if (sample.hourIndex > hoursObserved) {
            hoursObserved = sample.hourIndex;
        }
    }
    const postResetSampleCount = ordered.filter((sample) => sample.memory.afterNewProject).length;

    return {
        ok: observeOnly ? true : violations.length === 0,
        mode: observeOnly ? 'observe-only' : 'strict',
        engine: resolveEngine(ordered),
        sampleCount: ordered.length,
        postResetSampleCount,
        durationMs: Math.max(0, lastElapsed - firstElapsed),
        hoursObserved,
        thresholds,
        summary: {
            totalDropouts: dropoutStats.totalDropouts,
            maxDropoutsPerMinute: dropoutStats.maxDropoutsPerMinute,
            maxAbsClockAudioDriftMs,
            maxUndoDurationMs,
            maxSaveDurationMs,
            postResetRssGrowthBytes: memoryStats.rssGrowthBytes,
            postResetHeapGrowthBytes: memoryStats.heapGrowthBytes,
            postResetRssSlopeBytesPerHour: memoryStats.rssSlopeBytesPerHour,
            postResetHeapSlopeBytesPerHour: memoryStats.heapSlopeBytesPerHour,
        },
        violations,
        warnings,
    };
}

export function formatSoakAnalysisReport(report: SoakAnalysisReport): string {
    const status = report.ok ? 'PASS' : 'FAIL';
    const summaryHeader = [
        `Soak report [${status}] mode=${report.mode} engine=${report.engine}`,
        `samples=${String(report.sampleCount)} postReset=${String(report.postResetSampleCount)}`,
        `hours=${String(report.hoursObserved)}`,
    ].join(' ');
    const totalDropouts = String(report.summary.totalDropouts);
    const maxDropoutsPerMin = String(report.summary.maxDropoutsPerMinute);
    const dropoutSummary = `total=${totalDropouts} max/min=${maxDropoutsPerMin}`;
    const undoMs = report.summary.maxUndoDurationMs.toFixed(2);
    const saveMs = report.summary.maxSaveDurationMs.toFixed(2);
    const rssGrowth = formatOptionalMib(report.summary.postResetRssGrowthBytes);
    const heapGrowth = formatOptionalMib(report.summary.postResetHeapGrowthBytes);
    const lines: string[] = [
        summaryHeader,
        `  Dropouts: ${dropoutSummary}`,
        `  Max |clock-audio drift|: ${report.summary.maxAbsClockAudioDriftMs.toFixed(2)} ms`,
        `  Max latency: undo=${undoMs} ms, save=${saveMs} ms`,
        `  Post-reset memory growth: rss=${rssGrowth}, heap=${heapGrowth}`,
    ];
    for (const warning of report.warnings) {
        lines.push(`  WARNING: ${warning}`);
    }
    for (const violation of report.violations) {
        lines.push(`  VIOLATION [${violation.metric}] (Hour ${String(violation.onsetHour)}): ${violation.message}`);
    }
    return lines.join('\n');
}
