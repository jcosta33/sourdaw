import { type Track } from '#/modules/Arrangement/stores';
import { type HandlerValidationContext } from '#/utils/handlerContract';

type ModulationDisplayDependencies = {
    getPlannedDisplayTrackState: (context: HandlerValidationContext, trackId: string) => Track | null;
    getParameterName: (deviceType: string, parameterId: string) => string | undefined;
};

let dependencies: ModulationDisplayDependencies | null = null;

export function setModulationDisplayDependencies(value: ModulationDisplayDependencies): void {
    dependencies = value;
}

export function readModulationDisplayDependencies(): ModulationDisplayDependencies {
    if (!dependencies) {
        throw new Error('Modulation display dependencies are not registered');
    }
    return dependencies;
}
