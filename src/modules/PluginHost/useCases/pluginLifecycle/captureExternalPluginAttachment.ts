import { externalPluginParameterStore } from '../../stores/externalPluginParameterStore';

import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';

export function captureExternalPluginAttachment(instanceId: string): (() => boolean) | null {
    const attached = () => externalPluginParameterStore.value?.byInstanceId[instanceId]?.engineAttached === true;
    if (!attached()) {
        return null;
    }
    const token = externalPluginStateCaptureAuthority.current(instanceId);
    return () => attached() && externalPluginStateCaptureAuthority.isCurrent(instanceId, token);
}
