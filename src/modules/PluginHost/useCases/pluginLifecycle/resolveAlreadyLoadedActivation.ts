import { externalPluginActivationOutcomes, type ExternalPluginActivationResult } from './externalPluginActivationTasks';
import { loadedExternalInstances } from './loadedExternalInstances';
import { type settleOvertakenActivation } from './settleOvertakenActivation';

function isRestoreFailure(outcome: ExternalPluginActivationResult | undefined): boolean {
    return outcome?.status === 'failed' && outcome.stage === 'restore';
}

export function resolveAlreadyLoadedActivation(
    instanceId: string,
    stateChunk: string | undefined,
    previous: ReturnType<typeof settleOvertakenActivation>,
    retryRestore: (chunk: string) => Promise<ExternalPluginActivationResult>
): Promise<ExternalPluginActivationResult> | null {
    if (!loadedExternalInstances.has(instanceId) || previous.heldLoad !== null) {
        return null;
    }
    const priorOutcome = externalPluginActivationOutcomes.get(instanceId);
    if (stateChunk && (previous.chunkUnapplied || isRestoreFailure(priorOutcome))) {
        return retryRestore(stateChunk);
    }
    return Promise.resolve(priorOutcome ?? { status: 'active' });
}
