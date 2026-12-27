import { locallyEditedExternalInstances } from './acceptedExternalPluginStates';
import { type CarriedExternalPluginState } from './carriedExternalPluginStates';
import {
    type ExternalPluginActivationResult,
    type OvertakenExternalPluginActivation,
} from './externalPluginActivationTasks';
import { restoreCarriedState } from './restoreCarriedState';
import { SUPERSEDED_RESTORE } from './supersededActivationOutcomes';

type CarriedActivationAttempt = {
    isCurrentActivation: () => boolean;
    holdsInstance: () => boolean;
    leftOnInstance: OvertakenExternalPluginActivation;
    restoredCarry?: CarriedExternalPluginState;
};

/**
 * Restore carried live state into a newly loaded instance, marking the
 * instance as locally edited when accepted so a collaborator update will not
 * overwrite unsaved carried edits.
 */
export async function restoreCarriedForActivation(
    input: { pluginId: string; instanceId: string },
    carried: CarriedExternalPluginState,
    attempt: CarriedActivationAttempt,
    attachment: ExternalPluginActivationResult
): Promise<ExternalPluginActivationResult | undefined> {
    const { pluginId, instanceId } = input;
    const result = await restoreCarriedState(instanceId, pluginId, carried, attempt);
    if (result === 'overtaken') {
        attempt.leftOnInstance = { left: 'accepted-carry', carried, attachment };
        return SUPERSEDED_RESTORE;
    }
    if (result === 'superseded') {
        return SUPERSEDED_RESTORE;
    }
    if (result === 'restored') {
        attempt.restoredCarry = carried;
        locallyEditedExternalInstances.add(instanceId);
        return attachment;
    }
    return undefined;
}
