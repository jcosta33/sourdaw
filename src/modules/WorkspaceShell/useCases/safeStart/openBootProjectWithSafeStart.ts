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
    setPluginSafeStartPolicy(input.policy);
    await beginSafeStartProjectOpen({
        projectId: input.projectId,
        projectName: input.projectName,
    });
    try {
        const loaded = await loadProject({ shouldContinue: input.shouldContinue });
        if (!input.shouldContinue()) {
            setPluginSafeStartPolicy({ mode: 'normal' });
            disarmPluginSafeStartForNextSwitch();
            return;
        }
        if (loaded) {
            disarmPluginSafeStartForNextSwitch();
        } else {
            setPluginSafeStartPolicy({ mode: 'normal' });
            disarmPluginSafeStartForNextSwitch();
        }
        ensureTrackStrips();
    } catch (error) {
        setPluginSafeStartPolicy({ mode: 'normal' });
        disarmPluginSafeStartForNextSwitch();
        throw error;
    } finally {
        void endSafeStartProjectOpen();
    }
}
