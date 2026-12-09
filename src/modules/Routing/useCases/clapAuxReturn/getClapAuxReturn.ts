import { type ClapAuxReturn } from '../../events/routingAppActions';
import { clapAuxReturnStore } from '../../stores/clapAuxReturnStore';

export function getClapAuxReturn(): ClapAuxReturn | null {
    return clapAuxReturnStore.value?.route ?? null;
}
