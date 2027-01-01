import {
    ANSWER_RESPOND_MAX_CHARACTERS,
    createAnswerRespondParameters,
    type AnswerRespondArguments,
} from '../models/AnswerRespond';
import { matchesJsonSchema } from '../validators/matchesJsonSchema';

function normalizeOptionalNulls(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(args).filter(
            ([key, value]) => !(value === null && (key === 'receiptIds' || key === 'suggestion'))
        )
    );
}

function isAnswerRespondDocument(args: Readonly<Record<string, unknown>>): args is AnswerRespondArguments {
    return matchesJsonSchema(args, createAnswerRespondParameters());
}

function validateReceiptIds(receiptIds: readonly string[] | undefined): string[] | null {
    if (receiptIds === undefined) {
        return null;
    }
    const trimmedIds = receiptIds.map((id) => id.trim());
    if (trimmedIds.some((id) => id.length === 0) || new Set(trimmedIds).size !== trimmedIds.length) {
        return [];
    }
    return trimmedIds;
}

/** Validates the `answer.respond` tool arguments, normalizing strict-wire optional nulls. */
export function parseAnswerRespond(
    args: Readonly<Record<string, unknown>>
): { status: 'accepted'; answer: AnswerRespondArguments } | { status: 'rejected'; reason: string } {
    const normalized = normalizeOptionalNulls(args);
    if (!isAnswerRespondDocument(normalized)) {
        return {
            status: 'rejected',
            reason: 'Provider answer must provide a non-empty bounded answer string with optional valid receiptIds and suggestion.',
        };
    }

    const trimmedAnswer = normalized.answer.trim();
    if (trimmedAnswer.length === 0 || trimmedAnswer.length > ANSWER_RESPOND_MAX_CHARACTERS) {
        return {
            status: 'rejected',
            reason: 'Provider answer text must be non-empty and within the character limit.',
        };
    }

    const answer: AnswerRespondArguments = { answer: trimmedAnswer };
    const validatedIds = validateReceiptIds(normalized.receiptIds);
    if (normalized.receiptIds !== undefined) {
        if (validatedIds === null || (normalized.receiptIds.length > 0 && validatedIds.length === 0)) {
            return {
                status: 'rejected',
                reason: 'Provider answer receiptIds must be unique non-empty call identifiers.',
            };
        }
        answer.receiptIds = validatedIds;
    }

    if (normalized.suggestion !== undefined) {
        const { callId, recipeId, targetId } = normalized.suggestion;
        if (callId.trim().length === 0 || recipeId.trim().length === 0 || targetId.trim().length === 0) {
            return {
                status: 'rejected',
                reason: 'Provider answer suggestion requires non-empty callId, recipeId, and targetId.',
            };
        }
        answer.suggestion = {
            callId: normalized.suggestion.callId.trim(),
            recipeId: normalized.suggestion.recipeId.trim(),
            targetId: normalized.suggestion.targetId.trim(),
        };
    }
    return { status: 'accepted', answer };
}
