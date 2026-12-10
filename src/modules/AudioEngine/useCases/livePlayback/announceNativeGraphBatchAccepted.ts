import { defaultNativeGraphAcceptanceState, nativeGraphAcceptanceStore } from '../../stores/nativeGraphAcceptanceStore';

/** Tell `nativeGraphAcceptanceStore`'s readers that the native live engine accepted a graph batch. */
export function announceNativeGraphBatchAccepted(): void {
    nativeGraphAcceptanceStore.update((state) => ({
        revision: (state ?? defaultNativeGraphAcceptanceState).revision + 1,
    }));
}
