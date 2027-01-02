import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createServer } from 'vite';

import { type ScaleBuilderModule } from './project-scale/builderContract';
import { computeScrollSmoothness } from './project-scale/metrics';
import { type NativeScaleBenchResult, runNativeScaleBench } from './project-scale/nativeRunner';
import {
    DEFAULT_BUFFER_SIZES,
    DEFAULT_DURATION_BEATS,
    DEFAULT_SCALE_SEED,
    DEFAULT_SCALE_TRACK_COUNTS,
} from './project-scale/projectPlan';
import {
    appendMachineSeriesEntry,
    compareScaleRuns,
    detectMachineProfile,
    isMachineScaleSeries,
    isScaleRunRecord,
    SCALE_SERIES_SCHEMA,
    type ScaleComparisonResult,
    type ScaleRunRecord,
} from './project-scale/seriesStore';

type CliArgs = {
    subcommand: 'generate' | 'measure';
    tracks: number[];
    seed: number;
    bufferSizes: number[];
    durationSeconds: number;
    durationBeats: number;
    outDir: string | null;
    seriesDir: string | null;
    comparePath: string | null;
    tolerance: number;
    sharedMachineOverride: boolean | undefined;
    skipNative: boolean;
};

function parseCsvNumbers(raw: string, flag: string): number[] {
    const values: number[] = [];
    for (const rawPart of raw.split(',')) {
        const part = rawPart.trim();
        if (part.length === 0) {
            continue;
        }
        const parsed = Number(part);
        if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new Error(`Invalid positive integer '${part}' in ${flag}`);
        }
        values.push(parsed);
    }
    if (values.length === 0) {
        throw new Error(`${flag} must contain at least one value`);
    }
    return values;
}

