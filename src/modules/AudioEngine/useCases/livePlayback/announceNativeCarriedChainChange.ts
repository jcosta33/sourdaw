import { defaultNativeCarriedChainState, nativeCarriedChainStore } from '../../stores/nativeCarriedChainStore';

/** Tell `nativeCarriedChainStore`'s readers that the record of carried devices changed. */
export function announceNativeCarriedChainChange(): void {
    nativeCarriedChainStore.update((state) => ({
        revision: (state ?? defaultNativeCarriedChainState).revision + 1,
    }));
}
