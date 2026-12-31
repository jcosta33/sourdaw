import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';

import { crumbsEngineAttachmentStore } from '../../stores/crumbsEngineAttachmentStore';
import { crumbsNativeLifecycleStore } from '../../stores/crumbsNativeLifecycleStore';
import { crumbsStore } from '../../stores/crumbsStore';
import { readCrumbsEngineReadiness } from '../../useCases/crumbsLifecycle/readCrumbsEngineReadiness';

/**
 * Read rather than remembered, so the status follows the engine instead of one promise resolved at mount.
 * {@link readCrumbsEngineReadiness} states what each witness is worth.
 */
export function useCrumbsEngineReadiness(deviceId: string): boolean | null {
    const attachedNatively = useStoreSelector(crumbsEngineAttachmentStore, (ids) => ids?.has(deviceId) === true);
    const hasInstanceState = useStoreSelector(crumbsStore, (instances) => instances?.[deviceId] !== undefined);
    const nativeLifecycle = useStore(crumbsNativeLifecycleStore)[deviceId];

    return readCrumbsEngineReadiness({ attachedNatively, hasInstanceState, nativeLifecycle });
}
