import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { defaultToasterState, toasterStore } from '../../stores/toasterStore';

export function useToasterPlayhead(deviceId: string): number {
    return useStoreSelector(
        toasterStore,
        (instances) => instances?.[deviceId]?.currentStep ?? defaultToasterState.currentStep
    );
}
