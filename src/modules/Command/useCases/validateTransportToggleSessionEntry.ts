import { isRecord } from '#/utils/structuralEquality';

type TransportToggleActionType = 'toggleCountIn' | 'togglePreRoll';

type ToggleLeg = { readonly enabled: boolean; readonly expectedEnabled: boolean | undefined };

function readToggleLeg(action: unknown, actionType: TransportToggleActionType): ToggleLeg | null {
    if (!isRecord(action) || action.type !== actionType || !isRecord(action.payload)) {
        return null;
    }
    const { enabled, expectedEnabled } = action.payload;
    if (typeof enabled !== 'boolean' || (expectedEnabled !== undefined && typeof expectedEnabled !== 'boolean')) {
        return null;
    }
    return { enabled, expectedEnabled };
}

/**
 * A saved count-in or pre-roll toggle replays only when its inverse and redo are the two guarded
 * directions of its forward: the inverse restores the other state expecting the one the forward wrote,
 * the redo writes the forward's state expecting the one the inverse restores. A toggle that changed
 * nothing records no entry, so an inverse that restores the forward's own state is no reversal.
 */
export function validateTransportToggleSessionEntry(
    actionType: TransportToggleActionType,
    entry: { readonly action?: unknown; readonly inverseAction?: unknown; readonly redoAction?: unknown }
): boolean {
    const forward = readToggleLeg(entry.action, actionType);
    const inverse = readToggleLeg(entry.inverseAction, actionType);
    const redo = readToggleLeg(entry.redoAction, actionType);
    if (forward === null || inverse === null || redo === null) {
        return false;
    }
    return (
        inverse.enabled !== forward.enabled &&
        inverse.expectedEnabled === forward.enabled &&
        redo.enabled === forward.enabled &&
        redo.expectedEnabled === inverse.enabled
    );
}
