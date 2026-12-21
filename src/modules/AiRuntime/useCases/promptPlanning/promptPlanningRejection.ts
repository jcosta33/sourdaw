import { type IntentResult } from '../../models/IntentResult';

import type { PromptPlanningProposal } from './promptPlanningTypes';

function createResolutionRejection(input: {
    prompt: string;
    applicationToolReceiptFields: PromptPlanningProposal['applicationToolReceiptFields'];
    creativeAuthorityFields?: Pick<IntentResult, 'creativeAuthority'>;
    reason?: string;
    rejectionEvidence?: IntentResult['rejectionEvidence'];
    planningOutcome?: IntentResult['planningOutcome'];
}): IntentResult {
    const result: IntentResult = {
        actions: [],
        rawText: input.prompt,
        requiresConfirmation: false,
        ...input.applicationToolReceiptFields,
    };
    if (input.creativeAuthorityFields?.creativeAuthority !== undefined) {
        result.creativeAuthority = input.creativeAuthorityFields.creativeAuthority;
    }
    if (input.reason !== undefined) {
        result.rejectionReason = input.reason;
    }
    if (input.rejectionEvidence !== undefined) {
        result.rejectionEvidence = input.rejectionEvidence;
    }
    if (input.planningOutcome !== undefined) {
        result.planningOutcome = input.planningOutcome;
    }
    return result;
}

export { createResolutionRejection };
