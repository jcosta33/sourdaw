import { type Track } from '#/modules/Arrangement/stores';
import { type HandlerValidationContext } from '#/utils/handlerContract';

type ModulationDisplayDependencies = {
    getPlannedDisplayTrackState: (context: HandlerValidationContext, trackId: string) => Track | null;
    getParameterName: (deviceType: string, parameterId: string) => string | undefined;
};

let dependencies: ModulationDisplayDependencies | undefined;

export const modulationDisplayPort = {
    configure(value: ModulationDisplayDependencies): void {
        dependencies = value;
    },
    read(): ModulationDisplayDependencies {
        if (!dependencies) {
            throw new Error(
                'modulationDisplayPort.read: dependencies are not registered; call bootstrapApplication() from #/app/bootstrap'
            );
        }
        return dependencies;
    },
};
