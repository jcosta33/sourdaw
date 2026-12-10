import {
    isExecutableAppActionType,
    type ExecutableAppActionDirectionalIntent,
    type ExecutableAppActionMutationIdentityRule,
    type ExecutableAppActionTargetRule,
    type ExecutableAppActionTimeQualifier,
    type ExecutableAppActionValueRule,
} from './executableAppActionRegistry';
import { getExecutableCommandRegistration } from './getExecutableCommandRegistration';

type ExecutableAppActionGroundingRules = {
    actionType: string;
    intentPhrases: readonly string[];
    levelIntentPhrases?: readonly string[];
    directionalIntent?: ExecutableAppActionDirectionalIntent;
    targetRules: readonly ExecutableAppActionTargetRule[];
    mutationIdempotent: boolean;
    mutationIdentityRules: readonly ExecutableAppActionMutationIdentityRule[];
    valueRules: readonly ExecutableAppActionValueRule[];
    /** Set only for an action that declares the time phrases it can honour. */
    timeQualifiers?: readonly ExecutableAppActionTimeQualifier[];
    /** Set only for an action that names the argument its declared time phrases bind to. */
    timeArgument?: string;
};

export function getExecutableAppActionGroundingRules(actionType: string): ExecutableAppActionGroundingRules | null {
    if (!isExecutableAppActionType(actionType)) {
        return null;
    }
    const registration = getExecutableCommandRegistration(actionType);
    const groundingRules: ExecutableAppActionGroundingRules = {
        actionType: registration.actionType,
        intentPhrases: registration.intentPhrases,
        targetRules: registration.targetChecks,
        mutationIdempotent: registration.mutationIdempotent,
        mutationIdentityRules: registration.mutationIdentityRules,
        valueRules: registration.valueRules,
    };
    if (registration.levelIntentPhrases.length > 0) {
        groundingRules.levelIntentPhrases = registration.levelIntentPhrases;
    }
    if (registration.directionalIntent) {
        groundingRules.directionalIntent = registration.directionalIntent;
    }
    if (registration.timeQualifiers) {
        groundingRules.timeQualifiers = registration.timeQualifiers;
    }
    if (registration.timeArgument) {
        groundingRules.timeArgument = registration.timeArgument;
    }
    return structuredClone(groundingRules);
}
