import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildScaleProject, writeScaleProjectBundle } from './project-scale/buildScaleProject';
import { computeScrollSmoothness } from './project-scale/metrics';
import { runNativeScaleBench } from './project-scale/nativeRunner';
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
    const values = raw
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
        .map((part) => {
            const parsed = Number(part);
            if (!Number.isInteger(parsed) || parsed <= 0) {
                throw new Error(`Invalid positive integer '${part}' in ${flag}`);
            }
            return parsed;
        });
    if (values.length === 0) {
        throw new Error(`${flag} must contain at least one value`);
    }
    return values;
}

function readNextArg(argv: readonly string[], index: number, flag: string): string {
    const value = argv[index + 1];
    if (value === undefined) {
        throw new Error(`Missing value for ${flag}`);
    }
    return value;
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
        const value = readNextArg(rest, index, flag);
        index += 1;
        switch (flag) {
            case '--tracks':
                parsed.tracks = parseCsvNumbers(value, '--tracks');
                break;
            case '--seed':
                parsed.seed = Number(value);
                if (!Number.isInteger(parsed.seed) || parsed.seed < 0) {
                    throw new Error(`Invalid --seed '${value}'`);
                }
                break;
            case '--buffer-sizes':
                parsed.bufferSizes = parseCsvNumbers(value, '--buffer-sizes');
                break;
            case '--duration-seconds':
                parsed.durationSeconds = Number(value);
                if (!Number.isFinite(parsed.durationSeconds) || parsed.durationSeconds <= 0) {
                    throw new Error(`Invalid --duration-seconds '${value}'`);
                }
                break;
            case '--duration-beats':
                parsed.durationBeats = Number(value);
                if (!Number.isFinite(parsed.durationBeats) || parsed.durationBeats <= 0) {
                    throw new Error(`Invalid --duration-beats '${value}'`);
                }
                break;
            case '--out':
                parsed.outDir = resolve(value);
                break;
            case '--series-dir':
                parsed.seriesDir = resolve(value);
                break;
            case '--compare':
                parsed.comparePath = resolve(value);
                break;
            case '--tolerance':
                parsed.tolerance = Number(value);
                if (!Number.isFinite(parsed.tolerance) || parsed.tolerance <= 0 || parsed.tolerance > 1) {
                    throw new Error(`Invalid --tolerance '${value}' (expected (0, 1])`);
                }
                break;
            case '--shared-machine':
                if (value === 'true') {
                    parsed.sharedMachineOverride = true;
                } else if (value === 'false') {
                    parsed.sharedMachineOverride = false;
                } else {
                    throw new Error(`Invalid --shared-machine '${value}' (expected true|false)`);
                }
                break;
            default:
                throw new Error(`Unknown flag '${flag}'`);
        }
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
    return raw;
}

export async function runProjectScaleCli(argv: readonly string[]): Promise<number> {
    const args = parseProjectScaleArgs(argv);

    if (args.subcommand === 'generate') {
        const baseOut = args.outDir ?? resolve('.agents/artifacts/sourdaw/project-scale/generated');
        const generated = [];
        for (const trackCount of args.tracks) {
            const built = await buildScaleProject({
                trackCount,
                seed: args.seed,
                durationBeats: args.durationBeats,
            });
            const tierDir = join(baseOut, `tier-${trackCount}`);
            const paths = writeScaleProjectBundle(tierDir, built);
            generated.push({
                trackCount,
                seed: args.seed,
                sdawBytes: built.sdawBytes.byteLength,
                loadTimeMs: built.loadTimeMs,
                ...paths,
            });
        }
        console.log(JSON.stringify({ subcommand: 'generate', tiers: generated }, null, 2));
        return 0;
    }

    const machine = detectMachineProfile({ sharedMachineOverride: args.sharedMachineOverride });
    const records: ScaleRunRecord[] = [];
    const comparisons: ScaleComparisonResult[] = [];
    let hasFailure = false;

    for (const trackCount of args.tracks) {
        const built = await buildScaleProject({
            trackCount,
            seed: args.seed,
            durationBeats: args.durationBeats,
        });
        if (args.outDir !== null) {
            writeScaleProjectBundle(join(args.outDir, `tier-${trackCount}`), built);
        }

        const nativeResult = args.skipNative
            ? undefined
            : runNativeScaleBench({
                  trackCount,
                  seed: args.seed,
                  bufferSizes: args.bufferSizes,
                  durationSeconds: args.durationSeconds,
                  sampleRate: built.plan.sampleRate,
              });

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

        if (args.seriesDir !== null) {
            appendMachineSeriesEntry(args.seriesDir, record);
        }
        if (args.comparePath !== null) {
            const baseline = loadBaselineForTrackCount(args.comparePath, trackCount);
            const comparison = compareScaleRuns(baseline, record, { tolerance: args.tolerance });
            comparisons.push(comparison);
            if (!comparison.ok) {
                hasFailure = true;
            }
        }
    }

    console.log(JSON.stringify({ subcommand: 'measure', machine, records, comparisons }, null, 2));
    return hasFailure ? 1 : 0;
}

const isEntrypoint =
    process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
    process.exitCode = await runProjectScaleCli(process.argv.slice(2));
}
