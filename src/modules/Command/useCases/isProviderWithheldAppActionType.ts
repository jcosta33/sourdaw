import { executableAppActionDescriptorByType, isExecutableAppActionType } from './executableAppActionRegistry';

/**
 * Whether a provider-authored command list or transform emit must refuse this action type: the
 * command stays executable for the UI, undo and stored commands but cannot be grounded for an agent.
 */
export function isProviderWithheldAppActionType(actionType: string): boolean {
    if (!isExecutableAppActionType(actionType)) {
        return false;
    }
    const descriptor = executableAppActionDescriptorByType.get(actionType);
    return descriptor !== undefined && 'discoverability' in descriptor && descriptor.discoverability === 'withheld';
}
