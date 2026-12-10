import { getHandlerByType } from '../stores/handlerRegistry';

import {
    executableAppActionDescriptorByType,
    executableAppActionMutationIdempotenceByType,
    executableAppActionMutationIdentityRulesByType,
    type ExecutableAppActionType,
} from './executableAppActionRegistry';
import { getExecutableAppActionOperationVersion } from './getExecutableAppActionOperationVersion';
import { getExecutableCommandConfirmation } from './getExecutableCommandConfirmation';
import { validateVersionedCommandArguments } from './versionedCommandArgumentKeys';

export function getExecutableCommandRegistration<ActionType extends ExecutableAppActionType>(actionType: ActionType) {
    const descriptor = executableAppActionDescriptorByType.get(actionType);
    if (!descriptor) {
        throw new Error(`Executable command is not completely registered: ${actionType}`);
    }
    const confirmation = getExecutableCommandConfirmation(descriptor.risk);
    function getRegisteredHandler() {
        const handler = getHandlerByType(actionType);
        if (!handler) {
            throw new Error(`Executable command is not completely registered: ${actionType}`);
        }
        return handler;
    }

    return {
        actionType,
        operationVersion: getExecutableAppActionOperationVersion(actionType),
        providerSchema: descriptor.parameters,
        materializedArgumentsValidation:
            'materializedArgumentsValidation' in descriptor ? descriptor.materializedArgumentsValidation : undefined,
        discoverability: 'discoverability' in descriptor ? (descriptor.discoverability ?? 'visible') : 'visible',
        runtimeSchema: {
            validate: (value: unknown) => validateVersionedCommandArguments(actionType, value),
        },
        get sessionEntryValidator() {
            return getRegisteredHandler().validateSessionEntry;
        },
        get sessionEntryRestorer() {
            return getRegisteredHandler().restoreSessionEntry;
        },
        toolDescription: descriptor.description,
        intentPhrases: descriptor.intentPhrases,
        levelIntentPhrases: 'levelIntentPhrases' in descriptor ? descriptor.levelIntentPhrases : [],
        referencedLevelIntentPhrases:
            'referencedLevelIntentPhrases' in descriptor ? descriptor.referencedLevelIntentPhrases : [],
        selectionPhrases: 'selectionPhrases' in descriptor ? descriptor.selectionPhrases : [],
        directionalIntent: 'directionalIntent' in descriptor ? descriptor.directionalIntent : undefined,
        targetChecks: descriptor.targetRules,
        mutationIdempotent: executableAppActionMutationIdempotenceByType[actionType],
        mutationIdentityRules: executableAppActionMutationIdentityRulesByType[actionType],
        capabilityChecks: descriptor.targetRules.map(({ argument, capability }) => ({ argument, capability })),
        valueRules: 'valueRules' in descriptor ? descriptor.valueRules : [],
        timeQualifiers: 'timeQualifiers' in descriptor ? descriptor.timeQualifiers : undefined,
        timeArgument: 'timeArgument' in descriptor ? descriptor.timeArgument : undefined,
        risk: descriptor.risk,
        confirmation,
        get handler() {
            return getRegisteredHandler();
        },
        get noOpDetector() {
            return getRegisteredHandler().isNoop;
        },
        get materializeCommandArguments() {
            return getRegisteredHandler().materializeCommandArguments;
        },
        get materializedArgumentsValidator() {
            return getHandlerByType(actionType)?.validateMaterializedCommandArguments;
        },
        get inverseOrCompensation() {
            const handler = getRegisteredHandler();
            return {
                undoable: handler.undoable,
                describe: handler.describe,
                prepareAbort: handler.prepareAbort,
                requiresAbortCompensation: handler.requiresAbortCompensation ?? true,
            };
        },
        get receiptDescription() {
            return getRegisteredHandler().describe;
        },
    };
}
