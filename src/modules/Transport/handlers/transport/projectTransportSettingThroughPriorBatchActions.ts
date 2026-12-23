import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type TransportState } from '../../models/TransportState';
import { createPunchRegionPatch } from '../../useCases/transportControls/punchRegion';
import { resolveLoopEnableRegion } from '../../useCases/transportControls/resolveLoopEnableRegion';
import { resolveNextLoopRegion } from '../../useCases/transportControls/resolveNextLoopRegion';

import { isValidLoopRegion, normalizeLoopRegionBounds } from './isLoopRegionSessionEntry';
import { isValidPunchRegion, type PunchRegion } from './isPunchRegionSessionEntry';

const VALID_TIME_SIGNATURE_DENOMINATORS = new Set([2, 4, 8, 16]);

function priorActions(context: HandlerValidationContext | undefined): readonly AppAction[] {
    return context === undefined ? [] : context.actions.slice(0, context.actionIndex);
}

export function isValidTimeSignature(numerator: number, denominator: number): boolean {
    return (
        Number.isInteger(numerator) &&
        numerator >= 1 &&
        numerator <= 32 &&
        VALID_TIME_SIGNATURE_DENOMINATORS.has(denominator)
    );
}

/**
 * `executeAppActionBatch` validates and describes every action before any executes,
 * so a later transport action in one batch must predict from what earlier valid
 * siblings leave rather than the live pre-batch state. A write refused as a
 * conflict is not modelled because the batch then fails as a whole.
 */
export function projectTimeSignatureThroughPriorBatchActions(
    live: { numerator: number; denominator: number },
    context: HandlerValidationContext | undefined
): { numerator: number; denominator: number } {
    let projected = live;
    for (const action of priorActions(context)) {
        if (
            action.type === 'setTimeSignature' &&
            isValidTimeSignature(action.payload.numerator, action.payload.denominator)
        ) {
            projected = {
                numerator: action.payload.numerator,
                denominator: action.payload.denominator,
            };
        }
    }
    return projected;
}

function applySetLoopEnabledToProjection(projected: TransportState, enabled: boolean): TransportState {
    if (!enabled) {
        return { ...projected, isLooping: false };
    }
    const region = resolveLoopEnableRegion(projected);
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

function applyLoopActionToProjection(projected: TransportState, action: AppAction): TransportState {
    switch (action.type) {
        case 'setTimeSignature': {
            if (!isValidTimeSignature(action.payload.numerator, action.payload.denominator)) {
                return projected;
            }
            return {
                ...projected,
                timeSignatureNumerator: action.payload.numerator,
                timeSignatureDenominator: action.payload.denominator,
            };
        }
        case 'setLoopEnabled':
            return applySetLoopEnabledToProjection(projected, action.payload.enabled);
        case 'toggleLoop': {
            const next = resolveNextLoopRegion(projected);
            return next ? { ...projected, ...next } : projected;
        }
        case 'setLoopRegion':
            return applySetLoopRegionToProjection(projected, action.payload.startBeat, action.payload.endBeat);
        case 'restoreLoopRegion': {
            if (!isValidLoopRegion(action.payload.expected) || !isValidLoopRegion(action.payload.replacement)) {
                return projected;
            }
            return { ...projected, ...action.payload.replacement };
        }
        default:
            return projected;
    }
}

export function projectLoopStateThroughPriorBatchActions(
    live: TransportState,
    context: HandlerValidationContext | undefined
): TransportState {
    let projected = live;
    for (const action of priorActions(context)) {
        projected = applyLoopActionToProjection(projected, action);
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
    switch (action.type) {
        case 'setPunchIn':
            return applyPunchEdgeToProjection(projected, action.payload.beat, 'in');
        case 'setPunchOut':
            return applyPunchEdgeToProjection(projected, action.payload.beat, 'out');
        case 'restorePunchRegion': {
            if (!isValidPunchRegion(action.payload.expected) || !isValidPunchRegion(action.payload.replacement)) {
                return projected;
            }
            return {
                punchInBeat: action.payload.replacement.punchInBeat,
                punchOutBeat: action.payload.replacement.punchOutBeat,
            };
        }
        default:
            return projected;
    }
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
