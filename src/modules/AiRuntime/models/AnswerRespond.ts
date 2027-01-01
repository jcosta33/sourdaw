import { type AnswerEvidenceEntry, type AnswerSuggestion } from './PlanningOutcome';
import { type ToolSchema } from './ToolDefinitions';

export const ANSWER_RESPOND_MAX_CHARACTERS = 4096;
export const ANSWER_RESPOND_MAX_RECEIPT_IDS = 16;
export const ANSWER_RESPOND_MAX_CALL_ID_LENGTH = 256;

export type AnswerRespondSuggestionInput = {
    callId: string;
    recipeId: string;
    targetId: string;
};

export type AnswerRespondArguments = {
    answer: string;
    receiptIds?: string[];
    suggestion?: AnswerRespondSuggestionInput;
};

/** Renderer contract for an admitted answer outcome. */
export type PlanningAnswer = { text: string; evidence: AnswerEvidenceEntry[]; suggestion?: AnswerSuggestion };

/** Strict-schema-safe parameters for `answer.respond`: prose answer with optional receipt citations and one recipe suggestion. */
export function createAnswerRespondParameters(): ToolSchema['function']['parameters'] {
    return {
        type: 'object',
        additionalProperties: false,
        properties: {
            answer: {
                type: 'string',
                minLength: 1,
                maxLength: ANSWER_RESPOND_MAX_CHARACTERS,
                description: 'Plain-language answer grounded in project context and tool receipts.',
            },
            receiptIds: {
                type: 'array',
                maxItems: ANSWER_RESPOND_MAX_RECEIPT_IDS,
                items: { type: 'string', minLength: 1, maxLength: ANSWER_RESPOND_MAX_CALL_ID_LENGTH },
                description:
                    'Optional callId values of successful tool receipts from this run that support the answer.',
            },
            suggestion: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    callId: { type: 'string', minLength: 1, maxLength: ANSWER_RESPOND_MAX_CALL_ID_LENGTH },
                    recipeId: { type: 'string', minLength: 1, maxLength: ANSWER_RESPOND_MAX_CALL_ID_LENGTH },
                    targetId: { type: 'string', minLength: 1, maxLength: ANSWER_RESPOND_MAX_CALL_ID_LENGTH },
                },
                required: ['callId', 'recipeId', 'targetId'],
                description: 'Optional single catalog recipe suggestion from a recipe.discover receipt in this run.',
            },
        },
        required: ['answer'],
    };
}
