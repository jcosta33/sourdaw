import { join } from 'node:path';

import { isRecord } from '../dsp';
import { UsageError } from '../listenArgs';
import { analyzeCaptureFile } from '../runListen';
import { referenceOf } from '../scenarioExpectations';

import type { Scenario } from '../scenarioTypes';
import type { EngineObservation } from './engineProbe';
import type { AnalysisRecord, CaptureRecord, RunRecord } from './runRecord';

/** The one reference capture the `null` and `report` expectations on `captureId` use, if any. */
export function referenceFor(scenario: Scenario, captureId: string): string | null {
    const references = new Set<string>();
    for (const expectation of scenario.expectations) {
        const reference = referenceOf(expectation);
        if (reference !== undefined && expectation.capture === captureId) {
            references.add(reference);
        }
    }
    const [first, ...others] = references;
    if (others.length > 0) {
        throw new UsageError(`Capture "${captureId}" has expectations against more than one reference.`);
    }
    return first ?? null;
}

function engineLabel(engine: EngineObservation | undefined): string | undefined {
    if (engine === undefined || engine.kind === 'native') {
        return undefined;
    }
    return engine.kind === 'web-audio' ? 'Web Audio' : 'unidentified engine';
}

function playStartSeconds(capture: CaptureRecord): number | undefined {
    const { detail } = capture;
    if (isRecord(detail) && typeof detail.playPressedAtSeconds === 'number') {
        return detail.playPressedAtSeconds;
    }
    return undefined;
}

function analyzeOne(
    runDir: string,
    scenarioPath: string,
    scenario: Scenario,
    capture: CaptureRecord,
    record: RunRecord
): AnalysisRecord {
    const { captures } = record;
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
    const analysis = analyzeCaptureFile(
        {
            input: capture.path,
            out: directory,
            reference: reference?.path ?? null,
            referenceCapture: referenceId,
            scenario: scenarioPath,
            capture: capture.id,
            title: `${scenario.id} / ${capture.id}`,
        },
        { playStartSeconds: playStartSeconds(capture), nonNativeEngine: engineLabel(record.engines[capture.id]) }
    );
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
            record.analyses.push(analyzeOne(runDir, scenarioPath, scenario, capture, record));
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
