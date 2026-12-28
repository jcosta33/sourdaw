import { executableAppActionDescriptorByType, isExecutableAppActionType } from './executableAppActionRegistry';
import { type ExecutableAppActionDescriptor } from './executableDescriptors/sharedDescriptorParts';

/**
 * Whether a provider-authored command list or transform emit must refuse this action type: the
 * command stays executable for the UI, undo and stored commands but cannot be grounded for an agent.
 */
export function isProviderWithheldAppActionType(actionType: string): boolean {
    if (!isExecutableAppActionType(actionType)) {
        return false;
    }
    return isWithheld(executableAppActionDescriptorByType.get(actionType));
}

function isWithheld(descriptor: ExecutableAppActionDescriptor | undefined): boolean {
    return descriptor?.discoverability === 'withheld';
}
