import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { setAutomationLaneEnabled } from '../../useCases/automation/setAutomationLaneEnabled';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import { isSetAutomationLaneEnabledSessionEntry } from './isSetAutomationLaneEnabledSessionEntry';

type ProjectedLane = {
    readonly parameterName: string;
    readonly enabled: boolean;
};

function getLane(laneId: string) {
    return getAutomationStoreState()?.lanes.find((lane) => lane.id === laneId);
}

function projectLaneState(laneId: string, context?: HandlerValidationContext): ProjectedLane | undefined {
    const liveLane = getLane(laneId);
    let projected: ProjectedLane | undefined;
    if (liveLane) {
        projected = { parameterName: liveLane.parameterName, enabled: liveLane.enabled };
    }
    if (!context) {
        return projected;
    }
    for (const candidate of context.actions.slice(0, context.actionIndex)) {
        if (candidate.type === 'addAutomationLane' && candidate.payload.laneId === laneId && !projected) {
            projected = { parameterName: candidate.payload.parameterName, enabled: true };
        } else if (candidate.type === 'removeAutomationLane' && candidate.payload.laneId === laneId) {
            projected = undefined;
        } else if (candidate.type === 'setAutomationLaneEnabled' && candidate.payload.laneId === laneId && projected) {
            projected = { ...projected, enabled: candidate.payload.enabled };
        }
    }
    return projected;
}

function getLabel(enabled: boolean, parameterName?: string): string {
    const verb = enabled ? 'Enable' : 'Disable';
    if (!parameterName) {
        return `${verb} automation`;
    }
    return `${verb} automation: ${parameterName}`;
}

export const handleSetAutomationLaneEnabled = createHandler<'setAutomationLaneEnabled'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => typeof action.payload.expectedEnabled === 'boolean',
    validate: (action, context) => {
        if (action.payload.expectedEnabled === undefined) {
            return true;
        }
        const projected = projectLaneState(action.payload.laneId, context);
        return projected !== undefined && projected.enabled === action.payload.expectedEnabled;
    },
    execute: (action) => {
        const lane = getLane(action.payload.laneId);
        if (
            action.payload.expectedEnabled !== undefined &&
            (!lane || lane.enabled !== action.payload.expectedEnabled)
        ) {
            return { status: 'conflict' };
        }
        if (!lane || lane.enabled === action.payload.enabled) {
            return { status: 'no-write' };
        }
        setAutomationLaneEnabled(action.payload);
        return { status: 'written' };
    },
    describe: (action, context) => {
        const lane = projectLaneState(action.payload.laneId, context);
        const label = getLabel(action.payload.enabled, lane?.parameterName);
        if (!lane || lane.enabled === action.payload.enabled) {
            return { label };
        }
        const currentEnabled = lane.enabled;
        return {
            label,
            inverseAction: {
                type: 'setAutomationLaneEnabled',
                payload: {
                    laneId: action.payload.laneId,
                    enabled: currentEnabled,
                    expectedEnabled: action.payload.enabled,
                },
            },
            redoAction: {
                type: 'setAutomationLaneEnabled',
                payload: {
                    laneId: action.payload.laneId,
                    enabled: action.payload.enabled,
                    expectedEnabled: currentEnabled,
                },
            },
        };
    },
    isNoop: (action) => {
        const lane = getLane(action.payload.laneId);
        if (
            action.payload.expectedEnabled !== undefined &&
            (!lane || lane.enabled !== action.payload.expectedEnabled)
        ) {
            return false;
        }
        return !lane || lane.enabled === action.payload.enabled;
    },
    validateSessionEntry: isSetAutomationLaneEnabledSessionEntry,
    undoable: true,
});
