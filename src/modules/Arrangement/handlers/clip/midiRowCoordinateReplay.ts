import { isMidiRowCoordinateCapture } from '#/modules/MIDI/useCases';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

type RowAction = Extract<AppAction, { type: 'slipClipContent' | 'trimClipStart' }>;
type TrimAction = Extract<RowAction, { type: 'trimClipStart' }>;
type Capture = NonNullable<RowAction['payload']['midiRowCoordinates']>;
type Pair = { action: RowAction; inverseAction: RowAction; redoAction: RowAction };

function isRowAction(action: AppAction | null | undefined): action is RowAction {
    return action?.type === 'slipClipContent' || action?.type === 'trimClipStart';
}
function hasCapture(action: RowAction): boolean {
    return Object.hasOwn(action.payload, 'midiRowCoordinates');
}
function withoutExpectedState(payload: object): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(payload).filter(
            ([key]) =>
                key !== 'expectedStartBeat' &&
                key !== 'expectedOffset' &&
                key !== 'expectedMidiOffsetBeats' &&
                key !== 'expectedLoopOriginBeat' &&
                key !== 'appliedLoopOriginBeat'
        )
    );
}
function isFiniteBeat(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}
function isCapturedOffset(value: unknown): value is number | null {
    return value === null || isFiniteBeat(value);
}
function reverseCapture(capture: Capture): Capture {
    return {
        beatDelta: -capture.beatDelta,
        coordinates: capture.coordinates.map((row) => ({
            ...row,
            beforeBeat: row.afterBeat,
            afterBeat: row.beforeBeat,
        })),
    };
}
type SlipAction = Extract<RowAction, { type: 'slipClipContent' }>;

function hasValidSlipExpectedFields(payload: SlipAction['payload']): boolean {
    const validAnchor =
        !Object.hasOwn(payload, 'expectedLoopOriginBeat') || isCapturedOffset(payload.expectedLoopOriginBeat);
    const validOffset = !Object.hasOwn(payload, 'expectedOffset') || isFiniteBeat(payload.expectedOffset);
    return validAnchor && validOffset;
}

function hasValidSlipAnchor(payload: SlipAction['payload']): boolean {
    return !Object.hasOwn(payload, 'loopOriginBeat') || isCapturedOffset(payload.loopOriginBeat);
}

function hasValidSlipRowLift(
    action: SlipAction,
    inverse: SlipAction,
    inverseCapture: Capture,
    originalCapture: Capture | undefined
): boolean {
    if (!isFiniteBeat(inverse.payload.rowLiftBeats) || inverse.payload.rowLiftBeats !== -inverseCapture.beatDelta) {
        return false;
    }
    if (!hasCapture(action)) {
        return true;
    }
    return isFiniteBeat(action.payload.rowLiftBeats) && action.payload.rowLiftBeats === -originalCapture!.beatDelta;
}

function isSlipAction(action: RowAction): action is SlipAction {
    return action.type === 'slipClipContent';
}

function isValidMidiSlipPayload(payload: SlipAction['payload']): boolean {
    return payload.clipType === 'midi' && isFiniteBeat(payload.offset) && hasValidSlipExpectedFields(payload);
}

function isSlipPairCoherent(pair: Pair, inverseCapture: Capture, originalCapture: Capture | undefined): boolean {
    const { action, inverseAction: inverse, redoAction: redo } = pair;
    if (!isSlipAction(action) || !isSlipAction(inverse) || !isSlipAction(redo)) {
        return false;
    }
    if (
        !isValidMidiSlipPayload(action.payload) ||
        !isValidMidiSlipPayload(inverse.payload) ||
        !isValidMidiSlipPayload(redo.payload)
    ) {
        return false;
    }
    if (!hasValidSlipAnchor(action.payload) || !hasValidSlipAnchor(inverse.payload)) {
        return false;
    }
    return hasValidSlipRowLift(action, inverse, inverseCapture, originalCapture);
}

function isOriginalTrimCaptureCoherent(action: TrimAction): boolean {
    return (
        !hasCapture(action) ||
        ((!Object.hasOwn(action.payload, 'audioOffsetBeats') || isCapturedOffset(action.payload.audioOffsetBeats)) &&
            isCapturedOffset(action.payload.midiOffsetBeats) &&
            Object.hasOwn(action.payload, 'loopOriginBeat') &&
            (action.payload.loopOriginBeat === null || isFiniteBeat(action.payload.loopOriginBeat)))
    );
}

function isTrimPairCoherent(pair: Pair, inverseCapture: Capture): boolean {
    const { action, inverseAction: inverse } = pair;
    if (action.type === 'trimClipStart' && inverse.type === 'trimClipStart') {
        const startDelta = Math.max(0, action.payload.newStartBeat) - inverse.payload.newStartBeat;
        const previousOffset = inverse.payload.midiOffsetBeats;
        const previousOffsetValue = previousOffset ?? 0;
        return (
            isFiniteBeat(action.payload.newStartBeat) &&
            isFiniteBeat(inverse.payload.newStartBeat) &&
            inverse.payload.newStartBeat >= 0 &&
            Object.hasOwn(inverse.payload, 'loopOriginBeat') &&
            (inverse.payload.loopOriginBeat === null || isFiniteBeat(inverse.payload.loopOriginBeat)) &&
            (!Object.hasOwn(inverse.payload, 'audioOffsetBeats') ||
                isCapturedOffset(inverse.payload.audioOffsetBeats)) &&
            isCapturedOffset(previousOffset) &&
            isFiniteBeat(startDelta) &&
            isOriginalTrimCaptureCoherent(action) &&
            isFiniteBeat(previousOffsetValue + startDelta + inverseCapture.beatDelta)
        );
    }
    return false;
}

