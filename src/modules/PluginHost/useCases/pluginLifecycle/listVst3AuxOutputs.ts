import { readVst3AuxOutputs } from '../../repositories/pluginBridge/readVst3AuxOutputs';
import { externalPluginActivationStore } from '../../stores/externalPluginActivationStore';

import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';

export async function listVst3AuxOutputs(instanceId: string) {
    if (externalPluginActivationStore.value?.byInstanceId[instanceId]?.status !== 'active') {
        return { outputs: [], reason: 'The plug-in is not loaded.' } as const;
    }
    try {
        const token = externalPluginStateCaptureAuthority.current(instanceId);
        const outputs = await readVst3AuxOutputs(instanceId);
        if (!externalPluginStateCaptureAuthority.isCurrent(instanceId, token)) {
            return { outputs: [], reason: 'The loaded plug-in changed. Select a current output.' } as const;
        }
        return { outputs, reason: null };
    } catch (error) {
        return {
            outputs: [],
            reason: error instanceof Error ? error.message : 'The VST3 auxiliary outputs are unavailable.',
        } as const;
    }
}
