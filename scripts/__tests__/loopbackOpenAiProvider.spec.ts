import { describe, expect, it } from 'vitest';

import {
    createLoopbackAnswerToolCalls,
    LOOPBACK_STRUCTURAL_ANSWER_PREFIX,
    startLoopbackOpenAiProvider,
} from '../loopbackOpenAiProvider';

async function post(baseUrl: string, body: unknown): Promise<Response> {
    return fetch(`${baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify(body) });
}

describe('loopback OpenAI provider', () => {
    it('keeps the default text stream', async () => {
        const provider = await startLoopbackOpenAiProvider({ reply: 'Hello' });
        try {
            const response = await post(provider.baseUrl, { stream: true });
            expect(response.headers.get('content-type')).toBe('text/event-stream');
            const body = await response.text();
            expect(body).toContain('Hello');
            expect(body).toContain('data: [DONE]');
        } finally {
            await provider.close();
        }
    });

    it('returns explicitly scripted non-streaming tool calls in order for direct answering', async () => {
        const provider = await startLoopbackOpenAiProvider({
            toolCalls: createLoopbackAnswerToolCalls(),
        });
        try {
            for (const [id, name, args] of [
                ['loopback-query', 'project_query', { type: 'project-summary' }],
                [
                    'loopback-answer',
                    'answer_respond',
                    {
                        answer: `${LOOPBACK_STRUCTURAL_ANSWER_PREFIX} its current tracks and tempo setting.`,
                        receiptIds: ['loopback-query'],
                    },
                ],
            ] as const) {
                const response = await post(provider.baseUrl, {
                    stream: false,
                    tools: [],
                });
                expect(response.headers.get('content-type')).toBe('application/json');
                expect(await response.json()).toMatchObject({
                    choices: [
                        {
                            finish_reason: 'tool_calls',
                            message: {
                                tool_calls: [
                                    { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
                                ],
                            },
                        },
                    ],
                });
            }
            expect((await post(provider.baseUrl, { stream: false })).status).toBe(500);
        } finally {
            await provider.close();
        }
    });
});
