import { restoreAutomationSnapshot } from '#/modules/Automation/useCases';

import {
    createNebulaDriftBedGainLanes,
    createNebulaDriftBusGainLanes,
    createNebulaDriftLeadGainLanes,
    createNebulaDriftPadGainLanes,
    createNebulaDriftTextureGainLanes,
} from './nebulaDriftGainAutomation';
import {
    createNebulaDriftMasterModulationLanes,
    createNebulaDriftGrainAndWildLanes,
} from './nebulaDriftModulationAutomation';
import {
    createNebulaDriftRiseAndMistLanes,
    createNebulaDriftSweepLanes,
    createNebulaDriftVeilLanes,
} from './nebulaDriftMotionAutomation';
import {
    createNebulaDriftFilterToneLanes,
    createNebulaDriftPanLanes,
    createNebulaDriftTextureToneLanes,
} from './nebulaDriftPanAutomation';
import {
    createNebulaDriftBassAndLevainLanes,
    createNebulaDriftGrowlAndTextureLanes,
    createNebulaDriftSitarLanes,
    createNebulaDriftToasterLanes,
} from './nebulaDriftPerformanceAutomation';

import type { NebulaDriftTracks } from './createNebulaDriftTracks';

export function restoreNebulaDriftAutomation(nebula: NebulaDriftTracks): void {
    const padGainLanes = createNebulaDriftPadGainLanes(nebula);
    const lanes = [
        ...createNebulaDriftBedGainLanes(nebula),
        ...createNebulaDriftTextureGainLanes(nebula),
        ...createNebulaDriftLeadGainLanes(nebula),
        ...createNebulaDriftBusGainLanes(nebula),
        ...padGainLanes,
        ...createNebulaDriftPanLanes(nebula),
        ...createNebulaDriftFilterToneLanes(nebula),
        ...createNebulaDriftTextureToneLanes(nebula),
        ...createNebulaDriftMasterModulationLanes(nebula),
        ...createNebulaDriftGrainAndWildLanes(nebula),
        ...createNebulaDriftSweepLanes(nebula),
        ...createNebulaDriftRiseAndMistLanes(nebula),
        ...createNebulaDriftVeilLanes(nebula),
        ...createNebulaDriftGrowlAndTextureLanes(nebula),
        ...createNebulaDriftSitarLanes(nebula),
        ...createNebulaDriftBassAndLevainLanes(nebula),
        ...createNebulaDriftToasterLanes(nebula),
    ];
    restoreAutomationSnapshot({ lanes });
}
