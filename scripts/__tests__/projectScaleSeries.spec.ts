import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    appendMachineSeriesEntry,
    compareScaleRuns,
    detectMachineProfile,
    readMachineSeries,
    SCALE_SERIES_SCHEMA,
    type MachineProfile,
    type ScaleRunRecord,
} from '../project-scale/seriesStore';

function makeProfile(overrides: Partial<MachineProfile> = {}): MachineProfile {
    return {
        machineId: 'mach-local-0001',
        os: 'darwin',
        arch: 'arm64',
        cpuModel: 'Apple M3 Max',
        cpuCores: 16,
        totalMemoryBytes: 64 * 1024 * 1024 * 1024,
        sharedMachine: false,
        sharedMachineReason: null,
        ...overrides,
    };
}

function makeRecord(overrides: Partial<ScaleRunRecord> = {}): ScaleRunRecord {
    return {
        schemaVersion: SCALE_SERIES_SCHEMA,
        recordedAt: '2027-01-02T10:00:00.000Z',
        machine: makeProfile(),
        trackCount: 100,
        seed: 11028,
        durationBeats: 16,
        durationSeconds: 2,
        sampleRate: 48_000,
        sdawBytes: 120_000,
        loadTimeMs: 100,
        memory: {
            rssBytes: 200_000_000,
            heapUsedBytes: 80_000_000,
            heapTotalBytes: 110_000_000,
        },
        scroll: {
            measured: true,
            fps: 60,
            worstFrameMs: 16,
            droppedFrames: 0,
            totalFrames: 60,
        },
        native: {
            admittedTracks: 100,
            refusedTracks: 0,
            maxEngineTracks: 128,
            engineCapacityExceeded: false,
            bufferSizes: [
                {
                    blockFrames: 128,
                    sampleRate: 48_000,
                    budgetMs: (128 / 48_000) * 1000,
                    maxBlockMs: 1.0,
                    p95BlockMs: 0.8,
                    meanBlockMs: 0.5,
                    peakLoadRatio: 0.375,
                    dropoutCount: 0,
                    totalBlocks: 750,
                    wallClockMs: 375,
                    exportSpeedRatio: 5.33,
                },
            ],
        },
        ...overrides,
    };
}

describe('project-scale series storage and comparison', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('detects CI shared-machine environments and respects explicit overrides', () => {
        const local = detectMachineProfile({ env: {} });
        expect(local.machineId).toMatch(/^[0-9a-f]{16}$/);
        expect(local.sharedMachine).toBe(false);
        expect(local.sharedMachineReason).toBeNull();

        const ci = detectMachineProfile({ env: { GITHUB_ACTIONS: 'true' } });
        expect(ci.sharedMachine).toBe(true);
        expect(ci.sharedMachineReason).toBe('ci-env:GITHUB_ACTIONS');

        const forcedLocal = detectMachineProfile({ sharedMachineOverride: false, env: { CI: 'true' } });
        expect(forcedLocal.sharedMachine).toBe(false);
        expect(forcedLocal.sharedMachineReason).toBeNull();

        const forcedShared = detectMachineProfile({ sharedMachineOverride: true, env: {} });
        expect(forcedShared.sharedMachine).toBe(true);
        expect(forcedShared.sharedMachineReason).toBe('explicit-override');
    });

    it('persists and appends machine-keyed series files cleanly', () => {
        const dir = mkdtempSync(join(tmpdir(), 'sourdaw-scale-series-'));
        tempDirs.push(dir);

        expect(readMachineSeries(dir, 'mach-local-0001')).toBeNull();

        const first = makeRecord({ loadTimeMs: 100 });
        const second = makeRecord({ loadTimeMs: 108 });
        appendMachineSeriesEntry(dir, first);
        const result = appendMachineSeriesEntry(dir, second);

        expect(result.series.entries).toHaveLength(2);
        const reread = readMachineSeries(dir, 'mach-local-0001');
        expect(reread?.schemaVersion).toBe(SCALE_SERIES_SCHEMA);
        expect(reread?.entries.map((entry) => entry.loadTimeMs)).toEqual([100, 108]);
    });

    it('passes within tolerance, flags regressions, and refuses cross-machine comparisons', () => {
        const baseline = makeRecord();
        const withinTolerance = makeRecord({
            loadTimeMs: 112,
            memory: { rssBytes: 220_000_000, heapUsedBytes: 85_000_000, heapTotalBytes: 115_000_000 },
            scroll: { measured: true, fps: 54, worstFrameMs: 16, droppedFrames: 0, totalFrames: 60 },
        });
        expect(compareScaleRuns(baseline, withinTolerance, { tolerance: 0.15 })).toMatchObject({
            ok: true,
            status: 'pass',
            regressions: [],
        });

        const regressed = makeRecord({
            loadTimeMs: 130,
            native: {
                admittedTracks: 100,
                refusedTracks: 0,
                maxEngineTracks: 128,
                engineCapacityExceeded: false,
                bufferSizes: [
                    {
                        blockFrames: 128,
                        sampleRate: 48_000,
                        budgetMs: (128 / 48_000) * 1000,
                        maxBlockMs: 1.5,
                        p95BlockMs: 1.1,
                        meanBlockMs: 0.8,
                        peakLoadRatio: 0.56,
                        dropoutCount: 1,
                        totalBlocks: 750,
                        wallClockMs: 550,
                        exportSpeedRatio: 3.6,
                    },
                ],
            },
        });
        const regressedResult = compareScaleRuns(baseline, regressed, { tolerance: 0.15 });
        expect(regressedResult.ok).toBe(false);
        expect(regressedResult.status).toBe('regressed');
        expect(regressedResult.regressions.map((item) => item.metric)).toEqual([
            'loadTimeMs',
            'native.buffer[128].peakLoadRatio',
            'native.buffer[128].exportSpeedRatio',
            'native.buffer[128].dropoutCount',
        ]);

        const foreignMachine = makeRecord({
            machine: makeProfile({ machineId: 'mach-ci-9999' }),
        });
        const crossMachine = compareScaleRuns(baseline, foreignMachine);
        expect(crossMachine.ok).toBe(false);
        expect(crossMachine.status).toBe('refused-cross-machine');
        expect(() => compareScaleRuns(baseline, baseline, { tolerance: 0 })).toThrow();
        expect(() => compareScaleRuns(baseline, baseline, { tolerance: 1.5 })).toThrow();
    });
});
