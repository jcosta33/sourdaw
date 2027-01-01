import { getPlannedDisplayTrackState, getPluginById } from '#/modules/Arrangement/useCases';

import { modulationDisplayPort } from '../../../ports/modulationDisplay';

export function registerModulationDisplayTestDependencies(): void {
    modulationDisplayPort.configure({
        getPlannedDisplayTrackState,
        getParameterName: (deviceType, parameterId) =>
            getPluginById(deviceType)?.parameters.find((parameter) => parameter.id === parameterId)?.name,
    });
}