function isCompletePair(pair: Pair): boolean {
    const { action, inverseAction: inverse, redoAction: redo } = pair;
    const inverseCapture = inverse.payload.midiRowCoordinates;
    const redoCapture = redo.payload.midiRowCoordinates;
    const originalCapture = action.payload.midiRowCoordinates;
    if (
        action.type !== inverse.type ||
        action.type !== redo.type ||
        action.payload.clipId !== inverse.payload.clipId ||
        action.payload.clipId !== redo.payload.clipId ||
        action.payload.clipId.length === 0 ||
        !isMidiRowCoordinateCapture(inverseCapture) ||
        !isMidiRowCoordinateCapture(redoCapture) ||
        inverseCapture.beatDelta !== -redoCapture.beatDelta
    ) {
        return false;
    }
    if (
        hasCapture(action) &&
        (!isMidiRowCoordinateCapture(originalCapture) || originalCapture.beatDelta !== redoCapture.beatDelta)
    ) {
        return false;
    }
    // A recorded redo carries the guard its description added; the fresh action never does.
    const { midiRowCoordinates: _redoCapture, ...redoWithGuard } = redo.payload;
    const { midiRowCoordinates: _actionCapture, ...originalWithGuard } = action.payload;
    const redoRequest = withoutExpectedState(redoWithGuard);
    const originalRequest = withoutExpectedState(originalWithGuard);
    if (!valuesEqual(originalRequest, redoRequest)) {
        return false;
    }
    if (action.type === 'slipClipContent') {
        return isSlipPairCoherent(pair, inverseCapture, originalCapture);
    }
    return isTrimPairCoherent(pair, inverseCapture);
}

/**
 * Each handler owns its pairs; hydration rebinds separate captures after validation.
 * Only this counteraction's own capture restores a row exactly. A row absent from
 * it receives semantic translation, even when another history entry captured it.
 */
export function createMidiRowCoordinateReplay(actionType: RowAction['type']) {
    const pairs = new WeakMap<RowAction, Pair>();
    const pending = new WeakMap<RowAction, Pair>();
    function bind(pair: Pair): void {
        pairs.set(pair.inverseAction, pair);
        pairs.set(pair.redoAction, pair);
    }
    return {
        describe: (action: RowAction, inverseAction: RowAction, redoAction: RowAction) => {
            const pair = { action, inverseAction, redoAction };
            pending.set(action, pair);
            // Replay's describe is discarded by skipUndo. Never bind action
            // itself here: it must keep its actual history counterpart. An
            // unexecuted description has no capture and retains the existing
            // arithmetic compensation route if execution throws partway through.
            return { inverseAction, redoAction };
        },
        canExecute: (action: RowAction): boolean => {
            const pair = pairs.get(action);
            return pair ? isCompletePair(pair) : !hasCapture(action);
        },
        getPair: (action: RowAction): Pair | undefined => pairs.get(action),
        recordApplied: (action: RowAction, capture: Capture): void => {
            const description = pending.get(action);
            if (description) {
                description.inverseAction.payload.midiRowCoordinates = capture;
                description.redoAction.payload.midiRowCoordinates = reverseCapture(capture);
                if (description.inverseAction.type === 'slipClipContent') {
                    description.inverseAction.payload.rowLiftBeats = capture.beatDelta === 0 ? 0 : -capture.beatDelta;
                }
                bind(description);
                pending.delete(action);
            }
            const pair = pairs.get(action);
            if (pair) {
                const counterpart = pair.inverseAction === action ? pair.redoAction : pair.inverseAction;
                counterpart.payload.midiRowCoordinates = capture;
            }
        },
        prepareAbort: (action: RowAction) => {
            const pair = pairs.get(action);
            const inverseCapture = pair?.inverseAction.payload.midiRowCoordinates;
            const redoCapture = pair?.redoAction.payload.midiRowCoordinates;
            return () => {
                if (!pair) {
                    return;
                }
                if (inverseCapture === undefined) {
                    delete pair.inverseAction.payload.midiRowCoordinates;
                } else {
                    pair.inverseAction.payload.midiRowCoordinates = inverseCapture;
                }
                if (redoCapture === undefined) {
                    delete pair.redoAction.payload.midiRowCoordinates;
                } else {
                    pair.redoAction.payload.midiRowCoordinates = redoCapture;
                }
                bind(pair);
            };
        },
        validateSessionEntry: (entry: HandlerSessionActionEntry): boolean => {
            if (!isRowAction(entry.action) || entry.action.type !== actionType) {
                return false;
            }
            if (!isRowAction(entry.inverseAction)) {
                return (
                    !hasCapture(entry.action) &&
                    (entry.redoAction === undefined || !isRowAction(entry.redoAction) || !hasCapture(entry.redoAction))
                );
            }
            const carriesCapture =
                hasCapture(entry.action) ||
                hasCapture(entry.inverseAction) ||
                (isRowAction(entry.redoAction) && hasCapture(entry.redoAction));
            // Existing saved entries retain their current admission policy.
            if (!carriesCapture) {
                return true;
            }
            if (!isRowAction(entry.redoAction)) {
                return false;
            }
            const pair = { action: entry.action, inverseAction: entry.inverseAction, redoAction: entry.redoAction };
            if (!isCompletePair(pair)) {
                return false;
            }
            bind(pair);
            return true;
        },
    };
}
