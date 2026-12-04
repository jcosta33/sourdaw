import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';

import {
    BRIEF_ROUTE,
    PROMPT,
    lastMessage,
    proposedCards,
    requireOnlyProposedCard,
    resetVibeRunFixture,
    scriptPlanningTurns,
    sendChatMessage,
    tearDownVibeRunFixture,
} from '../../__tests__/vibeRunWorkflowFixture';
import { chatStore } from '../../stores/chatStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { confirmPendingChatActions } from '../confirmPendingChatActions';

registerDeviceEnginePorts();
registerSupportingServicePorts();

const runtimeMocks = vi.hoisted(() => ({ backend: { value: 'cloud' } }));
const store = vi.hoisted(() => ({ refuseBatchCards: false }));

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({
    getBackendChain: () => [runtimeMocks.backend.value],
}));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({
    resolveBackend: () => runtimeMocks.backend.value,
}));

vi.mock('../../repositories/webLlm/isWebLlmLoaded', () => ({
    isWebLlmLoaded: () => true,
}));

vi.mock('../../repositories/cloudLlm/getCloudProviderInfo', () => ({
    getCloudProviderInfo: () => ({ provider: 'openai', model: 'hosted-model', baseUrl: 'https://api.openai.com/v1' }),
}));

vi.mock('../llmOrchestration/inference', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../llmOrchestration/inference')>()),
    generateToolPlanningOutcome: vi.fn(async () => {
        throw new Error('Unscripted provider planning request.');
    }),
}));

const audio = vi.hoisted(() => ({
    renderTrackSubgraphOffline: vi.fn(),
    renderOffline: vi.fn(),
    renderOfflineInput: vi.fn(),
    updateDeviceParam: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ...audio,
}));

// Only a batch after the brief is refused, so the run reaches its first batch card.
vi.mock('../../stores/pendingActionConfirmationStore', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../stores/pendingActionConfirmationStore')>();
    return {
        ...original,
        proposePendingActionConfirmation: (input: Parameters<typeof original.proposePendingActionConfirmation>[0]) => {
            if (store.refuseBatchCards && (input.batchPosition?.index ?? 0) > 1) {
                return null;
            }
            return original.proposePendingActionConfirmation(input);
        },
    };
});

beforeEach(() => {
    resetVibeRunFixture(audio, runtimeMocks.backend);
});

afterEach(() => {
    store.refuseBatchCards = false;
    tearDownVibeRunFixture();
});

async function proposeBriefCard() {
    scriptPlanningTurns(BRIEF_ROUTE);
    await sendChatMessage(PROMPT);
    return requireOnlyProposedCard();
}

function planReceipts(runId: string) {
    return agentRunLifecycle.get(runId)?.plan?.applicationToolReceipts ?? [];
}

describe('a vibe-run batch card waits for the store before its preview receipts reach the plan', () => {
    it('keeps the receipts of the batch it proposes once the store holds its card', async () => {
        const brief = await proposeBriefCard();
        const receiptsBefore = structuredClone(planReceipts(brief.runId));

        await expect(confirmPendingChatActions({ confirmationId: brief.id })).resolves.toEqual({ status: 'executed' });

        const card = requireOnlyProposedCard();
        expect(card.approvalSnapshot.batchPosition).toEqual({ index: 2, total: 4 });
        const receiptsAfter = planReceipts(brief.runId);
        expect(receiptsAfter.slice(0, receiptsBefore.length)).toEqual(receiptsBefore);
        expect(receiptsAfter.length).toBeGreaterThan(receiptsBefore.length);
    });

    // Red when the batch's receipts are written before the store accepts the card, or when a refused
    // card still returns awaiting-approval so the run waits on a card that does not exist.
    it('ends the run at the batch, with no card and its plan unchanged, when the store refuses the card', async () => {
        const brief = await proposeBriefCard();
        const receiptsBefore = structuredClone(planReceipts(brief.runId));
        store.refuseBatchCards = true;

        await expect(confirmPendingChatActions({ confirmationId: brief.id })).resolves.toEqual({ status: 'executed' });

        expect(proposedCards()).toEqual([]);
        expect(planReceipts(brief.runId)).toEqual(receiptsBefore);
        const messages = chatStore.value?.messages ?? [];
        expect(messages.some((message) => message.content.startsWith('Batch 2 of 4 was not proposed: '))).toBe(true);
        expect(agentRunLifecycle.get(brief.runId)?.phase).toBe('partially-completed');
        expect(lastMessage()).toMatch(/^The vibe run stopped: the brief and 0 of 3 batches were applied\./u);
    });
});
