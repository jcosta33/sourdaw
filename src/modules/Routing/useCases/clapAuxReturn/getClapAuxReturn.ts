import { trackStore } from '#/modules/Arrangement/stores';

import { type ClapAuxReturn } from '../../events/routingAppActions';
import { getClapAuxReturns, readClapAuxReturn } from '../../stores/clapAuxReturnStore';

export function getClapAuxReturn(busId: string, options?: { replaceMissingSingleton?: boolean }): ClapAuxReturn | null {
    const current = readClapAuxReturn(busId);
    if (current || !options?.replaceMissingSingleton) {
        return current;
    }
    const [only, sibling] = getClapAuxReturns();
    const tracks = trackStore.value?.tracks;
    if (only && !sibling && tracks && !tracks.some((track) => track.id === only.busId && track.kind === 'bus')) {
        return only;
    }
    return null;
}
