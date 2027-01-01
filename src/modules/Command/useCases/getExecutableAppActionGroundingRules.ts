import {
    isExecutableAppActionType,
    type ExecutableAppActionMutationIdentityRule,
    type ExecutableAppActionTargetRule,
    type ExecutableAppActionValueRule,
} from './executableAppActionRegistry';
import { getExecutableCommandRegistration } from './getExecutableCommandRegistration';

type ExecutableAppActionGroundingRules = {
    actionType: string;
    intentPhrases: readonly string[];
    targetRules: readonly ExecutableAppActionTargetRule[];
    mutationIdempotent: boolean;
    mutationIdentityRules: readonly ExecutableAppActionMutationIdentityRule[];
    valueRules: readonly ExecutableAppActionValueRule[];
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
    return structuredClone(groundingRules);
}