function parsePositiveFinite(value: string, flag: string): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid ${flag} '${value}'`);
    }
    return parsed;
}

function parseNonNegativeInt(value: string, flag: string): number {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`Invalid ${flag} '${value}'`);
    }
    return parsed;
}

function parseSharedMachineFlag(value: string): boolean {
    if (value === 'true') {
        return true;
    }
    if (value === 'false') {
        return false;
    }
    throw new Error(`Invalid --shared-machine '${value}' (expected true|false)`);
}

function applyCliFlag(parsed: CliArgs, flag: string, value: string): void {
    switch (flag) {
        case '--tracks':
            parsed.tracks = parseCsvNumbers(value, '--tracks');
            return;
        case '--seed':
            parsed.seed = parseNonNegativeInt(value, '--seed');
            return;
        case '--buffer-sizes':
            parsed.bufferSizes = parseCsvNumbers(value, '--buffer-sizes');
            return;
        case '--duration-seconds':
            parsed.durationSeconds = parsePositiveFinite(value, '--duration-seconds');
            return;
        case '--duration-beats':
            parsed.durationBeats = parsePositiveFinite(value, '--duration-beats');
            return;
        case '--out':
            parsed.outDir = resolve(value);
            return;
        case '--series-dir':
            parsed.seriesDir = resolve(value);
            return;
        case '--compare':
            parsed.comparePath = resolve(value);
            return;
        case '--tolerance': {
            const tolerance = parsePositiveFinite(value, '--tolerance');
            if (tolerance > 1) {
                throw new Error(`Invalid --tolerance '${value}' (expected (0, 1])`);
            }
            parsed.tolerance = tolerance;
            return;
        }
        case '--shared-machine':
            parsed.sharedMachineOverride = parseSharedMachineFlag(value);
            return;
        default:
            throw new Error(`Unknown flag '${flag}'`);
    }
}

export function parseProjectScaleArgs(argv: readonly string[]): CliArgs {
    const [subcommand, ...rest] = argv;
    if (subcommand !== 'generate' && subcommand !== 'measure') {
        throw new Error('Usage: projectScale <generate|measure> [options]');
    }

    const parsed: CliArgs = {
        subcommand,
        tracks: [...DEFAULT_SCALE_TRACK_COUNTS],
        seed: DEFAULT_SCALE_SEED,
        bufferSizes: [...DEFAULT_BUFFER_SIZES],
        durationSeconds: 2,
        durationBeats: DEFAULT_DURATION_BEATS,
        outDir: null,
        seriesDir: null,
        comparePath: null,
        tolerance: 0.15,
        sharedMachineOverride: undefined,
        skipNative: false,
    };

    for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (flag === undefined) {
            continue;
        }
        if (flag === '--skip-native') {
            parsed.skipNative = true;
            continue;
        }
        const value = rest[index + 1];
        if (value === undefined) {
            throw new Error(`Missing value for ${flag}`);
        }
        index += 1;
        applyCliFlag(parsed, flag, value);
    }

    return parsed;
}

function loadBaselineForTrackCount(comparePath: string, trackCount: number): ScaleRunRecord {
    const raw: unknown = JSON.parse(readFileSync(comparePath, 'utf8'));
    if (isMachineScaleSeries(raw)) {
        const matching = raw.entries.filter((entry) => entry.trackCount === trackCount);
        const latest = matching[matching.length - 1];
        if (!latest) {
            throw new Error(`No baseline entry for trackCount=${String(trackCount)} in ${comparePath}`);
        }
        return latest;
    }
    if (!isScaleRunRecord(raw)) {
        throw new Error(`Invalid baseline record schema in ${comparePath}`);
    }
    if (raw.trackCount !== trackCount) {
        throw new Error(
            `Baseline trackCount mismatch in ${comparePath}: expected ${String(trackCount)}, found ${String(raw.trackCount)}`
        );
    }
    return raw;
}

function isScaleBuilderModule(value: unknown): value is ScaleBuilderModule {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const buildScaleProject: unknown = Reflect.get(value, 'buildScaleProject');
    const writeScaleProjectBundle: unknown = Reflect.get(value, 'writeScaleProjectBundle');
    return typeof buildScaleProject === 'function' && typeof writeScaleProjectBundle === 'function';
}

async function withScaleBuilder<TResult>(
    callback: (builder: ScaleBuilderModule) => Promise<TResult>
): Promise<TResult> {
    const server = await createServer({
        server: { middlewareMode: true },
        ssr: { noExternal: ['@grame/faustwasm'] },
        appType: 'custom',
        logLevel: 'silent',
    });
    try {
        const loaded: unknown = await server.ssrLoadModule('/src/app/__tests__/scale/buildScaleProject.ts');
        if (!isScaleBuilderModule(loaded)) {
            throw new Error('Failed to load scale project builder module exports');
        }
        const result = await callback(loaded);
        return result;
    } finally {
        await server.close();
    }
}

async function runGenerateSubcommand(args: CliArgs): Promise<number> {
    const baseOut = args.outDir ?? join(tmpdir(), 'sourdaw-project-scale', 'generated');
    const generated = await withScaleBuilder(async (builder) => {
        const tiers = [];
        for (const trackCount of args.tracks) {
            const built = await builder.buildScaleProject({
                trackCount,
                seed: args.seed,
                durationBeats: args.durationBeats,
            });
            const tierDir = join(baseOut, `tier-${trackCount}`);
            const paths = builder.writeScaleProjectBundle(tierDir, built);
            tiers.push({
                trackCount,
                seed: args.seed,
                sdawBytes: built.sdawBytes.byteLength,
                loadTimeMs: built.loadTimeMs,
                ...paths,
            });
        }
        return tiers;
    });
    console.log(JSON.stringify({ subcommand: 'generate', tiers: generated }, null, 2));
    return 0;
}

async function runMeasureSubcommand(args: CliArgs): Promise<number> {
    const machine = detectMachineProfile({ sharedMachineOverride: args.sharedMachineOverride });
    const records: ScaleRunRecord[] = [];
    const comparisons: ScaleComparisonResult[] = [];

    const hasFailure = await withScaleBuilder(async (builder) => {
        let failed = false;
        for (const trackCount of args.tracks) {
            const built = await builder.buildScaleProject({
                trackCount,
                seed: args.seed,
                durationBeats: args.durationBeats,
            });
            if (args.outDir !== null) {
                builder.writeScaleProjectBundle(join(args.outDir, `tier-${trackCount}`), built);
            }

            let nativeResult: NativeScaleBenchResult | undefined;
            if (!args.skipNative) {
                nativeResult = runNativeScaleBench({
                    trackCount,
                    seed: args.seed,
                    bufferSizes: args.bufferSizes,
                    durationSeconds: args.durationSeconds,
                    sampleRate: built.plan.sampleRate,
                });
            }

            const record: ScaleRunRecord = {
                schemaVersion: SCALE_SERIES_SCHEMA,
                recordedAt: new Date().toISOString(),
                machine,
                trackCount,
                seed: args.seed,
                durationBeats: args.durationBeats,
                durationSeconds: args.durationSeconds,
                sampleRate: built.plan.sampleRate,
                sdawBytes: built.sdawBytes.byteLength,
                loadTimeMs: built.loadTimeMs,
                memory: built.memory,
                scroll: computeScrollSmoothness([], 'Browser scroll surface not attached in headless CLI run'),
            };
            if (nativeResult) {
                record.native = {
                    admittedTracks: nativeResult.admittedTracks,
                    refusedTracks: nativeResult.refusedTracks,
                    maxEngineTracks: nativeResult.maxEngineTracks,
                    engineCapacityExceeded: nativeResult.engineCapacityExceeded,
                    bufferSizes: nativeResult.bufferSizes,
                };
            }
            records.push(record);

            if (args.comparePath !== null) {
                const baseline = loadBaselineForTrackCount(args.comparePath, trackCount);
                const comparison = compareScaleRuns(baseline, record, { tolerance: args.tolerance });
                comparisons.push(comparison);
                if (!comparison.ok) {
                    failed = true;
                }
            }
            if (args.seriesDir !== null) {
                appendMachineSeriesEntry(args.seriesDir, record);
            }
        }
        return failed;
    });

    console.log(JSON.stringify({ subcommand: 'measure', machine, records, comparisons }, null, 2));
    return hasFailure ? 1 : 0;
}

export function runProjectScaleCli(argv: readonly string[]): Promise<number> {
    const args = parseProjectScaleArgs(argv);
    if (args.subcommand === 'generate') {
        return runGenerateSubcommand(args);
    }
    return runMeasureSubcommand(args);
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
    process.exitCode = await runProjectScaleCli(process.argv.slice(2));
}
