import { getPlannedDisplayTrackState, getPluginById } from '#/modules/Arrangement/useCases';

import { setModulationDisplayDependencies } from '../../../useCases/modulation/setModulationDisplayDependencies';

export function registerModulationDisplayTestDependencies(): void {
    setModulationDisplayDependencies({
        getPlannedDisplayTrackState,
        getParameterName: (deviceType, parameterId) =>
            getPluginById(deviceType)?.parameters.find((parameter) => parameter.id === parameterId)?.name,
    });
}
