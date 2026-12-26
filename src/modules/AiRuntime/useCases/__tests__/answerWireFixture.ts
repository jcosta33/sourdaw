import {
    advertisedAnswerCandidateId,
    advertisedAnswerSchema,
    readLocalPromptTool,
} from '#/helpers/__tests__/answerWireFixture';

import { type ToolCallResult } from '../../models/ToolCallResult';
import { type ToolSchema } from '../../models/ToolDefinitions';

export { advertisedAnswerCandidateId, advertisedAnswerSchema, readLocalPromptTool };

export function advertisedAnswerIntake(value: unknown, selection: Record<string, unknown> = {}): ToolCallResult {
    const schema = advertisedAnswerSchema(value);
    const properties = schema.parameters.properties as Record<string, { const?: string }>;
    const answer = {
        kind: 'project-facts',
        topicIds: [],
        scopeCandidateIds: [],
        rangeCandidateId: null,
        uncertainty: 'none',
        ...selection,
    };
    let argumentsValue: Record<string, unknown> = { catalogId: properties.catalogId!.const, ...answer };
    if (schema.name === 'selectCreativeInterpretation') {
        argumentsValue = {
            catalogId: properties.catalogId!.const,
            modeId: 'read-only',
            targetCandidateIds: [],
            editDimensionCandidateIds: [],
            constraintCandidateIds: [],
            creationSlotIds: [],
            uncertainty: 'none',
            answer,
        };
    }
    return { id: 'intake', name: schema.name, arguments: argumentsValue };
}

/** Read the dynamic catalog actually advertised to the controlled provider. */
export function answerIntakeFromTools(
    tools: readonly ToolSchema[],
    options: Record<string, unknown> = {}
): ToolCallResult {
    return advertisedAnswerIntake(tools, options);
}

export function advertisedAnswerCatalogId(value: unknown): string {
    const properties = advertisedAnswerSchema(value).parameters.properties as Record<string, { const: string }>;
    return properties.catalogId!.const;
}

export const structuralAnswerArguments = {
    intakeCallId: 'intake',
    statements: [{ kind: 'project-fact', fact: 'summary' }],
};
