import { getSendAutomationBusId } from '#/modules/Automation/useCases';

import { automationState } from './automationState';
import { restoreAutomationBaseValue, type RestoreAutomationBaseValueInput } from './restoreAutomationBaseValue';

export function retireMissingCompoundAutomation({
    lane,
    track,
    landTime,
    linkedRelease,
}: {
    lane: NonNullable<typeof automationState.deliveredLaneSnapshot>[number];
    track: ReturnType<typeof automationState.trackIndex.get>;
    landTime: () => number;
    linkedRelease: NonNullable<RestoreAutomationBaseValueInput['linkedRelease']>;
}): void {
    if (
        lane.parameterId === 'gain' ||
        lane.parameterId === 'pan' ||
        getSendAutomationBusId(lane.parameterId) !== null
    ) {
        return;
    }
    const previous = automationState.drivingLanes.get(lane.id);
    if (
        !previous ||
        !track ||
        previous.trackId !== lane.trackId ||
        previous.parameterId !== lane.parameterId ||
        previous.clipId !== lane.clipId
    ) {
        return;
    }
    restoreAutomationBaseValue({
        lane: previous,
        track,
        landTime: landTime(),
        linkedRelease,
        compoundOnly: {
            onDeferred: () => {
                automationState.drivingLanes.delete(lane.id);
                automationState.pluginParamSlew.delete(lane.id);
            },
        },
    });
}
