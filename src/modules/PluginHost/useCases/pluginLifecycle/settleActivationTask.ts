import {
    externalPluginActivationEpoch,
    externalPluginActivationOutcomes,
    externalPluginActivationTasks,
    type ExternalPluginActivationResult,
} from './externalPluginActivationTasks';
import { isSupersededActivation } from './supersededActivationOutcomes';

/**
 * Whether a settled activation records its outcome and drops its task. A superseded answer does not
 * describe the instance: its plugin may hold defaults with no marker, and its registered task is what
 * makes a rebuild's read and a save preserve the stored chunk, so it settles only within its own
 * generation. Any other answer describes the instance a rebuild waited on, so it settles after the
 * epoch moved on too; otherwise a rebuild whose unload rejects would leave the stale task answering
 * every later activation.
 */
function settlesTask(
    instanceId: string,
    activationEpoch: number,
    outcome: ExternalPluginActivationResult,
    task: Promise<ExternalPluginActivationResult>
): boolean {
    if (externalPluginActivationTasks.get(instanceId) !== task) {
        return false;
    }
    if (isSupersededActivation(outcome)) {
        return activationEpoch === externalPluginActivationEpoch.current;
    }
    return true;
}

/** Settle a task: record its outcome and drop it when it settles (see `settlesTask`). */
export function settleActivationTask(
    instanceId: string,
    activationEpoch: number,
    outcome: ExternalPluginActivationResult,
    task: Promise<ExternalPluginActivationResult>
): void {
    if (settlesTask(instanceId, activationEpoch, outcome, task)) {
        externalPluginActivationOutcomes.set(instanceId, outcome);
        externalPluginActivationTasks.delete(instanceId);
    }
}
