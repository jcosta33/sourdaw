import { type ProjectContext } from '../../models/ProjectContext';
import { type RuntimeAction, type RuntimeActionType } from '../../models/RuntimeAction';
import { type LlmActionRejection } from '../llmActionBridgeContracts';
import { type ToolCallResult } from '../toolCallParser';

import { readStatedRange } from './automationRangeStrategy';
import { hasExactKeys, isFiniteNumber, rejection } from './bridgeArgumentGuards';
import { createLlmActionStrategyRegistry } from './createLlmActionStrategyRegistry';

export const timelineEditActionNames = [
    'addTimeSignatureChange',
    'removeTimeSignatureChange',
    'deleteTime',
    'duplicateTimeRange',
] as const satisfies readonly Extract<RuntimeActionType, string>[];

export type TimelineEditCallName = (typeof timelineEditActionNames)[number];

type ResolvedBeats = { startBeat: number; endBeat: number };

type StatedRange = NonNullable<ReturnType<typeof readStatedRange>>;

/**
 * What a timeline edit reads through the musical range law. Transformers stay pure and import no use
 * case (`transformers-must-stay-pure`), so the caller in `useCases/` injects it, as it injects
 * `acceptsSidechainInput`.
 */
export type TimelineEditPorts = {
    /** The beats a stated range names in the project, or the law's own reason it names none. */
    resolveRange: (range: StatedRange, context: ProjectContext) => ResolvedBeats | string;
};

type TimelineEditStrategyInput = {
    call: ToolCallResult;
    context: ProjectContext;
    index: number;
    timelineEditPorts?: TimelineEditPorts | undefined;
};

type TimelineEditResult = RuntimeAction | LlmActionRejection;

const METER_DENOMINATORS: readonly number[] = [2, 4, 8, 16];

/** The beats the call's range names in this project, or the reason it names none. */
function resolveRange(
    range: unknown,
    context: ProjectContext,
    ports: TimelineEditPorts | undefined
): ResolvedBeats | string {
    const stated = readStatedRange(range);
    if (stated === null) {
        return 'Expected one range stated once, as a section, bars or beats';
    }
    if (ports === undefined) {
        return 'Timeline edits cannot be resolved without the project meter';
    }
    return ports.resolveRange(stated, context);
}

const SINGLE_POINT_RANGE_REASON =
    'Expected one bar stated as startBar equal to endBar, or a section whose start it opens at';

/** A single-point edit names one bar or a bare section; any spanned range would silently lose its end. */
function isSinglePointRange(range: unknown): boolean {
    const stated = readStatedRange(range);
    if (stated === null) {
        return true;
    }
    if ('section' in stated) {
        return !('barsBefore' in stated);
    }
    return 'startBar' in stated && stated.startBar === stated.endBar;
}

function transformAddTimeSignatureChange({
    call,
    context,
    index,
    timelineEditPorts,
}: TimelineEditStrategyInput): TimelineEditResult {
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
    if (!isSinglePointRange(call.arguments.range)) {
        return rejection(index, call.name, SINGLE_POINT_RANGE_REASON);
    }
    const beats = resolveRange(call.arguments.range, context, timelineEditPorts);
    if (typeof beats === 'string') {
        return rejection(index, call.name, beats);
    }
    return { type: 'addTimeSignatureChange', payload: { beat: beats.startBeat, numerator, denominator } };
}

function transformRemoveTimeSignatureChange({
    call,
    context,
    index,
    timelineEditPorts,
}: TimelineEditStrategyInput): TimelineEditResult {
    if (!hasExactKeys(call.arguments, ['range'])) {
        return rejection(index, call.name, 'Expected exactly one bar');
    }
    if (!isSinglePointRange(call.arguments.range)) {
        return rejection(index, call.name, SINGLE_POINT_RANGE_REASON);
    }
    const beats = resolveRange(call.arguments.range, context, timelineEditPorts);
    if (typeof beats === 'string') {
        return rejection(index, call.name, beats);
    }
    return { type: 'removeTimeSignatureChange', payload: { beat: beats.startBeat } };
}

function transformSpannedTimeEdit(
    { call, context, index, timelineEditPorts }: TimelineEditStrategyInput,
    actionType: 'deleteTime' | 'duplicateTimeRange'
): TimelineEditResult {
    if (!hasExactKeys(call.arguments, ['range'])) {
        return rejection(index, call.name, 'Expected exactly one range');
    }
    const beats = resolveRange(call.arguments.range, context, timelineEditPorts);
    if (typeof beats === 'string') {
        return rejection(index, call.name, beats);
    }
    if (beats.endBeat <= beats.startBeat) {
        return rejection(index, call.name, 'Expected a range that ends after it starts');
    }
    if (actionType === 'deleteTime') {
        return { type: 'deleteTime', payload: { startBeat: beats.startBeat, endBeat: beats.endBeat } };
    }
    return {
        type: 'duplicateTimeRange',
        payload: { startBeat: beats.startBeat, endBeat: beats.endBeat },
    };
}

function transformDeleteTime(input: TimelineEditStrategyInput): TimelineEditResult {
    return transformSpannedTimeEdit(input, 'deleteTime');
}

function transformDuplicateTimeRange(input: TimelineEditStrategyInput): TimelineEditResult {
    return transformSpannedTimeEdit(input, 'duplicateTimeRange');
}

const timelineEditStrategyDefinitions = [
    { name: 'addTimeSignatureChange', transform: transformAddTimeSignatureChange },
    { name: 'removeTimeSignatureChange', transform: transformRemoveTimeSignatureChange },
    { name: 'deleteTime', transform: transformDeleteTime },
    { name: 'duplicateTimeRange', transform: transformDuplicateTimeRange },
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
