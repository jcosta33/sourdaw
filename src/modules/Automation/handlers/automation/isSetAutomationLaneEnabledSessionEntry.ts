import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

type LaneEnabledPayload = Extract<AppAction, { type: 'setAutomationLaneEnabled' }>['payload'];

function areLaneEnabledLegsValid(
    forward: LaneEnabledPayload,
    inverse: LaneEnabledPayload,
    redo: LaneEnabledPayload
): boolean {
    if (inverse.laneId !== forward.laneId || redo.laneId !== forward.laneId) {
        return false;
    }
    if (inverse.enabled === forward.enabled || redo.expectedEnabled === undefined) {
        return false;
    }
    if (inverse.expectedEnabled !== forward.enabled || redo.enabled !== forward.enabled) {
        return false;
    }
    return redo.expectedEnabled === inverse.enabled;
}

/**
 * Keeps only a real enablement flip's guarded swap on the same lane, or a lane no-op/missing entry
 * that recorded neither an inverse nor a redo. Live `expectedEnabled` on the forward is allowed.
 */
export function isSetAutomationLaneEnabledSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setAutomationLaneEnabled') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'setAutomationLaneEnabled' || redoAction?.type !== 'setAutomationLaneEnabled') {
        return false;
    }
    return areLaneEnabledLegsValid(action.payload, inverseAction.payload, redoAction.payload);
}
