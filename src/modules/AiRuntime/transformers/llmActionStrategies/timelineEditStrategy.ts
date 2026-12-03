import { resolveMusicalRange } from '#/modules/Arrangement/useCases';
import { getBarAtBeat, getBarStartBeat } from '#/modules/Transport/useCases';

import { type ProjectContext } from '../../models/ProjectContext';
import { type RuntimeAction, type RuntimeActionType } from '../../models/RuntimeAction';
import { type LlmActionRejection } from '../llmActionBridgeContracts';
import { type ToolCallResult } from '../toolCallParser';

import { readStatedRange } from './automationRangeStrategy';
import { hasExactKeys, isFiniteNumber, rejection } from './bridgeArgumentGuards';
import { createLlmActionStrategyRegistry } from './createLlmActionStrategyRegistry';

export const timelineEditActionNames = [
    'deleteTime',
    'insertTime',
    'duplicateTimeRange',
    'addTimeSignatureChange',
    'removeTimeSignatureChange',
] as const satisfies readonly Extract<RuntimeActionType, string>[];

export type TimelineEditCallName = (typeof timelineEditActionNames)[number];

type TimelineEditStrategyInput = {
    call: ToolCallResult;
    context: ProjectContext;
    index: number;
};

type TimelineEditResult = RuntimeAction | LlmActionRejection;

const METER_DENOMINATORS: readonly number[] = [2, 4, 8, 16];
const MAX_INSERTED_BARS = 256;

type ResolvedBeats = { startBeat: number; endBeat: number };

/** The beats the call's range names in this project, or the law's own reason it names none. */
function resolveRange(range: unknown, context: ProjectContext): ResolvedBeats | string {
    const stated = readStatedRange(range);
    if (stated === null) {
        return 'Expected one range stated once, as a section, bars or beats';
    }
    const resolution = resolveMusicalRange({
        range: stated,
        sections: context.sections ?? [],
        markers: context.markers ?? [],
        tracks: context.tracks,
        barStartBeat: getBarStartBeat,
        barAtBeat: getBarAtBeat,
    });
    if (resolution.kind !== 'resolved') {
        return resolution.reason;
    }
    return { startBeat: resolution.startBeat, endBeat: resolution.endBeat };
}

/** The beats `bars` whole bars take from `atBeat`, counted through the project meter. */
function measureBarsFrom(atBeat: number, bars: number): number | null {
    const { bar } = getBarAtBeat(atBeat);
    const endBeat = getBarStartBeat(bar + bars);
    return endBeat === null ? null : endBeat - atBeat;
}

function transformRangeEdit(
    type: 'deleteTime' | 'duplicateTimeRange',
    { call, context, index }: TimelineEditStrategyInput
): TimelineEditResult {
    if (!hasExactKeys(call.arguments, ['range'])) {
        return rejection(index, call.name, 'Expected exactly one range');
    }
    const beats = resolveRange(call.arguments.range, context);
    if (typeof beats === 'string') {
        return rejection(index, call.name, beats);
    }
    return { type, payload: { startBeat: beats.startBeat, endBeat: beats.endBeat } };
}

function transformInsertTime({ call, context, index }: TimelineEditStrategyInput): TimelineEditResult {
    const { durationBars } = call.arguments;
    if (
        !hasExactKeys(call.arguments, ['range', 'durationBars']) ||
        !isFiniteNumber(durationBars) ||
        !Number.isInteger(durationBars) ||
        durationBars < 1 ||
        durationBars > MAX_INSERTED_BARS
    ) {
        return rejection(
            index,
            call.name,
            `Expected one insertion bar and a whole number of bars from 1 through ${String(MAX_INSERTED_BARS)}`
        );
    }
    const beats = resolveRange(call.arguments.range, context);
    if (typeof beats === 'string') {
        return rejection(index, call.name, beats);
    }
    const durationBeats = measureBarsFrom(beats.startBeat, durationBars);
    if (durationBeats === null || durationBeats <= 0) {
        return rejection(index, call.name, 'The inserted bars have no length in the project meter');
    }
    return { type: 'insertTime', payload: { atBeat: beats.startBeat, durationBeats } };
}

function transformAddTimeSignatureChange({ call, context, index }: TimelineEditStrategyInput): TimelineEditResult {
    const { numerator, denominator } = call.arguments;
    if (
        !hasExactKeys(call.arguments, ['range', 'numerator', 'denominator']) ||
        !isFiniteNumber(numerator) ||
        !Number.isInteger(numerator) ||
        numerator < 1 ||
        numerator > 32 ||
        !isFiniteNumber(denominator) ||
        !METER_DENOMINATORS.includes(denominator)
    ) {
        return rejection(
            index,
            call.name,
            'Expected a bar, a numerator from 1 through 32 and a denominator of 2, 4, 8 or 16'
        );
    }
    const beats = resolveRange(call.arguments.range, context);
    if (typeof beats === 'string') {
        return rejection(index, call.name, beats);
    }
    return { type: 'addTimeSignatureChange', payload: { beat: beats.startBeat, numerator, denominator } };
}

function transformRemoveTimeSignatureChange({ call, context, index }: TimelineEditStrategyInput): TimelineEditResult {
    if (!hasExactKeys(call.arguments, ['range'])) {
        return rejection(index, call.name, 'Expected exactly one bar');
    }
    const beats = resolveRange(call.arguments.range, context);
    if (typeof beats === 'string') {
        return rejection(index, call.name, beats);
    }
    return { type: 'removeTimeSignatureChange', payload: { beat: beats.startBeat } };
}

const timelineEditStrategyDefinitions = [
    { name: 'deleteTime', transform: (input: TimelineEditStrategyInput) => transformRangeEdit('deleteTime', input) },
    { name: 'insertTime', transform: transformInsertTime },
    {
        name: 'duplicateTimeRange',
        transform: (input: TimelineEditStrategyInput) => transformRangeEdit('duplicateTimeRange', input),
    },
    { name: 'addTimeSignatureChange', transform: transformAddTimeSignatureChange },
    { name: 'removeTimeSignatureChange', transform: transformRemoveTimeSignatureChange },
] as const;

export const timelineEditStrategyRegistry = createLlmActionStrategyRegistry<
    TimelineEditCallName,
    TimelineEditStrategyInput,
    TimelineEditResult
>(timelineEditStrategyDefinitions, timelineEditActionNames);

function isTimelineEditCallName(value: string): value is TimelineEditCallName {
    return timelineEditActionNames.some((actionName) => actionName === value);
}

export function bridgeTimelineEditToolCall(input: TimelineEditStrategyInput): TimelineEditResult | null {
    if (!isTimelineEditCallName(input.call.name)) {
        return null;
    }
    const strategy = timelineEditStrategyRegistry.get(input.call.name);
    if (!strategy) {
        throw new Error(`Missing LLM action strategy: ${input.call.name}`);
    }
    return strategy(input);
}
