import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';
import { isRecord } from '#/utils/structuralEquality';

import { isProcessorScalarWriteEffective } from './ProcessorScalarControls';

function readNumericParams(value: unknown): Record<string, number> | null {
    if (value === undefined) {
        return {};
    }
    if (!isRecord(value)) {
        return null;
    }
    const entries: [string, number][] = [];
    for (const [key, entry] of Object.entries(value)) {
        if (typeof entry !== 'number') {
            return null;
        }
        entries.push([key, entry]);
    }
    return Object.fromEntries(entries);
}

export function isSameYeastProcessorSnapshot(left: unknown, right: unknown): boolean {
    if (!isRecord(left) || !isRecord(right)) {
        return false;
    }
    const leftParams = readNumericParams(left.params);
    const rightParams = readNumericParams(right.params);
    if (
        !leftParams ||
        !rightParams ||
        !jsonValuesEqual({ ...left, params: leftParams }, { ...right, params: rightParams })
    ) {
        return false;
    }
    if (left.type !== 'humanizer') {
        return true;
    }
    return Object.keys(leftParams)
        .filter((key) => key !== 'preset')
        .every(
            (key) =>
                isProcessorScalarWriteEffective('humanizer', key, leftParams) ===
                isProcessorScalarWriteEffective('humanizer', key, rightParams)
        );
}
