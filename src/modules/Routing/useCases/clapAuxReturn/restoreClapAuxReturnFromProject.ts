import { type ClapAuxReturn } from '../../events/routingAppActions';
import { clapAuxReturnStore } from '../../stores/clapAuxReturnStore';

export function restoreClapAuxReturnFromProject(route: ClapAuxReturn | null): void {
    clapAuxReturnStore.set({ route });
}
