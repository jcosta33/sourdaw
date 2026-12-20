import {
    externalPluginActivationTasks,
    overtakenExternalPluginActivations,
    type ExternalPluginActivationResult,
    type OvertakenExternalPluginActivation,
} from './externalPluginActivationTasks';
import { isSupersededActivation } from './supersededActivationOutcomes';

/**
 * Remember what a superseded task that stayed registered left on its instance, so a later activation can
 * take its place (see `settleOvertakenActivation`).
 */
export function rememberOvertakenTask(
    instanceId: string,
    outcome: ExternalPluginActivationResult,
    task: Promise<ExternalPluginActivationResult>,
    leftOnInstance: OvertakenExternalPluginActivation
): void {
    if (externalPluginActivationTasks.get(instanceId) === task && isSupersededActivation(outcome)) {
        overtakenExternalPluginActivations.set(task, leftOnInstance);
    }
}
