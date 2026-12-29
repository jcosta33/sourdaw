import { trackStore } from '#/modules/Arrangement/stores';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { describeModulationDestination } from '../../useCases/modulation/describeModulationDestination';
import { formatModulationDestination } from '../../useCases/modulation/formatModulationDestination';
import { readModulationDisplayDependencies } from '../../useCases/modulation/readModulationDisplayDependencies';
import { type MappingTarget } from '../../useCases/modulation/removeMapping';

export function describeMappingTarget(target: MappingTarget, context?: HandlerValidationContext): string {
    const tracks = trackStore.value?.tracks ?? [];
    if (context) {
        const track = readModulationDisplayDependencies().getPlannedDisplayTrackState(context, target.targetTrackId);
        return formatModulationDestination(target, describeModulationDestination(track ? [track] : [], target));
    }
    return formatModulationDestination(target, describeModulationDestination(tracks, target));
}
