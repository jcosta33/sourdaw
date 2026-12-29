import { getPlannedDisplayTrackState, getPluginById } from '#/modules/Arrangement/useCases';

import { setModulationDisplayDependencies } from '../../../services/modulationDisplayDependencies';

export function registerModulationDisplayTestDependencies(): void {
    setModulationDisplayDependencies({
        getPlannedDisplayTrackState,
        getParameterName: (deviceType, parameterId) =>
            getPluginById(deviceType)?.parameters.find((parameter) => parameter.id === parameterId)?.name,
    });
}
