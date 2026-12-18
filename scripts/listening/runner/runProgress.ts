import { writeRunRecord } from './runRecord';

import type { RunProgress, RunRecord, StepRecord } from './runRecord';

/** One console line per step boundary: `<scenario> step <n> start|ok after|FAILED after ...`. */
export function formatStepLine(scenarioId: string, entry: StepRecord, phase: 'start' | 'end'): string {
    const head = `${scenarioId} step ${entry.index}`;
    if (phase === 'start') {
        return `${head} start: ${entry.description}`;
    }
    const seconds = (entry.durationMs / 1000).toFixed(1);
    return entry.error === null
        ? `${head} ok after ${seconds} s: ${entry.description}`
        : `${head} FAILED after ${seconds} s: ${entry.description}: ${entry.error}`;
}

/**
 * Prints each step's start and end and rewrites run.json at both, so a run the resource guard
 * kills still leaves a record naming the step it was in and when that step started.
 */
export function createRunProgress(
    runDir: string,
    record: RunRecord,
    print: (line: string) => void = (line) => {
        console.log(line);
    }
): RunProgress {
    const startedAt = Date.now();
    const stamp = (line: string) => `[+${((Date.now() - startedAt) / 1000).toFixed(1)} s] ${line}`;
    return {
        step: (entry, phase) => {
            writeRunRecord(runDir, record);
            print(stamp(formatStepLine(record.scenarioId, entry, phase)));
        },
        note: (line) => {
            print(stamp(`${record.scenarioId} ${line}`));
        },
    };
}
