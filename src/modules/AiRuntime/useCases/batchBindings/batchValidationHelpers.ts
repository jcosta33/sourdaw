import { getExecutableAppActionEffect, type getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { type CreativeRequestAuthority } from '../../models/CreativeInterpretation';
import { type ProjectContext } from '../../models/ProjectContext';
import { SEMANTIC_CLIP_MAX_BEATS, SEMANTIC_CLIP_MAX_END_BEAT } from '../../models/SemanticCommandList';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import { validateNotesWithinClipWindow } from '../../transformers/validateNotesWithinClipWindow';
import {
    getSpentCreationBudgetReason,
    SPENT_CREATION_BUDGET_INFIX,
    SPENT_CREATION_BUDGET_PREFIX,
} from '../agentReference/creativeAuthorityReasons';

type AutomationLaneValueRange = NonNullable<ProjectContext['automationLanes']>[number];
type GroundingRules = NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>;
type NumberValueRule = Extract<GroundingRules['valueRules'][number], { kind: 'number-if-present' }>;

function getAutomationLaneValueRange(
    valueRule: NumberValueRule,
    groundedArguments: Record<string, unknown>,
    context: ProjectContext
): AutomationLaneValueRange | null | undefined {
    if (valueRule.scale !== 'automation-lane-range') {
        return undefined;
    }
    const laneId = groundedArguments.laneId;
    const lane = (context.automationLanes ?? []).find((candidate) => candidate.id === laneId);
    if (!lane || !Number.isFinite(lane.minValue) || !Number.isFinite(lane.maxValue) || lane.maxValue < lane.minValue) {
        return null;
    }
    return lane;
}

function numbersMatch(valueRule: NumberValueRule, expected: number, asserted: number): boolean {
    if (valueRule.match === 'exact') {
        return Object.is(expected, asserted);
    }
    return Math.abs(expected - asserted) < 0.000_001;
}

function validatePlanCreatedClipSpan(argumentsRecord: Readonly<Record<string, unknown>>): string | null {
    const { startBeat, endBeat } = argumentsRecord;
    if (startBeat === undefined && endBeat === undefined) {
        return null;
    }
    if (
        typeof startBeat !== 'number' ||
        typeof endBeat !== 'number' ||
        !Number.isFinite(startBeat) ||
        !Number.isFinite(endBeat) ||
        startBeat < 0 ||
        endBeat <= startBeat
    ) {
        return 'Plan-created clip requires a finite beat range starting at or after zero';
    }
    if (endBeat - startBeat > SEMANTIC_CLIP_MAX_BEATS) {
        return `Plan-created clip exceeds the batch clip span budget of ${String(SEMANTIC_CLIP_MAX_BEATS)} beats`;
    }
    if (endBeat > SEMANTIC_CLIP_MAX_END_BEAT) {
        return `Plan-created clip ends past the batch timeline budget of ${String(SEMANTIC_CLIP_MAX_END_BEAT)} beats`;
    }
    return null;
}

/**
 * Every note an admitted `addNotes` writes must land inside the clip the same batch declared. The
 * ordinary route would have read those beats out of the request; on this route nothing did, and the
 * clip does not exist in any snapshot yet, so the span its producing item declared is the only
 * dimension available to bound them against. A clip this batch creates carries no MIDI offset and
 * does not loop, so its content window is that span counted from beat zero.
 */
function validatePlanCreatedNotes(
    argumentsRecord: Readonly<Record<string, unknown>>,
    clipSpanBeats: number | undefined
): string | null {
    const { notes } = argumentsRecord;
    if (!Array.isArray(notes)) {
        return null;
    }
    if (clipSpanBeats === undefined) {
        return 'Plan-created notes require a clip whose batch item declares its span';
    }
    return validateNotesWithinClipWindow(
        notes,
        {
            endBeat: clipSpanBeats,
            loopEnabled: undefined,
            loopLength: undefined,
            loopOriginBeat: undefined,
            midiOffsetBeats: undefined,
            startBeat: 0,
        },
        'Plan-created note'
    );
}

/**
 * The objects a plan-created call may leave behind while riding the ordinary creation route under an
 * authority. Each hangs inside a track the same batch creates and carries no budget of its own, so
 * the published track slot the ride spends answers for it. A `device` is outside this set because
 * the authority publishes its own nested slot for one, and that slot's budget must bound it; a `bus`
 * and every other object stand outside the track slot altogether.
 */
const TRACK_SLOT_COVERED_CREATIONS: ReadonlySet<string> = new Set(['clip', 'notes']);

function getCreatedObjectTypes(actionName: string): readonly string[] {
    return getExecutableAppActionEffect(actionName)?.creates ?? [];
}

function countPlannedTrackCreations(plannedCreations: readonly ToolCallResult[]): number {
    return plannedCreations.filter((planned) => getCreatedObjectTypes(planned.name).includes('track')).length;
}

/**
 * What the authority published for tracks the batch creates itself: the summed budget of its
 * null-parent track slots. `null` says the run carries no authority at all, and `0` says the
 * admitted one published no such slot.
 */
function getAuthorityTrackCreationBudget(authority: CreativeRequestAuthority | undefined): number | null {
    if (authority === undefined) {
        return null;
    }
    return authority.creationSlots.reduce(
        (total, slot) => (slot.objectType === 'track' && slot.parentObjectId === null ? total + slot.budget : total),
        0
    );
}

/** Whether a refusal is the spent-budget statement, which no later route may override. */
function isSpentCreationBudgetReason(reason: string): boolean {
    return reason.startsWith(SPENT_CREATION_BUDGET_PREFIX) && reason.includes(SPENT_CREATION_BUDGET_INFIX);
}

/**
 * Whether a call the plan-created route admitted may still take that ordinary creation route after
 * the creative authority refused it. The authority's published track slot is what bounds the ride:
 * it is the record's own statement about tracks this batch creates, and a batch may not put more of
 * them in front of the musician than the admitted interpretation published. A refusal that already
 * names a spent creation budget is never ridden past: the ride is bounded by published slots, so it
 * cannot answer for one the batch has already emptied.
 */
function resolvePlanCreatedRideAlong(input: {
    createdObjectTypes: readonly string[];
    creativeReason: string;
    plannedTrackCreationCount: number;
    trackCreationBudget: number;
}): { status: 'rides' } | { status: 'refused'; reason: string } {
    if (isSpentCreationBudgetReason(input.creativeReason)) {
        return { status: 'refused', reason: input.creativeReason };
    }
    if (input.trackCreationBudget === 0) {
        return { status: 'refused', reason: input.creativeReason };
    }
    if (input.createdObjectTypes.includes('track')) {
        if (input.plannedTrackCreationCount < input.trackCreationBudget) {
            return { status: 'rides' };
        }
        return { status: 'refused', reason: getSpentCreationBudgetReason('track', input.trackCreationBudget) };
    }
    if (input.createdObjectTypes.every((objectType) => TRACK_SLOT_COVERED_CREATIONS.has(objectType))) {
        return { status: 'rides' };
    }
    return { status: 'refused', reason: input.creativeReason };
}

export const batchValidationHelpers = {
    countPlannedTrackCreations,
    getAuthorityTrackCreationBudget,
    getAutomationLaneValueRange,
    getCreatedObjectTypes,
    isSpentCreationBudgetReason,
    numbersMatch,
    resolvePlanCreatedRideAlong,
    validatePlanCreatedClipSpan,
    validatePlanCreatedNotes,
} as const;
