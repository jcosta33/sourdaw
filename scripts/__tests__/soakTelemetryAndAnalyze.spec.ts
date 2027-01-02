import { describe, expect, it } from 'vitest';

import { analyzeSoakSamples, DEFAULT_SOAK_THRESHOLDS, formatSoakAnalysisReport } from '../soak/analyze';
import {
    computeHourIndex,
    formatSoakSampleLine,
    parseSoakLog,
    parseSoakSampleLine,
    readOpenFileDescriptorCount,
    SOAK_SCHEMA_VERSION,
    type SoakMinuteSample,
} from '../soak/telemetry';

const MIB = 1024 * 1024;
const MS_PER_HOUR = 3_600_000;

function makeSample(
    overrides: Partial<SoakMinuteSample> & { elapsedMs: number; cycleCount: number }
): SoakMinuteSample {
    const elapsedMs = overrides.elapsedMs;
    return {
        schemaVersion: SOAK_SCHEMA_VERSION,
        recordedAt: overrides.recordedAt ?? new Date(1_800_000_000_000 + elapsedMs).toISOString(),
        elapsedMs,
        hourIndex: overrides.hourIndex ?? computeHourIndex(elapsedMs),
        engine: overrides.engine ?? 'web',
        cycleCount: overrides.cycleCount,
        memory: overrides.memory ?? {
            rssBytes: 256 * MIB,
            heapUsedBytes: 128 * MIB,
            heapTotalBytes: 192 * MIB,
            afterNewProject: false,
        },
        openFiles: overrides.openFiles ?? 42,
        dropouts: overrides.dropouts ?? 0,
        clockAudioDriftMs: overrides.clockAudioDriftMs ?? 0.5,
        undoDurationMs: overrides.undoDurationMs ?? 12,
        saveDurationMs: overrides.saveDurationMs ?? 80,
    };
}

describe('soak telemetry codec', () => {
    it('computes 1-based hourIndex boundaries and rejects invalid elapsedMs', () => {
        expect(computeHourIndex(0)).toBe(1);
        expect(computeHourIndex(3_599_999)).toBe(1);
        expect(computeHourIndex(3_600_000)).toBe(2);
        expect(computeHourIndex(5 * MS_PER_HOUR + 100)).toBe(6);

        expect(() => computeHourIndex(-1)).toThrow('non-negative');
        expect(() => computeHourIndex(Number.NaN)).toThrow('finite');
    });

    it('round-trips JSONL samples and skips blank lines', () => {
        const sampleA = makeSample({ elapsedMs: 0, cycleCount: 0, engine: 'web', openFiles: 30 });
        const sampleB = makeSample({ elapsedMs: MS_PER_HOUR, cycleCount: 60, engine: 'native', openFiles: null });
        const logText = `${formatSoakSampleLine(sampleA)}\n\n${formatSoakSampleLine(sampleB)}\n`;

        const parsed = parseSoakLog(logText);
        expect(parsed).toEqual([sampleA, sampleB]);
    });

    it('rejects malformed lines, NaN, and unknown engines', () => {
        expect(() => parseSoakSampleLine('{bad json', 1)).toThrow('Line 1: invalid JSON');

        const valid = makeSample({ elapsedMs: 0, cycleCount: 0 });
        const unknownEngine = JSON.stringify({ ...valid, engine: 'wasm' });
        expect(() => parseSoakSampleLine(unknownEngine, 2)).toThrow('Line 2: field "engine"');

        const nonNumericDrift = JSON.stringify({ ...valid, clockAudioDriftMs: 'NaN' });
        expect(() => parseSoakSampleLine(nonNumericDrift, 3)).toThrow('Line 3: field "clockAudioDriftMs"');

        const badSchema = JSON.stringify({ ...valid, schemaVersion: 99 });
        expect(() => parseSoakSampleLine(badSchema, 4)).toThrow('Line 4: unsupported schemaVersion');
    });

    it('reads platform open file descriptor counts safely', () => {
        expect(readOpenFileDescriptorCount(() => ['0', '1', '2'], 'darwin')).toBe(3);
        expect(readOpenFileDescriptorCount(() => ['0', '1', '2', '3'], 'linux')).toBe(4);
        expect(readOpenFileDescriptorCount(() => ['0'], 'win32')).toBeNull();
        expect(
            readOpenFileDescriptorCount(() => {
                throw new Error('ENOENT');
            }, 'linux')
        ).toBeNull();
    });
});

