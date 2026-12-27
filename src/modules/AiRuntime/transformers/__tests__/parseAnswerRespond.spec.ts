import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';

import { ANSWER_RESPOND_MAX_CHARACTERS, ANSWER_RESPOND_MAX_RECEIPT_IDS } from '../../models/AnswerRespond';
import { getPlanningProviderToolSchemas } from '../../useCases/getPlanningProviderToolSchemas';
import { getPlanningProviderSchemaContract } from '../../useCases/planningProviderSchema';
import { projectPlanningProviderToolSchemas } from '../../useCases/projectPlanningProviderToolSchemas';
import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import { parseAnswerRespond } from '../parseAnswerRespond';

registerDeviceEnginePorts();

const schema = getPlanningProviderToolSchemas().find((tool) => tool.function.name === 'answer.respond')!.function
    .parameters;

describe('parseAnswerRespond', () => {
    it('publishes the simplified prose answer schema consistently across general planning and Explain', () => {
        const contract = getPlanningProviderSchemaContract();
        const schemas = getPlanningProviderToolSchemas();
        const explain = projectPlanningProviderToolSchemas(schemas, 'readonly-answer').find(
            (tool) => tool.function.name === 'answer.respond'
        )!;
        const payload = { answer: 'The project tempo is 120 BPM in 4/4.', receiptIds: ['query-1'] };
        expect(matchesJsonSchema(payload, schema)).toBe(true);
        expect(matchesJsonSchema(payload, explain.function.parameters)).toBe(true);
        expect(matchesJsonSchema({}, schema)).toBe(false);
        expect(parseAnswerRespond({}).status).toBe('rejected');
        expect(getPlanningProviderSchemaContract().identity).toBe(contract.identity);
    });

    it('accepts a valid prose answer with optional receiptIds and suggestion', () => {
        const bare = { answer: '  Tempo is 120 BPM.  ' };
        expect(parseAnswerRespond(bare)).toEqual({
            status: 'accepted',
            answer: { answer: 'Tempo is 120 BPM.' },
        });
        expect(matchesJsonSchema(bare, schema)).toBe(true);

        const full = {
            answer: 'Use the warm vocal EQ recipe on Lead Vocal.',
            receiptIds: ['query-1', 'recipe-1'],
            suggestion: { callId: 'recipe-1', recipeId: 'vocal-warm', targetId: 'track-vocal' },
        };
        expect(parseAnswerRespond(full)).toEqual({ status: 'accepted', answer: full });
        expect(matchesJsonSchema(full, schema)).toBe(true);

        // Strict wire replies send null for omitted optional fields.
        expect(parseAnswerRespond({ answer: 'Tempo is 120 BPM.', receiptIds: null, suggestion: null })).toEqual({
            status: 'accepted',
            answer: { answer: 'Tempo is 120 BPM.' },
        });
    });

    it.each([
        {},
        { answer: '' },
        { answer: '   ' },
        { answer: 'a'.repeat(ANSWER_RESPOND_MAX_CHARACTERS + 1) },
        { answer: 'Valid.', extra: true },
        { answer: 'Valid.', receiptIds: ['dup', 'dup'] },
        { answer: 'Valid.', receiptIds: [''] },
        {
            answer: 'Valid.',
            receiptIds: Array.from({ length: ANSWER_RESPOND_MAX_RECEIPT_IDS + 1 }, (_, i) => `r-${String(i)}`),
        },
        { answer: 'Valid.', suggestion: { callId: 'r-1', recipeId: 'vocal-warm' } },
        { answer: 'Valid.', suggestion: { callId: '', recipeId: 'vocal-warm', targetId: 'track-1' } },
        { answer: 'Valid.', suggestion: { callId: 'r-1', recipeId: 'vocal-warm', targetId: 'track-1', extra: 1 } },
    ])('refuses malformed or oversized answer.respond payloads: %j', (value) => {
        expect(parseAnswerRespond(value).status).toBe('rejected');
    });
});
