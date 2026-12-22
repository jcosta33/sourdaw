import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeSignal, type ListenReport } from './analyze';
import { measureAutomation } from './automationMetrics';
import {
    checkExpectations,
    noApplicableMessage,
    nonFiniteReferenceResult,
    nonFiniteResult,
    statusLabel,
    verdictExitCode,
    type ExpectationResult,
} from './checkExpectations';
import { measureClicks, measureDiscontinuities } from './clickMetrics';
import { compareSignals, type Comparison, type SignalData } from './compareSignals';
import { parseListenArgs, UsageError, type ListenArgs } from './listenArgs';
import { isPathInside, resolveRealPath } from './outputDirectory';
import { measureNonFinite } from './nonFiniteMetrics';
import { analyzePeriodic, type PeriodicResult } from './periodic';
import { readWav } from './readWav';
import { renderDifferencePng, renderSpectrogramPng } from './renderImages';
import { renderMarkdown } from './renderReport';
import { parseScenario, type Scenario } from './scenario';

import type { ReferenceEvents } from './reportExpectation';

function repositoryRoot(): string {
    const here = dirname(fileURLToPath(import.meta.url));
    try {
        return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: here, encoding: 'utf8' }).trim();
    } catch {
        throw new UsageError(`Cannot resolve the repository root from ${here}; refusing to write output blind.`);
    }
}

export function assertOutsideCheckout(out: string): string {
    const resolved = resolveRealPath(out);
    const root = realpathSync(repositoryRoot());
    if (isPathInside(resolved, root)) {
        throw new UsageError(`--out ${resolved} is inside the git checkout ${root}; choose a directory outside it.`);
    }
    return resolved;
}

type LoadedWav = SignalData & { bytes: Uint8Array };

function loadWav(path: string): LoadedWav {
    let bytes: Uint8Array;
    try {
        bytes = readFileSync(path);
    } catch (error) {
        throw new UsageError(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
        return { ...readWav(bytes), bytes };
    } catch (error) {
        throw new UsageError(`Cannot decode ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function loadScenario(path: string, captureId: string): Scenario {
    let json: unknown;
    try {
        json = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
        throw new UsageError(`Cannot read scenario ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const parsed = parseScenario(json);
    if (!parsed.ok) {
        throw new UsageError(`Invalid scenario ${path}:\n${parsed.errors.map((line) => `  ${line}`).join('\n')}`);
    }
    const declared = parsed.scenario.steps.some((step) => step.kind === 'capture' && step.id === captureId);
    if (!declared) {
        throw new UsageError(`Scenario ${parsed.scenario.id} declares no capture named "${captureId}".`);
    }
    return parsed.scenario;
}

function alignMaxMsFor(scenario: Scenario | null, captureId: string | null): number | undefined {
    for (const expectation of scenario?.expectations ?? []) {
        if (expectation.kind === 'null' && expectation.capture === captureId && expectation.alignMaxMs !== undefined) {
            return expectation.alignMaxMs;
        }
    }
    return undefined;
}

function compareOrThrow(capture: SignalData, reference: SignalData, alignMaxMs: number | undefined): Comparison {
    try {
        return compareSignals(capture, reference, { alignMaxMs });
    } catch (error) {
        throw new UsageError(error instanceof Error ? error.message : String(error));
    }
}

function periodicResults(scenario: Scenario, captureId: string, wav: SignalData): Record<string, PeriodicResult> {
    const results: Record<string, PeriodicResult> = {};
    for (const expectation of scenario.expectations) {
        if (expectation.kind === 'periodic' && expectation.capture === captureId) {
            results[expectation.id] = analyzePeriodic(wav.channels, wav.length, wav.sampleRate, expectation);
        }
    }
    return results;
}

function writeOutputs(
    out: string,
    report: ListenReport,
    results: ExpectationResult[],
    images: Map<string, Uint8Array>
) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'report.json'), `${JSON.stringify({ ...report, expectations: results }, null, 2)}\n`);
    writeFileSync(join(out, 'report.md'), renderMarkdown(report, results));
    for (const [name, png] of images) {
        writeFileSync(join(out, name), png);
    }
}

/** What the scenario runner knows about how a capture was made; the CLI has none of it. */
export type CaptureContext = {
    playStartSeconds?: number | undefined;
    nonNativeEngine?: string | undefined;
};

