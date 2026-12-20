import { isRecord } from '#/utils/structuralEquality';
import { MAX_TRANSPORT_BARS, MIN_TRANSPORT_BARS } from '#/utils/transportBarsLimits';

type TransportBarsActionType = 'setCountInBars' | 'setPreRollBars';

type TransportBarsLeg = { readonly bars: number; readonly expectedBars: number | undefined };

function isWholeBarsInRange(bars: unknown): bars is number {
    return (
        typeof bars === 'number' && Number.isInteger(bars) && bars >= MIN_TRANSPORT_BARS && bars <= MAX_TRANSPORT_BARS
    );
}

function readTransportBarsLeg(action: unknown, actionType: TransportBarsActionType): TransportBarsLeg | null {
    if (!isRecord(action) || action.type !== actionType || !isRecord(action.payload)) {
        return null;
    }
    const { bars, expectedBars } = action.payload;
    if (!isWholeBarsInRange(bars) || (expectedBars !== undefined && !isWholeBarsInRange(expectedBars))) {
        return null;
    }
    return { bars, expectedBars };
}

/**
 * A saved count-in or pre-roll entry replays only when its forward, inverse and redo are each that
 * same action with whole bars, and a whole expected bar count when it carries one, inside the range the setting accepts.
 * Guarded expectations bind each reversal to its predecessor; entries written before those guards remain readable.
 */
export function validateTransportBarsSessionEntry(
    actionType: TransportBarsActionType,
    entry: { readonly action?: unknown; readonly inverseAction?: unknown; readonly redoAction?: unknown }
): boolean {
    const forward = readTransportBarsLeg(entry.action, actionType);
    const inverse = readTransportBarsLeg(entry.inverseAction, actionType);
    const redo = readTransportBarsLeg(entry.redoAction, actionType);
    if (forward === null || inverse === null || redo === null) {
        return false;
    }
    return (
        (inverse.expectedBars === undefined || inverse.expectedBars === forward.bars) &&
        redo.bars === forward.bars &&
        (redo.expectedBars === undefined || redo.expectedBars === inverse.bars)
    );
}
