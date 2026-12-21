import { type IntentResult } from '../../models/IntentResult';
import { type ChatHandOffReason } from '../../models/PlanningOutcome';

import type { PromptPlanningProposal } from './promptPlanningTypes';

/**
 * The rejected fragment a correction attempt gets to see. Provider-authored
 * content stays bounded here; the context labels it untrusted where it is
 * serialized.
 */
const MAX_REJECTED_FRAGMENT_LENGTH = 512;

const UNREADABLE_VERIFICATION_RECORD =
    "This proposal's verification record can no longer be read; start a fresh request.";

function stringifyUnknownValue(value: unknown): string | undefined {
    return JSON.stringify(value);
}

function boundedProviderFragment(value: unknown): string | undefined {
    let serialized: string | undefined;
    try {
        serialized = stringifyUnknownValue(value);
        // oxlint-disable-next-line sourdaw-craft/no-silent-catch -- An unserializable provider fragment is optional; omit it and keep the refusal.
    } catch {
        return undefined;
    }
    return serialized === undefined ? undefined : serialized.slice(0, MAX_REJECTED_FRAGMENT_LENGTH);
}

function createChatHandOffResult(prompt: string, reason: ChatHandOffReason): IntentResult {
    return {
        actions: [],
        rawText: prompt,
        requiresConfirmation: false,
        planningOutcome: { kind: 'chat-hand-off', reason },
    };
}

function buildResolutionRejection(input: {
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

export const promptPlanningResults = {
    MAX_REJECTED_FRAGMENT_LENGTH,
    UNREADABLE_VERIFICATION_RECORD,
    boundedProviderFragment,
    createChatHandOffResult,
    createResolutionRejection: buildResolutionRejection,
};

export const createResolutionRejection = promptPlanningResults.createResolutionRejection;
