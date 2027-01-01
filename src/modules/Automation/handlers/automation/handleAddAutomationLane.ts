import { trackStore } from '#/modules/Arrangement/stores';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { addAutomationLane } from '../../useCases/automation/addAutomationLane';
import {
    automationParameterRangePort,
    automationParameterUnavailableReasonPort,
} from '../../useCases/automation/automationParameterRangeDependencies';
import { getSendAutomationBusId } from '../../useCases/automation/getSendAutomationBusId';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import { isAddAutomationLaneSessionEntry } from './validateAutomationSessionEntries';

type AddAutomationLaneAction = {
    payload: { trackId: string; parameterId: string; parameterName: string; laneId?: string };
};

type StoredAutomationLane = NonNullable<ReturnType<typeof getAutomationStoreState>>['lanes'][number];

/** The track's own controls, which every track carries and no device resolves. */
const TRACK_PARAMETER_IDS: ReadonlySet<string> = new Set(['gain', 'pan']);

function ensureLaneId(action: AddAutomationLaneAction): string {
    if (action.payload.laneId) {
        return action.payload.laneId;
    }
    const laneId = `auto-${crypto.randomUUID()}`;
    action.payload.laneId = laneId;
    return laneId;
}

/**
 * Whether the creation is already reflected in project truth: the payload names
 * an existing lane, or the track already carries a track-level lane for the
 * parameter.
 *
 * A pure predicate on purpose. Undo and redo replay the stored history entry's
 * action object, so rewriting `payload.laneId` here would retarget the stored
 * forward action away from the id its captured inverse names — the next redo
 * would then create a lane under an id that belonged to a different lane, and
 * the next undo would run the stale inverse as a silent no-op, leaving that lane
 * unremovable (#4823). The fold is recorded by `describe` omitting the inverse,
 * never by rewriting the action.
 */
function isAddAutomationLaneNoop(action: AddAutomationLaneAction): boolean {
    const state = getAutomationStoreState();
    if (!state) {
        return false;
    }
    return state.lanes.some(
        (lane) =>
            lane.id === action.payload.laneId ||
            (!lane.clipId && lane.trackId === action.payload.trackId && lane.parameterId === action.payload.parameterId)
    );
}

/**
 * A send level is a target only while the track sends to that bus. A device
 * parameter is a target only when the owner's resolver hands back its range:
 * the resolver already answers null for a missing track, a device the track
 * does not carry, and a parameter no curve may drive.
 */
function isAutomatableTarget({ trackId, parameterId }: AddAutomationLaneAction['payload']): boolean {
    if (TRACK_PARAMETER_IDS.has(parameterId)) {
        return true;
    }
    const busId = getSendAutomationBusId(parameterId);
    if (busId !== null) {
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
        return track?.sends.some((send) => send.busId === busId) === true;
    }
    const resolveParameterRange = automationParameterRangePort.read();
    return resolveParameterRange({ trackId, parameterTargetId: parameterId }) !== null;
}

function findUnavailableReason({ trackId, parameterId }: AddAutomationLaneAction['payload']): string | null {
    if (getSendAutomationBusId(parameterId) !== null) {
        return null;
    }

    return automationParameterUnavailableReasonPort.read()({ trackId, parameterTargetId: parameterId });
}

function referencesLane(candidate: AppAction, laneId: string): boolean {
    const payload: unknown = 'payload' in candidate ? candidate.payload : undefined;
    return typeof payload === 'object' && payload !== null && 'laneId' in payload && payload.laneId === laneId;
}

function isSameTrackLevelTarget(
    lane: Pick<StoredAutomationLane, 'id' | 'trackId' | 'parameterId' | 'clipId'>,
    action: AddAutomationLaneAction
): boolean {
    return (
        lane.id !== action.payload.laneId &&
        !lane.clipId &&
        lane.trackId === action.payload.trackId &&
        lane.parameterId === action.payload.parameterId
    );
}

