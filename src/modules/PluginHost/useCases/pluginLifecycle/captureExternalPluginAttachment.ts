import { externalPluginParameterStore } from '../../stores/externalPluginParameterStore';

import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';

export function captureExternalPluginAttachment(instanceId: string): (() => boolean) | null {
    function attached(): boolean {
        return externalPluginParameterStore.value?.byInstanceId[instanceId]?.engineAttached === true;
    }

    if (!attached()) {
        return null;
    }
    const token = externalPluginStateCaptureAuthority.current(instanceId);
    return () => attached() && externalPluginStateCaptureAuthority.isCurrent(instanceId, token);
}
