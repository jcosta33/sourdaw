import { trackStore } from '#/modules/Arrangement/stores';

import {
    describeModulationDestination,
    formatModulationDestination,
} from '../../services/describeModulationDestination';
import { type MappingTarget } from '../../useCases/modulation/removeMapping';

export function describeMappingTarget(target: MappingTarget): string {
    const tracks = trackStore.value?.tracks ?? [];
    return formatModulationDestination(target, describeModulationDestination(tracks, target));
}
