import { createStore } from '#/infra/store/createStore';
import { type ClapAuxReturn } from '#/modules/Routing/events';

export const nativeClapAuxReturnStatusStore = createStore<{
    route: ClapAuxReturn | null;
    active: boolean;
    layoutWitness?: string;
    reason: string | null;
}>({ initialData: { route: null, active: false, reason: null } });
