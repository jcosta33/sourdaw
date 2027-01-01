import { automationParameterRangePort, type AutomationParameterTarget } from './automationParameterRangeDependencies';
import { getSendAutomationBusId } from './getSendAutomationBusId';

export function getNewAutomationLaneParameterRange({
    trackId,
    parameterTargetId,
}: AutomationParameterTarget): { minValue: number; maxValue: number } | null {
    if (parameterTargetId === 'gain' || parameterTargetId === 'pan') {
        return null;
    }
    if (getSendAutomationBusId(parameterTargetId) !== null) {
        return { minValue: 0, maxValue: 1 };
    }

    return automationParameterRangePort.read()({ trackId, parameterTargetId });
}