function evaluate(
    args: ListenArgs,
    scenario: Scenario | null,
    report: ListenReport,
    wav: SignalData,
    context: CaptureContext & { referenceEvents: ReferenceEvents | undefined }
): ExpectationResult[] {
    if (scenario === null || args.capture === null) {
        return [];
    }
    return checkExpectations(scenario, args.capture, report, {
        referenceCaptureId: args.referenceCapture ?? undefined,
        periodic: periodicResults(scenario, args.capture, wav),
        automation: measureAutomation(wav, scenario, args.capture, context.playStartSeconds),
        playStartSeconds: context.playStartSeconds,
        nonNativeEngine: context.nonNativeEngine,
        referenceEvents: context.referenceEvents,
    });
}

function reportsOn(scenario: Scenario | null, captureId: string | null) {
    return (scenario?.expectations ?? []).filter(
        (entry) => entry.kind === 'report' && entry.capture === captureId && entry.reference !== undefined
    );
}

/**
 * A supplied reference is compared with the capture unless it only serves `report` expectations:
 * a short live excerpt against a whole export nulls to nothing.
 */
function wantsComparison(scenario: Scenario | null, captureId: string | null): boolean {
    const own = scenario?.expectations.filter((entry) => entry.capture === captureId) ?? [];
    return own.some((entry) => entry.kind === 'null') || reportsOn(scenario, captureId).length === 0;
}

/** The export's clicks and discontinuities, measured only when a `report` expectation searches them. */
function referenceEventsFor(
    scenario: Scenario | null,
    captureId: string | null,
    reference: SignalData | null
): ReferenceEvents | undefined {
    if (reference === null || reportsOn(scenario, captureId).length === 0) {
        return undefined;
    }
    const { channels, length, sampleRate } = reference;
    return {
        clicks: measureClicks(channels, length, sampleRate),
        discontinuities: measureDiscontinuities(channels, length, sampleRate),
    };
}

export type AnalyzeCaptureResult = {
    report: ListenReport;
    results: ExpectationResult[];
    /** 0 when every expectation passed, 1 when any failed. Input and usage errors throw `UsageError`. */
    exitCode: 0 | 1;
    imageCount: number;
};

/** The one analysis path behind both the CLI and the scenario runner. Throws `UsageError`. */
export function analyzeCaptureFile(args: ListenArgs, context: CaptureContext = {}): AnalyzeCaptureResult {
    const out = assertOutsideCheckout(args.out);
    const capture = loadWav(args.input);
    const scenario = args.scenario === null || args.capture === null ? null : loadScenario(args.scenario, args.capture);
    const report = analyzeSignal({
        channels: capture.channels,
        length: capture.length,
        sampleRate: capture.sampleRate,
        inputPath: args.input,
        inputSha256: createHash('sha256').update(capture.bytes).digest('hex'),
        title: args.title,
    });
    const images = new Map([['spectrogram.png', renderSpectrogramPng(capture)]]);
    const reference = args.reference === null ? null : loadWav(args.reference);
    if (reference !== null && args.reference !== null && wantsComparison(scenario, args.capture)) {
        const comparison = compareOrThrow(capture, reference, alignMaxMsFor(scenario, args.capture));
        report.comparison = { ...comparison, referencePath: args.reference };
        images.set('difference-spectrogram.png', renderDifferencePng(capture, reference, comparison));
    }
    const referenceNonFinite =
        reference === null ? null : measureNonFinite(reference.channels, reference.length, reference.sampleRate);
    const broken = [
        nonFiniteResult(report),
        referenceNonFinite === null ? null : nonFiniteReferenceResult(referenceNonFinite),
    ];
    const referenceEvents = referenceEventsFor(scenario, args.capture, reference);
    const results = evaluate(args, scenario, report, capture, { ...context, referenceEvents });
    results.push(...broken.filter((result) => result !== null));
    writeOutputs(out, report, results, images);
    return {
        report,
        results,
        exitCode: verdictExitCode(results),
        imageCount: images.size,
    };
}

function execute(args: ListenArgs): number {
    const analysis = analyzeCaptureFile(args);
    for (const result of analysis.results) {
        console.log(`${statusLabel(result.status)} ${result.message}`);
    }
    const none = noApplicableMessage(analysis.results);
    if (none !== null) {
        console.log(`FAIL ${none}`);
    }
    console.log(`Wrote report.json, report.md and ${analysis.imageCount} image(s) to ${args.out}`);
    return analysis.exitCode;
}

/** Runs the CLI; 0 success, 1 failed expectations, 2 usage or input error. */
export function runListen(argv: readonly string[]): number {
    try {
        return execute(parseListenArgs(argv));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return 2;
    }
}