/** A lane an earlier member of the same batch creates for this track and parameter. */
function findEarlierBatchLaneId(
    action: AddAutomationLaneAction,
    context: HandlerValidationContext
): string | undefined {
    for (const candidate of context.actions.slice(0, context.actionIndex)) {
        if (candidate.type !== 'addAutomationLane' || candidate.payload.laneId === undefined) {
            continue;
        }
        if (isSameTrackLevelTarget({ ...candidate.payload, id: candidate.payload.laneId }, action)) {
            return candidate.payload.laneId;
        }
    }
    return undefined;
}

/**
 * The id of the track-level lane this action would silently fold into while a
 * later member of the same batch still writes to the lane it names.
 *
 * On its own, adding a lane the track already has is a no-op that retargets
 * the action onto the existing lane. A later member addressed the new id,
 * though, and nothing retargets it, so its write would land on no lane at all.
 * An earlier member creating the same track lane displaces it the same way.
 */
function findDisplacedTrackLevelLaneId(
    action: AddAutomationLaneAction,
    context: HandlerValidationContext | undefined
): string | undefined {
    const laneId = action.payload.laneId;
    if (!context || laneId === undefined) {
        return undefined;
    }
    if (!context.actions.slice(context.actionIndex + 1).some((candidate) => referencesLane(candidate, laneId))) {
        return undefined;
    }
    const storedLane = getAutomationStoreState()?.lanes.find((lane) => isSameTrackLevelTarget(lane, action));
    return storedLane?.id ?? findEarlierBatchLaneId(action, context);
}

function findAddAutomationLaneTargetRefusal(payload: AddAutomationLaneAction['payload']): string | null {
    const { trackId, parameterId } = payload;
    if (!trackStore.value?.tracks.some((track) => track.id === trackId)) {
        return `Track is unavailable: ${trackId}`;
    }
    const unavailableReason = findUnavailableReason(payload);
    if (unavailableReason) {
        return `Automation is unavailable: ${unavailableReason}`;
    }
    if (!isAutomatableTarget(payload)) {
        return `Parameter ${parameterId} is not an automatable target on track ${trackId}.`;
    }
    return null;
}

function findAddAutomationLaneRefusal(
    action: AddAutomationLaneAction,
    context: HandlerValidationContext
): string | null {
    const targetRefusal = findAddAutomationLaneTargetRefusal(action.payload);
    if (targetRefusal) {
        return targetRefusal;
    }
    const displacedLaneId = findDisplacedTrackLevelLaneId(action, context);
    if (displacedLaneId) {
        return `Track ${action.payload.trackId} already automates ${action.payload.parameterId} on lane ${displacedLaneId}; write points to that lane instead.`;
    }
    return null;
}

export const handleAddAutomationLane = createHandler<'addAutomationLane'>({
    canReportConflict: true,
    execute: (action) => {
        const targetRefusal = findAddAutomationLaneTargetRefusal(action.payload);
        if (targetRefusal) {
            return { status: 'conflict', reason: targetRefusal };
        }
        if (isAddAutomationLaneNoop(action)) {
            return { status: 'no-write' };
        }
        addAutomationLane(
            action.payload.trackId,
            action.payload.parameterId,
            action.payload.parameterName,
            ensureLaneId(action)
        );
        return { status: 'written' };
    },
    validate: (action, context) => findAddAutomationLaneRefusal(action, context) === null,
    validationRefusalReason: findAddAutomationLaneRefusal,
    admitForwardDispatch: (action) => {
        const reason = findUnavailableReason(action.payload);
        return reason ? `Automation is unavailable: ${reason}` : null;
    },
    describe: (action, context) => {
        const label = `Add automation: ${action.payload.parameterName}`;
        // A displaced lane must keep its own id, so validation can still see the
        // later member addressing it and refuse the batch by name.
        if (!findDisplacedTrackLevelLaneId(action, context) && isAddAutomationLaneNoop(action)) {
            return { label };
        }
        return {
            label,
            inverseAction: {
                type: 'removeAutomationLane',
                payload: { laneId: ensureLaneId(action) },
            },
        };
    },
    isNoop: isAddAutomationLaneNoop,
    validateSessionEntry: isAddAutomationLaneSessionEntry,
    undoable: true,
});
