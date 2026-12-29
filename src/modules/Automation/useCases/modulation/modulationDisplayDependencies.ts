import { type Track } from '#/modules/Arrangement/stores';
import { type HandlerValidationContext } from '#/utils/handlerContract';

export type ModulationDisplayDependencies = {
    getPlannedDisplayTrackState: (context: HandlerValidationContext, trackId: string) => Track | null;
    getParameterName: (deviceType: string, parameterId: string) => string | undefined;
};

export const modulationDisplayDependencies: { value: ModulationDisplayDependencies | null } = { value: null };
