import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type TransportState } from '../../models/TransportState';
import { resolveLoopEnableRegion } from '../../useCases/transportControls/resolveLoopEnableRegion';
import { resolveNextLoopRegion } from '../../useCases/transportControls/resolveNextLoopRegion';

import { isValidLoopRegion, normalizeLoopRegionBounds } from './isLoopRegionSessionEntry';

const VALID_TIME_SIGNATURE_DENOMINATORS = new Set([2, 4, 8, 16]);

function priorActions(context: HandlerValidationContext | undefined): readonly AppAction[] {
    return context === undefined ? [] : context.actions.slice(0, context.actionIndex);
}

function isValidTimeSignature(numerator: number, denominator: number): boolean {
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

export function projectLoopStateThroughPriorBatchActions(
    live: TransportState,
    context: HandlerValidationContext | undefined
): TransportState {
    let projected = live;
    for (const action of priorActions(context)) {
        if (
            action.type === 'setTimeSignature' &&
            isValidTimeSignature(action.payload.numerator, action.payload.denominator)
        ) {
            projected = {
                ...projected,
                timeSignatureNumerator: action.payload.numerator,
                timeSignatureDenominator: action.payload.denominator,
            };
        } else if (action.type === 'setLoopEnabled') {
            if (!action.payload.enabled) {
                projected = { ...projected, isLooping: false };
            } else {
                const region = resolveLoopEnableRegion(projected);
                if (region) {
                    projected = { ...projected, ...region, isLooping: true };
                } else if (projected.loopEnd > projected.loopStart) {
                    projected = { ...projected, isLooping: true };
                }
            }
        } else if (action.type === 'toggleLoop') {
            const next = resolveNextLoopRegion(projected);
            if (next) {
                projected = { ...projected, ...next };
            }
        } else if (
            action.type === 'setLoopRegion' &&
            Number.isFinite(action.payload.startBeat) &&
            Number.isFinite(action.payload.endBeat)
        ) {
            const bounds = normalizeLoopRegionBounds(action.payload.startBeat, action.payload.endBeat);
            projected = {
                ...projected,
                ...bounds,
                isLooping: bounds.loopEnd > bounds.loopStart ? projected.isLooping : false,
            };
        } else if (
            action.type === 'restoreLoopRegion' &&
            isValidLoopRegion(action.payload.expected) &&
            isValidLoopRegion(action.payload.replacement)
        ) {
            projected = { ...projected, ...action.payload.replacement };
        }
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
