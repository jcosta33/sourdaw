import { createStore } from '#/infra/store/createStore';
import { type ClapAuxReturn } from '#/modules/Routing/events';
import { type readClapAuxReturnWitness } from '#/modules/Routing/stores';

export const invalidatedClapAuxReturnReason =
    'The CLAP instrument restarted or changed its output layout. Select an available output while stopped.';

type NativeClapAuxReturnStatus = {
    route: ClapAuxReturn;
    active: boolean;
    witness?: NonNullable<ReturnType<typeof readClapAuxReturnWitness>>;
    admission?: { engineIncarnation: string; batchesApplied: number; connectedBatch: number };
    disconnectState?: 'saving' | 'reconcile';
    reason: string | null;
};

type StatusesByBus = Readonly<Partial<Record<string, NativeClapAuxReturnStatus>>>;

export const nativeClapAuxReturnStatusStore = createStore<StatusesByBus>({ initialData: {} });

export function readNativeClapAuxReturnStatus(
    busId: string,
    statuses = nativeClapAuxReturnStatusStore.value
): NativeClapAuxReturnStatus | undefined {
    return statuses && Object.hasOwn(statuses, busId) ? statuses[busId] : undefined;
}

export function setNativeClapAuxReturnStatus(busId: string, status: NativeClapAuxReturnStatus | undefined): void {
    const current = nativeClapAuxReturnStatusStore.value;
    if (status) {
        nativeClapAuxReturnStatusStore.set({ ...current, [busId]: status });
        return;
    }
    const remaining = Object.entries(current ?? {}).filter(([id]) => id !== busId);
    nativeClapAuxReturnStatusStore.set(Object.fromEntries(remaining));
}