describe('soak analyzer and thresholds', () => {
    it('ignores benign in-session undo-history growth when post-new-project checkpoints stay flat', () => {
        const samples: SoakMinuteSample[] = [];
        for (let hour = 0; hour < 6; hour += 1) {
            const baseMs = hour * MS_PER_HOUR;
            samples.push(
                makeSample({
                    elapsedMs: baseMs,
                    cycleCount: hour * 60,
                    memory: {
                        rssBytes: 256 * MIB + 2 * MIB,
                        heapUsedBytes: 128 * MIB + 1 * MIB,
                        heapTotalBytes: 256 * MIB,
                        afterNewProject: true,
                    },
                })
            );
            samples.push(
                makeSample({
                    elapsedMs: baseMs + 1_800_000,
                    cycleCount: hour * 60 + 30,
                    memory: {
                        rssBytes: 456 * MIB,
                        heapUsedBytes: 328 * MIB,
                        heapTotalBytes: 512 * MIB,
                        afterNewProject: false,
                    },
                })
            );
        }

        const report = analyzeSoakSamples(samples);
        expect(report.ok).toBe(true);
        expect(report.violations).toHaveLength(0);
        expect(report.postResetSampleCount).toBe(6);
        expect(report.summary.postResetRssGrowthBytes).toBe(0);
    });

    it('pinpoints exact onsetHour when post-new-project memory leaks across hours', () => {
        const postResetHeapMib = [128, 128, 140, 165, 200, 230];
        const samples = postResetHeapMib.map((heapMib, index) =>
            makeSample({
                elapsedMs: index * MS_PER_HOUR,
                cycleCount: index * 60,
                memory: {
                    rssBytes: 256 * MIB,
                    heapUsedBytes: heapMib * MIB,
                    heapTotalBytes: 320 * MIB,
                    afterNewProject: true,
                },
            })
        );

        const report = analyzeSoakSamples(samples);
        expect(report.ok).toBe(false);
        const heapViolation = report.violations.find((item) => item.metric === 'postResetMemoryHeap');
        expect(heapViolation).toBeDefined();
        expect(heapViolation?.onsetHour).toBe(3);
        expect(heapViolation?.breachHour).toBe(5);
        expect(heapViolation?.message).toContain('Hour 3');
    });

    it('detects sustained post-new-project memory slope exceeding MiB/hr limit', () => {
        const samples = [0, 1, 2, 3].map((hour) =>
            makeSample({
                elapsedMs: hour * MS_PER_HOUR,
                cycleCount: hour * 60,
                memory: {
                    rssBytes: 256 * MIB,
                    heapUsedBytes: (128 + hour * 20) * MIB,
                    heapTotalBytes: 256 * MIB,
                    afterNewProject: true,
                },
            })
        );

        const report = analyzeSoakSamples(samples);
        expect(report.ok).toBe(false);
        const slopeViolation = report.violations.find((item) => item.metric === 'postResetMemorySlope');
        expect(slopeViolation).toBeDefined();
        expect(slopeViolation?.onsetHour).toBe(2);
        expect(slopeViolation?.observed).toBeGreaterThan(DEFAULT_SOAK_THRESHOLDS.maxPostResetMemorySlopeBytesPerHour);
        expect(slopeViolation?.message).toContain('Hour 2');
    });

    it('detects delayed-onset heap slope and off-heap RSS-only slope leaks', () => {
        const delayedHeapMib = [128, 128, 150, 170, 190];
        const delayedSamples = delayedHeapMib.map((heapMib, index) =>
            makeSample({
                elapsedMs: index * MS_PER_HOUR,
                cycleCount: index * 60,
                memory: {
                    rssBytes: 256 * MIB,
                    heapUsedBytes: heapMib * MIB,
                    heapTotalBytes: 256 * MIB,
                    afterNewProject: true,
                },
            })
        );

        const delayedReport = analyzeSoakSamples(delayedSamples);
        expect(delayedReport.ok).toBe(false);
        const delayedSlope = delayedReport.violations.find((item) => item.metric === 'postResetMemorySlope');
        expect(delayedSlope?.onsetHour).toBe(3);
        expect(delayedSlope?.message).toContain('Hour 3');

        const rssSamples = [0, 1, 2, 3].map((hour) =>
            makeSample({
                elapsedMs: hour * MS_PER_HOUR,
                cycleCount: hour * 60,
                memory: {
                    rssBytes: (256 + hour * 20) * MIB,
                    heapUsedBytes: 128 * MIB,
                    heapTotalBytes: 192 * MIB,
                    afterNewProject: true,
                },
            })
        );

        const rssReport = analyzeSoakSamples(rssSamples);
        expect(rssReport.ok).toBe(false);
        const rssSlope = rssReport.violations.find((item) => item.metric === 'postResetMemorySlope');
        expect(rssSlope?.onsetHour).toBe(2);
        expect(rssSlope?.message).toContain('RSS slope');
        expect(rssReport.summary.postResetRssSlopeBytesPerHour).toBeGreaterThan(
            DEFAULT_SOAK_THRESHOLDS.maxPostResetMemorySlopeBytesPerHour
        );
        expect(rssReport.summary.postResetHeapSlopeBytesPerHour).toBe(0);
    });

    it('identifies clock-vs-audio drift onsetHour and breachHour', () => {
        const driftsMs = [1, 2, 3, 18, 62, 85];
        const samples = driftsMs.map((drift, index) =>
            makeSample({
                elapsedMs: index * MS_PER_HOUR,
                cycleCount: index * 60,
                clockAudioDriftMs: drift,
                memory: {
                    rssBytes: 256 * MIB,
                    heapUsedBytes: 128 * MIB,
                    heapTotalBytes: 192 * MIB,
                    afterNewProject: true,
                },
            })
        );

        const report = analyzeSoakSamples(samples);
        expect(report.ok).toBe(false);
        const driftViolation = report.violations.find((item) => item.metric === 'clockAudioDrift');
        expect(driftViolation).toBeDefined();
        expect(driftViolation?.onsetHour).toBe(4);
        expect(driftViolation?.breachHour).toBe(5);
        expect(driftViolation?.message).toContain('Hour 4');
    });

    it('flags dropout, undo latency, and save latency breaches with exact hours', () => {
        const flatMemory = {
            rssBytes: 256 * MIB,
            heapUsedBytes: 128 * MIB,
            heapTotalBytes: 192 * MIB,
            afterNewProject: true,
        };
        const samples = [
            makeSample({ elapsedMs: 0, cycleCount: 0, memory: flatMemory }),
            makeSample({ elapsedMs: MS_PER_HOUR, cycleCount: 60, dropouts: 2, memory: flatMemory }),
            makeSample({ elapsedMs: 3 * MS_PER_HOUR, cycleCount: 180, undoDurationMs: 310 }),
            makeSample({ elapsedMs: 4 * MS_PER_HOUR, cycleCount: 240, saveDurationMs: 2_500 }),
        ];

        const report = analyzeSoakSamples(samples);
        expect(report.ok).toBe(false);

        const dropout = report.violations.find((item) => item.metric === 'dropouts');
        const undoViolation = report.violations.find((item) => item.metric === 'undoDuration');
        const saveViolation = report.violations.find((item) => item.metric === 'saveDuration');

        expect(dropout?.onsetHour).toBe(2);
        expect(dropout?.message).toContain('Hour 2');
        expect(undoViolation?.onsetHour).toBe(4);
        expect(undoViolation?.message).toContain('Hour 4');
        expect(saveViolation?.onsetHour).toBe(5);
        expect(saveViolation?.message).toContain('Hour 5');
    });

    it('records all violations while returning ok=true in observe-only mode', () => {
        const samples = [
            makeSample({
                elapsedMs: MS_PER_HOUR,
                cycleCount: 60,
                dropouts: 1,
                clockAudioDriftMs: 75,
                undoDurationMs: 400,
                saveDurationMs: 3_000,
            }),
        ];

        const report = analyzeSoakSamples(samples, { observeOnly: true });
        expect(report.mode).toBe('observe-only');
        expect(report.ok).toBe(true);
        expect(report.violations.length).toBeGreaterThanOrEqual(4);
        expect(report.warnings.some((warning) => warning.includes('Fewer than 2 post-new-project checkpoints'))).toBe(
            true
        );

        const formatted = formatSoakAnalysisReport(report);
        expect(formatted).toContain('mode=observe-only');
        expect(formatted).toContain('VIOLATION [dropouts] (Hour 2)');
    });
});
