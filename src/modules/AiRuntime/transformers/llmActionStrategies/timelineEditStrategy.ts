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

type ResolvedBeats = { startBeat: number; endBeat: number };

type StatedRange = NonNullable<ReturnType<typeof readStatedRange>>;

/**
 * What a timeline edit reads through the musical range law and the meter map. Transformers stay pure
 * and import no use case (`transformers-must-stay-pure`), so the caller in `useCases/` injects these,
 * as it injects `acceptsSidechainInput`.
 */
export type TimelineEditPorts = {
    /** The beats a stated range names in the project, or the law's own reason it names none. */
    resolveRange: (range: StatedRange, context: ProjectContext) => ResolvedBeats | string;
    /** The beats `bars` whole bars take from `atBeat` through the project meter, or null for no such bars. */
    measureBarsFrom: (atBeat: number, bars: number) => number | null;
};

type TimelineEditStrategyInput = {
    call: ToolCallResult;
    context: ProjectContext;
    index: number;
    timelineEditPorts?: TimelineEditPorts | undefined;
};

type TimelineEditResult = RuntimeAction | LlmActionRejection;

const METER_DENOMINATORS: readonly number[] = [2, 4, 8, 16];
const MAX_INSERTED_BARS = 256;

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

function transformRangeEdit(
    type: 'deleteTime' | 'duplicateTimeRange',
    { call, context, index, timelineEditPorts }: TimelineEditStrategyInput
): TimelineEditResult {
    if (!hasExactKeys(call.arguments, ['range'])) {
        return rejection(index, call.name, 'Expected exactly one range');
    }
    const beats = resolveRange(call.arguments.range, context, timelineEditPorts);
    if (typeof beats === 'string') {
        return rejection(index, call.name, beats);
    }
    return { type, payload: { startBeat: beats.startBeat, endBeat: beats.endBeat } };
}

function transformInsertTime({
    call,
    context,
    index,
    timelineEditPorts,
}: TimelineEditStrategyInput): TimelineEditResult {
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
    if (!isSinglePointRange(call.arguments.range)) {
        return rejection(index, call.name, SINGLE_POINT_RANGE_REASON);
    }
    const beats = resolveRange(call.arguments.range, context, timelineEditPorts);
    if (typeof beats === 'string') {
        return rejection(index, call.name, beats);
    }
    const durationBeats = timelineEditPorts?.measureBarsFrom(beats.startBeat, durationBars) ?? null;
    if (durationBeats === null || durationBeats <= 0) {
        return rejection(index, call.name, 'The inserted bars have no length in the project meter');
    }
    return { type: 'insertTime', payload: { atBeat: beats.startBeat, durationBeats } };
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
