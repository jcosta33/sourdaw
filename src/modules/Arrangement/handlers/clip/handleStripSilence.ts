import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { prepareStripSilence } from '../../useCases/prepareStripSilence';
import { restoreStripSilenceState } from '../../useCases/restoreStripSilenceState';
import { stripSilence } from '../../useCases/stripSilence';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isMaterializedStripSilencePayload, isStripSilenceSessionEntry } from './validateClipReplacementSessionEntries';

type StripSilenceAction = Extract<AppAction, { type: 'stripSilence' }>;

type StripSilencePlan = Pick<NonNullable<ReturnType<typeof prepareStripSilence>>, 'previous' | 'next'>;

type SuppliedPlanResolution = { status: 'planned'; plan: StripSilencePlan } | { status: 'refused' };

type StripSilencePlanResolution = SuppliedPlanResolution | { status: 'unplannable' };

const STALE_PLAN_REASON = 'The strip silence this command recorded no longer matches the project';
const LOCKED_CLIP_REASON = 'The clip is locked';
const UNPLANNABLE_STRIP_REASON = 'No silence segments found to strip';

/** A locked clip refuses every strip, planned now or carried, as the other clip edits refuse it. */
function isClipLocked(clipId: string): boolean {
    return (
        getTrackStoreState()
            ?.tracks.flatMap((track) => track.clips)
            .some((candidate) => candidate.id === clipId && candidate.locked) ?? false
    );
}

function carriesPlan(payload: StripSilenceAction['payload']): boolean {
    return payload.expected !== undefined || payload.replacement !== undefined;
}

/**
 * A strip carrying its plan (a compiled command, or an action this handler already planned) keeps
 * it: planning again would draw new segment clip ids and new lane ids, so the arguments would no
 * longer match the command's digest and the committed segments would not be the ones its receipt
 * names. The plan is kept only while it is still exactly what this project yields for the recorded
 * ids; a stale, partial, or altered plan is refused, never replanned.
 */
function verifySuppliedPlan(payload: StripSilenceAction['payload']): SuppliedPlanResolution {
    const { clipId, threshold, minDuration, expected, replacement } = payload;
    if (expected === undefined || replacement === undefined) {
        return { status: 'refused' };
    }
    const replanned = prepareStripSilence({
        clipId,
        threshold,
        minDuration,
        segmentClipIds: replacement.clips.map((clip) => clip.id),
        automationLaneIds: replacement.clipAutomationLanes.map((lane) => lane.id),
    });
    if (!replanned || !jsonValuesEqual(replanned.previous, expected) || !jsonValuesEqual(replanned.next, replacement)) {
        return { status: 'refused' };
    }
    return { status: 'planned', plan: { previous: expected, next: replacement } };
}

function prepareAction(action: StripSilenceAction): StripSilencePlanResolution {
    if (carriesPlan(action.payload)) {
        return verifySuppliedPlan(action.payload);
    }
    const plan = prepareStripSilence({
        clipId: action.payload.clipId,
        threshold: action.payload.threshold,
        minDuration: action.payload.minDuration,
    });
    if (!plan) {
        return { status: 'unplannable' };
    }
    action.payload.expected = plan.previous;
    action.payload.replacement = plan.next;
    return { status: 'planned', plan };
}

export const handleStripSilence = createHandler<'stripSilence'>({
    canReportConflict: true,
    compensationRefusalReason: (action) => {
        if (isClipLocked(action.payload.clipId)) {
            return LOCKED_CLIP_REASON;
        }
        const resolution = prepareAction(action);
        if (resolution.status === 'refused') {
            return STALE_PLAN_REASON;
        }
        if (resolution.status === 'unplannable') {
            return UNPLANNABLE_STRIP_REASON;
        }
        return null;
    },
    validateSessionEntry: isStripSilenceSessionEntry,
    validateMaterializedCommandArguments: isMaterializedStripSilencePayload,
    materializeCommandArguments: (action) => {
        prepareAction(action);
    },
    execute: (action) => {
        if (isClipLocked(action.payload.clipId)) {
            return { status: 'conflict', reason: LOCKED_CLIP_REASON };
        }
        if (!carriesPlan(action.payload)) {
            return toHandlerExecutionResult(
                stripSilence(action.payload.clipId, action.payload.threshold, action.payload.minDuration)
            );
        }
        const resolution = verifySuppliedPlan(action.payload);
        if (resolution.status === 'refused') {
            return { status: 'conflict', reason: STALE_PLAN_REASON };
        }
        if (restoreStripSilenceState({ expected: resolution.plan.previous, replacement: resolution.plan.next })) {
            return { status: 'written' };
        }
        return { status: 'conflict', reason: STALE_PLAN_REASON };
    },
    describe: (action) => {
        const resolution = prepareAction(action);
        if (resolution.status !== 'planned') {
            return { label: 'Strip silence', inverseAction: null };
        }
        const { plan } = resolution;
        return {
            label: 'Strip silence',
            inverseAction: {
                type: 'restoreStripSilenceState',
                payload: { expected: plan.next, replacement: plan.previous },
            },
            redoAction: {
                type: 'restoreStripSilenceState',
                payload: { expected: plan.previous, replacement: plan.next },
            },
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
