import { createStore } from '#/infra/store/createStore';
import { type ClapAuxReturn } from '#/modules/Routing/events';

export const invalidatedClapAuxReturnReason =
    'The CLAP instrument restarted or changed its output layout. Select an available output while stopped.';

export const nativeClapAuxReturnStatusStore = createStore<{
    route: ClapAuxReturn | null;
    active: boolean;
    layoutWitness?: string;
    admission?: { engineIncarnation: string; batchesApplied: number };
    reason: string | null;
}>({ initialData: { route: null, active: false, reason: null } });
