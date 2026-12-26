import {
    isExecutableAppActionType,
    type ExecutableAppActionDirectionalIntent,
    type ExecutableAppActionFigureBinding,
    type ExecutableAppActionMutationIdentityRule,
    type ExecutableAppActionTargetRule,
    type ExecutableAppActionTimePhraseBinding,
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
    /** Set only for an action that declares the time phrases it consumes and the argument each fills. */
    timePhrases?: readonly ExecutableAppActionTimePhraseBinding[];
    /** Set only for an action that declares the figures it consumes that state no time. */
    figures?: readonly ExecutableAppActionFigureBinding[];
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
    if (registration.timePhrases) {
        groundingRules.timePhrases = registration.timePhrases;
    }
    if (registration.figures) {
        groundingRules.figures = registration.figures;
    }
    return structuredClone(groundingRules);
}
