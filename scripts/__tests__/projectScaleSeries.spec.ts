import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { parseNativeScaleBenchJson } from '../project-scale/nativeRunner';
import {
    appendMachineSeriesEntry,
    compareScaleRuns,
    detectMachineProfile,
    readMachineSeries,
    SCALE_SERIES_SCHEMA,
    type MachineProfile,
    type ScaleRunRecord,
} from '../project-scale/seriesStore';
import { parseProjectScaleArgs } from '../projectScale';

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

describe('project-scale series storage, comparison, and CLI parsing', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('detects CI shared-machine environments, ignores falsy CI flags, and honors overrides', () => {
        const local = detectMachineProfile({ env: {} });
        expect(local.machineId).toMatch(/^[0-9a-f]{16}$/);
        expect(local.sharedMachine).toBe(false);
        expect(local.sharedMachineReason).toBeNull();

        for (const value of ['false', '0', '']) {
            const falsy = detectMachineProfile({ env: { CI: value } });
            expect(falsy.sharedMachine).toBe(false);
            expect(falsy.sharedMachineReason).toBeNull();
        }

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

    it('persists machine-keyed series files and rejects invalid or mismatched files', () => {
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

        writeFileSync(join(dir, 'bad-json.json'), '{not json', 'utf8');
        expect(() => readMachineSeries(dir, 'bad-json')).toThrow();

        writeFileSync(join(dir, 'bad-schema.json'), JSON.stringify({ schemaVersion: 'wrong' }), 'utf8');
        expect(() => readMachineSeries(dir, 'bad-schema')).toThrow();

        writeFileSync(
            join(dir, 'wrong-id.json'),
            JSON.stringify({ schemaVersion: SCALE_SERIES_SCHEMA, machine: makeProfile(), entries: [first] }),
            'utf8'
        );
        expect(() => readMachineSeries(dir, 'wrong-id')).toThrow();
    });

    it('passes on exact boundary, flags regressions, and refuses cross-machine or mismatched scenarios', () => {
        const baseline = makeRecord();
        const exactBoundary = makeRecord({
            loadTimeMs: 115,
            memory: { rssBytes: 230_000_000, heapUsedBytes: 85_000_000, heapTotalBytes: 115_000_000 },
            scroll: { measured: true, fps: 51, worstFrameMs: 16, droppedFrames: 0, totalFrames: 60 },
        });
        expect(compareScaleRuns(baseline, exactBoundary, { tolerance: 0.15 })).toMatchObject({
            ok: true,
            status: 'pass',
            regressions: [],
        });

        const regressed = makeRecord({
            loadTimeMs: 130,
            memory: { rssBytes: 260_000_000, heapUsedBytes: 95_000_000, heapTotalBytes: 130_000_000 },
            scroll: { measured: true, fps: 40, worstFrameMs: 24, droppedFrames: 4, totalFrames: 60 },
            native: {
                admittedTracks: 99,
                refusedTracks: 1,
                maxEngineTracks: 128,
                engineCapacityExceeded: true,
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
            'memory.rssBytes',
            'scroll.fps',
            'native.refusedTracks',
            'native.engineCapacityExceeded',
            'native.buffer[128].peakLoadRatio',
            'native.buffer[128].exportSpeedRatio',
            'native.buffer[128].dropoutCount',
        ]);

        const foreignMachine = makeRecord({ machine: makeProfile({ machineId: 'mach-ci-9999' }) });
        expect(compareScaleRuns(baseline, foreignMachine)).toMatchObject({
            ok: false,
            status: 'refused-cross-machine',
        });

        const differentScenario = makeRecord({ trackCount: 300 });
        expect(compareScaleRuns(baseline, differentScenario)).toMatchObject({
            ok: false,
            status: 'refused-mismatched-scenario',
        });

        expect(() => compareScaleRuns(baseline, baseline, { tolerance: 0 })).toThrow();
        expect(() => compareScaleRuns(baseline, baseline, { tolerance: 1.5 })).toThrow();
    });

    it('parses scale_bench JSON and validates malformed outputs', () => {
        const valid = parseNativeScaleBenchJson(
            JSON.stringify({
                tracksRequested: 30,
                admittedTracks: 30,
                refusedTracks: 0,
                maxEngineTracks: 128,
                engineCapacityExceeded: false,
                seed: 11028,
                sampleRate: 48_000,
                durationSeconds: 2,
                bufferSizes: [
                    {
                        blockFrames: 128,
                        sampleRate: 48_000,
                        budgetMs: 2.666667,
                        maxBlockMs: 0.8,
                        p95BlockMs: 0.6,
                        meanBlockMs: 0.4,
                        peakLoadRatio: 0.3,
                        dropoutCount: 0,
                        totalBlocks: 750,
                        wallClockMs: 300,
                        exportSpeedRatio: 6.67,
                    },
                ],
            })
        );
        expect(valid.admittedTracks).toBe(30);
        expect(valid.bufferSizes).toHaveLength(1);
        expect(() => parseNativeScaleBenchJson('{}')).toThrow();
        expect(() => parseNativeScaleBenchJson(JSON.stringify({ bufferSizes: [] }))).toThrow();
    });

    it('parses CLI arguments with defaults, explicit flags, and rejects invalid flags', () => {
        const defaults = parseProjectScaleArgs(['generate']);
        expect(defaults.subcommand).toBe('generate');
        expect(defaults.tracks).toEqual([30, 100, 300]);
        expect(defaults.seed).toBe(11028);
        expect(defaults.bufferSizes).toEqual([64, 128, 256, 512]);
        expect(defaults.tolerance).toBe(0.15);

        const custom = parseProjectScaleArgs([
            'measure',
            '--tracks',
            '12,24',
            '--seed',
            '42',
            '--buffer-sizes',
            '128,256',
            '--duration-seconds',
            '1.5',
            '--tolerance',
            '0.2',
            '--shared-machine',
            'true',
            '--skip-native',
        ]);
        expect(custom.tracks).toEqual([12, 24]);
        expect(custom.seed).toBe(42);
        expect(custom.bufferSizes).toEqual([128, 256]);
        expect(custom.durationSeconds).toBe(1.5);
        expect(custom.tolerance).toBe(0.2);
        expect(custom.sharedMachineOverride).toBe(true);
        expect(custom.skipNative).toBe(true);

        expect(() => parseProjectScaleArgs(['unknown'])).toThrow();
        expect(() => parseProjectScaleArgs(['measure', '--bogus', '1'])).toThrow();
        expect(() => parseProjectScaleArgs(['measure', '--tolerance', '1.5'])).toThrow();
        expect(() => parseProjectScaleArgs(['measure', '--tracks'])).toThrow();
    });
});
