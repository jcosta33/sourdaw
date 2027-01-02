import { createAiRuntimeError } from '../errors/AiRuntimeError';
import { type AgentDataCategory } from '../models/AgentDataPolicy';

import { generateWebLlmCompletion } from './aiRuntimeQueries/generateWebLlmCompletion';
import { readMixHealthBackend } from './readMixHealthBackend';
import { streamHostedModelText } from './streamHostedModelText';

type RunMixHealthModelTextInput = {
    correlationId: string;
    systemPrompt: string;
    userMessage: string;
    maxOutputTokens: number;
    messageDataCategories?: readonly AgentDataCategory[];
    onToken: (text: string) => void;
    signal?: AbortSignal;
};

/**
 * Mix Health sends track names and measurements, so it reaches a hosted provider only when
 * the user selected one. Under Automatic it runs on an already-loaded local model and
 * otherwise fails closed; opening the dialog never starts a model download.
 */
export async function runMixHealthModelText(input: RunMixHealthModelTextInput): Promise<void> {
    const backend = readMixHealthBackend();
    if (backend === 'cloud') {
        await streamMixHealthFromHostedProvider(input);
        return;
    }
    await completeMixHealthOnLocalModel(input);
}

async function streamMixHealthFromHostedProvider(input: RunMixHealthModelTextInput): Promise<void> {
    const outcome = await streamHostedModelText({
        correlationId: input.correlationId,
        messages: [
            { role: 'system', content: input.systemPrompt },
            { role: 'user', content: input.userMessage },
        ],
        maxOutputTokens: input.maxOutputTokens,
        messageDataCategories: input.messageDataCategories,
        onToken: input.onToken,
        signal: input.signal,
    });
    if (outcome.status !== 'complete') {
        throw createAiRuntimeError(outcome.failure?.safeMessage ?? 'Hosted AI mix analysis did not complete.');
    }
}

async function completeMixHealthOnLocalModel(input: RunMixHealthModelTextInput): Promise<void> {
    const text = await generateWebLlmCompletion(input.systemPrompt, input.userMessage, {
        maxTokens: input.maxOutputTokens,
        signal: input.signal,
    });
    input.signal?.throwIfAborted();
    input.onToken(text);
}
