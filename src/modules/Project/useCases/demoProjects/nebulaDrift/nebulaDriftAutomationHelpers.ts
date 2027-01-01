import { createAutomationLane } from '#/modules/Automation/useCases';

type AutomationLaneRange = readonly [min: number, max: number];

export type NebulaLane = ReturnType<typeof createAutomationLane>;

export function mkLane(trackId: string, parameterId: string, label: string, range: AutomationLaneRange): NebulaLane {
    return createAutomationLane(trackId, parameterId, label, range[0], range[1]);
}
