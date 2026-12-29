import { trackStore } from '#/modules/Arrangement/stores';
import { getPlannedTrackState } from '#/modules/Arrangement/useCases';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import {
    describeModulationDestination,
    formatModulationDestination,
} from '../../services/describeModulationDestination';
import { type MappingTarget } from '../../useCases/modulation/removeMapping';

export function describeMappingTarget(target: MappingTarget, context?: HandlerValidationContext): string {
    const tracks = trackStore.value?.tracks ?? [];
    if (!context) {
        return formatModulationDestination(target, describeModulationDestination(tracks, target));
    }
    const track = getPlannedTrackState(context, target.targetTrackId);
    return formatModulationDestination(target, describeModulationDestination(track ? [track] : [], target));
}
