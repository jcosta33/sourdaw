import { type PluginSafeStartPolicy } from '#/modules/PluginHost/stores';
import { disarmPluginSafeStartForNextSwitch, setPluginSafeStartPolicy } from '#/modules/PluginHost/useCases';
import { loadProject } from '#/modules/Project/useCases';
import { ensureTrackStrips } from '#/modules/Transport/useCases';

import { beginSafeStartProjectOpen } from './beginSafeStartProjectOpen';
import { endSafeStartProjectOpen } from './endSafeStartProjectOpen';

/** Apply the safe-start policy, bracket the boot load with the crash marker, and build strips. */
export async function openBootProjectWithSafeStart(input: {
    policy: PluginSafeStartPolicy;
    projectId?: string;
    projectName?: string;
    shouldContinue: () => boolean;
}): Promise<void> {
    const ownerToken = setPluginSafeStartPolicy(input.policy);
    await beginSafeStartProjectOpen({
        projectId: input.projectId,
        projectName: input.projectName,
    });
    try {
        const loaded = await loadProject({ shouldContinue: input.shouldContinue });
        if (!input.shouldContinue()) {
            disarmPluginSafeStartForNextSwitch({ ownerToken, resetToNormal: true });
            return;
        }
        disarmPluginSafeStartForNextSwitch({ ownerToken, resetToNormal: !loaded });
        const strips = ensureTrackStrips({ collectExternalPluginActivations: true });
        if (strips?.status === 'ready' && strips.externalPluginActivations.length > 0) {
            await Promise.allSettled(strips.externalPluginActivations);
        }
    } catch (error) {
        disarmPluginSafeStartForNextSwitch({ ownerToken, resetToNormal: true });
        throw error;
    } finally {
        void endSafeStartProjectOpen();
    }
}
