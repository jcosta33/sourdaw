import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createServer } from 'vite';

import { DEFAULT_SCALE_SEED } from './project-scale/projectPlan';
import { analyzeSoakSamples, formatSoakAnalysisReport } from './soak/analyze';
import { createNativeSoakSession } from './soak/nativeSoakSession';
import { runSoak, sleepRealtimeMs, type SoakSessionAdapter } from './soak/runner';
import { createTempSoakWorkspace, type TempSoakWorkspace } from './soak/runtimeGuards';
import { type WebSoakSessionModule } from './soak/sessionContract';
import { parseSoakLog, type SoakEngine } from './soak/telemetry';

export type SoakRunCliArgs = {
    subcommand: 'run';
    engine: SoakEngine;
    durationMinutes: number;
    sampleIntervalSeconds: number;
    resetIntervalMinutes: number;
    tracks: number;
    seed: number;
    playWindowMs: number;
    recordSeconds: number;
    outPath: string | null;
    observeOnly: boolean;
    sleepPrevent: boolean;
};

export type SoakAnalyzeCliArgs = {
    subcommand: 'analyze';
    inPath: string;
    observeOnly: boolean;
};

export type SoakCliArgs = SoakRunCliArgs | SoakAnalyzeCliArgs;

function parsePositiveFinite(raw: string, flag: string): number {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid ${flag} '${raw}' (expected positive finite number)`);
    }
    return parsed;
}

function parsePositiveInt(raw: string, flag: string): number {
    const parsed = parsePositiveFinite(raw, flag);
    if (!Number.isInteger(parsed)) {
        throw new Error(`Invalid ${flag} '${raw}' (expected positive integer)`);
    }
    return parsed;
}

function parseNonNegativeInt(raw: string, flag: string): number {
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`Invalid ${flag} '${raw}' (expected non-negative integer)`);
    }
    return parsed;
}

function parseEngineFlag(raw: string): SoakEngine {
    if (raw === 'web' || raw === 'native') {
        return raw;
    }
    throw new Error(`Invalid --engine '${raw}' (expected web|native)`);
}

function applyRunValueFlag(parsed: SoakRunCliArgs, flag: string, value: string): void {
    switch (flag) {
        case '--engine':
            parsed.engine = parseEngineFlag(value);
            return;
        case '--duration-minutes':
            parsed.durationMinutes = parsePositiveFinite(value, '--duration-minutes');
            return;
        case '--sample-interval-seconds':
            parsed.sampleIntervalSeconds = parsePositiveFinite(value, '--sample-interval-seconds');
            return;
        case '--reset-interval-minutes':
            parsed.resetIntervalMinutes = parsePositiveFinite(value, '--reset-interval-minutes');
            return;
        case '--tracks':
            parsed.tracks = parsePositiveInt(value, '--tracks');
            return;
        case '--seed':
            parsed.seed = parseNonNegativeInt(value, '--seed');
            return;
        case '--play-window-ms':
            parsed.playWindowMs = parsePositiveFinite(value, '--play-window-ms');
            return;
        case '--record-seconds':
            parsed.recordSeconds = parsePositiveFinite(value, '--record-seconds');
            return;
        case '--out':
            parsed.outPath = resolve(value);
            return;
        default:
            throw new Error(`Unknown flag '${flag}'`);
    }
}

function parseRunArgs(rest: readonly string[]): SoakRunCliArgs {
    const parsed: SoakRunCliArgs = {
        subcommand: 'run',
        engine: 'web',
        durationMinutes: 360,
        sampleIntervalSeconds: 60,
        resetIntervalMinutes: 15,
        tracks: 30,
        seed: DEFAULT_SCALE_SEED,
        playWindowMs: 500,
        recordSeconds: 10,
        outPath: null,
        observeOnly: false,
        sleepPrevent: true,
    };

    for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (flag === undefined || flag === '--') {
            continue;
        }
        if (flag === '--observe-only') {
            parsed.observeOnly = true;
            continue;
        }
        if (flag === '--no-sleep-prevent') {
            parsed.sleepPrevent = false;
            continue;
        }
        const value = rest[index + 1];
        if (value === undefined) {
            throw new Error(`Missing value for ${flag}`);
        }
        index += 1;
        applyRunValueFlag(parsed, flag, value);
    }

    return parsed;
}

function parseAnalyzeArgs(rest: readonly string[]): SoakAnalyzeCliArgs {
    let inPath: string | null = null;
    let observeOnly = false;

    for (let index = 0; index < rest.length; index += 1) {
        const flag = rest[index];
        if (flag === undefined || flag === '--') {
            continue;
        }
        if (flag === '--observe-only') {
            observeOnly = true;
            continue;
        }
        if (flag === '--in') {
            const value = rest[index + 1];
            if (value === undefined) {
                throw new Error('Missing value for --in');
            }
            index += 1;
            inPath = resolve(value);
            continue;
        }
        throw new Error(`Unknown flag '${flag}'`);
    }

    if (inPath === null) {
        throw new Error('analyze requires --in <path>');
    }

    return { subcommand: 'analyze', inPath, observeOnly };
}

export function parseSoakArgs(argv: readonly string[]): SoakCliArgs {
    const [subcommand, ...rest] = argv;
    if (subcommand === 'run') {
        return parseRunArgs(rest);
    }
    if (subcommand === 'analyze') {
        return parseAnalyzeArgs(rest);
    }
    throw new Error('Usage: soakTest <run|analyze> [options]');
}

function isWebSoakSessionModule(value: unknown): value is WebSoakSessionModule {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    return typeof Reflect.get(value, 'createWebSoakSession') === 'function';
}

async function runAnalyzeSubcommand(args: SoakAnalyzeCliArgs): Promise<number> {
    const content = readFileSync(args.inPath, 'utf8');
    const samples = parseSoakLog(content);
    const report = analyzeSoakSamples(samples, { observeOnly: args.observeOnly });
    console.log(formatSoakAnalysisReport(report));
    return report.ok ? 0 : 1;
}

async function runSoakSubcommand(args: SoakRunCliArgs): Promise<number> {
    let workspace: TempSoakWorkspace | null = null;
    let server: Awaited<ReturnType<typeof createServer>> | null = null;

    try {
        workspace = createTempSoakWorkspace();
        server = await createServer({
            server: { middlewareMode: true },
            ssr: { noExternal: ['@grame/faustwasm'] },
            appType: 'custom',
            logLevel: 'silent',
        });

        const loaded: unknown = await server.ssrLoadModule('/src/app/__tests__/soak/webSoakSession.ts');
        if (!isWebSoakSessionModule(loaded)) {
            throw new Error('Failed to load web soak session module exports');
        }
        const webSession = await loaded.createWebSoakSession({
            projectPath: workspace.projectPath,
            sleepMs: sleepRealtimeMs,
            trackCount: args.tracks,
            seed: args.seed,
        });
        let session: SoakSessionAdapter = webSession;
        if (args.engine === 'native') {
            session = createNativeSoakSession({
                webSession,
                trackCount: args.tracks,
                seed: args.seed,
            });
        }

        const result = await runSoak({
            session,
            durationMs: args.durationMinutes * 60_000,
            sampleIntervalMs: args.sampleIntervalSeconds * 1_000,
            resetIntervalMs: args.resetIntervalMinutes * 60_000,
            playWindowMs: args.playWindowMs,
            recordSeconds: args.recordSeconds,
            outPath: args.outPath ?? undefined,
            observeOnly: args.observeOnly,
            sleepPrevent: args.sleepPrevent,
            workspace,
        });
        console.log(formatSoakAnalysisReport(result.report));
        return result.exitCode;
    } finally {
        workspace?.cleanup();
        await server?.close();
    }
}

export async function runSoakCli(argv: readonly string[]): Promise<number> {
    const args = parseSoakArgs(argv);
    if (args.subcommand === 'analyze') {
        return runAnalyzeSubcommand(args);
    }
    return runSoakSubcommand(args);
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
    process.exitCode = await runSoakCli(process.argv.slice(2));
}
