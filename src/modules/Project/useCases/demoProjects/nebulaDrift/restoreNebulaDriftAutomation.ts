import { restoreAutomationSnapshot } from '#/modules/Automation/useCases';

import { createNebulaDriftGainLanes } from './nebulaDriftGainAutomation';
import { createNebulaDriftModulationLanes } from './nebulaDriftModulationAutomation';
import { createNebulaDriftMotionLanes } from './nebulaDriftMotionAutomation';
import { createNebulaDriftPanLanes } from './nebulaDriftPanAutomation';
import { createNebulaDriftPerformanceLanes } from './nebulaDriftPerformanceAutomation';

import type { NebulaDriftTracks } from './createNebulaDriftTracks';

export function restoreNebulaDriftAutomation(nebula: NebulaDriftTracks): void {
    const lanes = [
        ...createNebulaDriftGainLanes(nebula),
        ...createNebulaDriftPanLanes(nebula),
        ...createNebulaDriftModulationLanes(nebula),
        ...createNebulaDriftMotionLanes(nebula),
        ...createNebulaDriftPerformanceLanes(nebula),
    ];
    restoreAutomationSnapshot({ lanes });
}
