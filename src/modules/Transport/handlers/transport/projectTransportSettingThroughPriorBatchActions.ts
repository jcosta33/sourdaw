import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type TimeSignatureChange } from '../../models/TimeSignatureMap';
import { type TransportState } from '../../models/TransportState';
import { createPunchRegionPatch } from '../../useCases/transportControls/punchRegion';
import { resolveLoopEnableRegion } from '../../useCases/transportControls/resolveLoopEnableRegion';
import { resolveNextLoopRegion } from '../../useCases/transportControls/resolveNextLoopRegion';

import { isValidLoopRegion, normalizeLoopRegionBounds } from './isLoopRegionSessionEntry';
import { isValidPunchRegion, type PunchRegion } from './isPunchRegionSessionEntry';
import { applyTimeSignatureActionToProjection, createPlannedTimeSignatureState } from './plannedTimeSignatureChanges';

function priorActions(context: HandlerValidationContext | undefined): readonly AppAction[] {
    return context === undefined ? [] : context.actions.slice(0, context.actionIndex);
}

export { isValidTimeSignature, projectTimeSignatureThroughPriorBatchActions } from './plannedTimeSignatureChanges';

function applySetLoopEnabledToProjection(
    projected: TransportState,
    enabled: boolean,
    changes: readonly TimeSignatureChange[]
): TransportState {
    if (!enabled) {
        return { ...projected, isLooping: false };
    }
    const region = resolveLoopEnableRegion(projected, changes);
    if (region) {
        return { ...projected, ...region, isLooping: true };
    }
    if (projected.loopEnd > projected.loopStart) {
        return { ...projected, isLooping: true };
    }
    return projected;
}

function applySetLoopRegionToProjection(projected: TransportState, startBeat: number, endBeat: number): TransportState {
    if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat)) {
        return projected;
    }
    const bounds = normalizeLoopRegionBounds(startBeat, endBeat);
    return {
        ...projected,
        ...bounds,
        isLooping: bounds.loopEnd > bounds.loopStart ? projected.isLooping : false,
    };
}

function applyLoopActionToProjection(
    projected: TransportState,
    action: AppAction,
    changes: readonly TimeSignatureChange[]
): TransportState {
    if (action.type === 'setLoopEnabled') {
        return applySetLoopEnabledToProjection(projected, action.payload.enabled, changes);
    }
    if (action.type === 'toggleLoop') {
        const next = resolveNextLoopRegion(projected, changes);
        return next ? { ...projected, ...next } : projected;
    }
    if (action.type === 'setLoopRegion') {
        return applySetLoopRegionToProjection(projected, action.payload.startBeat, action.payload.endBeat);
    }
    if (action.type === 'restoreLoopRegion') {
        if (!isValidLoopRegion(action.payload.expected) || !isValidLoopRegion(action.payload.replacement)) {
            return projected;
        }
        return { ...projected, ...action.payload.replacement };
    }
    return projected;
}

/** Loop fields follow the same planned base meter and map as the time-signature projections. */
export function projectLoopStateThroughPriorBatchActions(
    live: TransportState,
    context: HandlerValidationContext | undefined
): TransportState {
    let projected = live;
    let timeSignature = createPlannedTimeSignatureState({
        numerator: live.timeSignatureNumerator,
        denominator: live.timeSignatureDenominator,
    });
    for (const action of priorActions(context)) {
        projected = applyLoopActionToProjection(projected, action, timeSignature.changes);
        timeSignature = applyTimeSignatureActionToProjection(timeSignature, action);
        projected = {
            ...projected,
            timeSignatureNumerator: timeSignature.meter.numerator,
            timeSignatureDenominator: timeSignature.meter.denominator,
        };
    }
    return projected;
}

export function projectMetronomeEnabledThroughPriorBatchActions(
    live: boolean,
    context: HandlerValidationContext | undefined
): boolean {
    let projected = live;
    for (const action of priorActions(context)) {
        if (action.type === 'setMetronomeEnabled') {
            projected = action.payload.enabled;
        } else if (action.type === 'toggleMetronome') {
            projected = !projected;
        }
    }
    return projected;
}

export function projectPunchEnabledThroughPriorBatchActions(
    live: boolean,
    context: HandlerValidationContext | undefined
): boolean {
    let projected = live;
    for (const action of priorActions(context)) {
        if (action.type === 'setPunchEnabled') {
            projected = action.payload.enabled;
        } else if (action.type === 'togglePunch') {
            projected = !projected;
        }
    }
    return projected;
}

function applyPunchEdgeToProjection(projected: PunchRegion, beat: number, edge: 'in' | 'out'): PunchRegion {
    const patch = createPunchRegionPatch({ current: projected, beat, edge });
    if (patch === null) {
        return projected;
    }
    return {
        punchInBeat: patch.punchInBeat ?? projected.punchInBeat,
        punchOutBeat: patch.punchOutBeat ?? projected.punchOutBeat,
    };
}

function applyPunchRegionActionToProjection(projected: PunchRegion, action: AppAction): PunchRegion {
    if (action.type === 'setPunchIn') {
        return applyPunchEdgeToProjection(projected, action.payload.beat, 'in');
    }
    if (action.type === 'setPunchOut') {
        return applyPunchEdgeToProjection(projected, action.payload.beat, 'out');
    }
    if (action.type === 'restorePunchRegion') {
        if (!isValidPunchRegion(action.payload.expected) || !isValidPunchRegion(action.payload.replacement)) {
            return projected;
        }
        return {
            punchInBeat: action.payload.replacement.punchInBeat,
            punchOutBeat: action.payload.replacement.punchOutBeat,
        };
    }
    return projected;
}

export function projectPunchRegionThroughPriorBatchActions(
    live: PunchRegion,
    context: HandlerValidationContext | undefined
): PunchRegion {
    let projected = live;
    for (const action of priorActions(context)) {
        projected = applyPunchRegionActionToProjection(projected, action);
    }
    return projected;
}
