import { join } from 'node:path';

import { UsageError } from '../listenArgs';
import { analyzeCaptureFile } from '../runListen';

import type { Scenario } from '../scenarioTypes';
import type { AnalysisRecord, CaptureRecord, RunRecord } from './runRecord';

/** The one reference capture the `null` expectations on `captureId` compare against, if any. */
export function referenceFor(scenario: Scenario, captureId: string): string | null {
    const references = new Set<string>();
    for (const expectation of scenario.expectations) {
        if (expectation.kind === 'null' && expectation.capture === captureId) {
            references.add(expectation.reference);
        }
    }
    const [first, ...others] = references;
    if (others.length > 0) {
        throw new UsageError(`Capture "${captureId}" has null expectations against more than one reference.`);
    }
    return first ?? null;
}

function analyzeOne(
    runDir: string,
    scenarioPath: string,
    scenario: Scenario,
    capture: CaptureRecord,
    captures: readonly CaptureRecord[]
): AnalysisRecord {
    const directory = join(runDir, 'analysis', capture.id);
    const referenceId = referenceFor(scenario, capture.id);
    const reference = referenceId === null ? undefined : captures.find((entry) => entry.id === referenceId);
    if (referenceId !== null && reference === undefined) {
        return {
            captureId: capture.id,
            directory,
            exitCode: null,
            results: [],
            error: `reference capture "${referenceId}" was not produced`,
            reference: referenceId,
        };
    }
    const analysis = analyzeCaptureFile({
        input: capture.path,
        out: directory,
        reference: reference?.path ?? null,
        referenceCapture: referenceId,
        scenario: scenarioPath,
        capture: capture.id,
        title: `${scenario.id} / ${capture.id}`,
    });
    return {
        captureId: capture.id,
        directory,
        exitCode: analysis.exitCode,
        results: analysis.results,
        error: null,
        reference: referenceId,
    };
}

/** Analyzes every capture through the same path as `pnpm listen`; one failing capture never hides the others. */
export function analyzeCaptures(runDir: string, scenarioPath: string, scenario: Scenario, record: RunRecord): void {
    for (const capture of record.captures) {
        try {
            record.analyses.push(analyzeOne(runDir, scenarioPath, scenario, capture, record.captures));
        } catch (error) {
            record.analyses.push({
                captureId: capture.id,
                directory: join(runDir, 'analysis', capture.id),
                exitCode: null,
                results: [],
                error: error instanceof Error ? error.message : String(error),
                reference: null,
            });
        }
    }
}
