import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { chordTrackStore, defaultChordTrackState } from '#/modules/MIDI/stores';
import { getChordTrackHandlers } from '#/modules/MIDI/useCases';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { encodeWireToolName } from '../../repositories/cloudLlm/cloudInference/encodeWireToolName';
import { projectOpenAiStrictToolSchema } from '../../repositories/cloudLlm/cloudInference/projectOpenAiStrictToolSchema';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    pendingActionConfirmationStore,
} from '../../stores/pendingActionConfirmationStore';
import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { getPlanningProviderToolSchemas } from '../getPlanningProviderToolSchemas';
import { getHostedProposalWireToolSchema } from '../llmOrchestration/getHostedProposalWireToolSchema';
import { sendChatMessage } from '../sendChatMessage';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';
import { literalMetricIntakeTurn } from './metricGoalWorkflowFixture';

type WireRequest = { body: string; onBodyChunk: (chunk: Uint8Array) => void };

const wire = vi.hoisted(() => ({
    requestOpenAi: vi.fn<(request: WireRequest) => Promise<{ status: number; contentType: string }>>(),
}));

vi.mock('../llmOrchestration/backendResolution/getBackendChain', () => ({ getBackendChain: () => ['cloud'] }));

vi.mock('../llmOrchestration/backendResolution/helpers', () => ({ resolveBackend: () => 'cloud' }));

vi.mock('../../repositories/cloudLlm/getCloudProviderInfo', () => ({
    getCloudProviderInfo: () => ({ provider: 'openai', model: 'gpt-test', baseUrl: 'https://api.openai.com/v1' }),
}));

vi.mock('../../repositories/cloudLlm/getCloudProviderRuntime', async () => {
    const registry = await import('../../repositories/providerAdapterRegistry');
    const runtime = {
        provider: 'openai',
        model: 'gpt-test',
        base_url: 'https://api.openai.com/v1',
        authentication: 'api-key',
        adapter: registry.compileProviderAdapterInstallation({
            adapterId: registry.OPENAI_RESPONSES_ADAPTER_ID,
            providerId: 'openai',
            modelId: 'gpt-test',
            protocolFamily: 'openai-responses',
            origin: 'https://api.openai.com',
        }),
        session_id: `provider-session-${'0'.repeat(32)}`,
    } as const;
    return { getCloudProviderRuntime: () => runtime };
});

vi.mock('../../repositories/cloudLlm/cloudInference/requestOpenAiProvider', () => ({
    requestHostedOpenAiProvider: wire.requestOpenAi,
}));

registerDeviceEnginePorts();

const PROMPT = 'Add C, F and G chords at bars 1, 2 and 3';
const CHORDS = [
    { beat: 0, root: 0 },
    { beat: 4, root: 5 },
    { beat: 8, root: 7 },
];
const ALTERNATIVE = { id: 'other-voicing', label: 'Use open voicings', changesAuthority: false };

function proposalArguments(scope: { targetRanges: unknown; protectedRanges: unknown }) {
    return {
        commands: CHORDS.map((chord) => ({
            name: 'addChordEvent',
            argumentsJson: JSON.stringify({ ...chord, quality: 'major' }),
        })),
        list: null,
        compiledCallIds: null,
        refines: null,
        plan: {
            semantic: { classification: 'simple', uncertainty: ['not certain'] },
            objective: 'Add three chords.',
            constraints: [],
            scope: { targetIds: [], protectedTargetIds: [], ...scope },
            capabilityIds: ['addChordEvent'],
            assetIds: [],
            alternatives: [ALTERNATIVE],
            validationStrategy: ['Validate.'],
            stoppingConditions: ['Stop.'],
        },
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projectedProposalParameters() {
    const tool = getPlanningProviderToolSchemas().find((schema) => schema.function.name === 'command.batch.propose');
    if (tool === undefined) {
        throw new Error('The planning tools carry no command proposal.');
    }
    return projectOpenAiStrictToolSchema(getHostedProposalWireToolSchema(tool)).function.parameters;
}

/** Answers the hosted Responses wire: intake, command discovery, then the one proposal under test. */
function scriptProvider(proposal: ReturnType<typeof proposalArguments>): { conforms: () => boolean | undefined } {
    let turn = 0;
    let conforms: boolean | undefined;
    wire.requestOpenAi.mockImplementation((request) => {
        const body: unknown = JSON.parse(request.body);
        if (!isRecord(body) || !Array.isArray(body.input) || !Array.isArray(body.tools)) {
            throw new TypeError('Expected a Responses request');
        }
        const first: unknown = body.input[0];
        if (!isRecord(first) || typeof first.content !== 'string') {
            throw new TypeError('Expected the user message first');
        }
        turn += 1;
        let calls = [{ name: 'agent.catalog.discover', arguments: {} as unknown }];
        if (turn === 1) {
            calls = literalMetricIntakeTurn(first.content, body.tools).map((call) => ({
                name: call.name,
                arguments: call.arguments,
            }));
        } else if (turn === 2) {
            calls = [{ name: 'agent.catalog.discover', arguments: { category: 'command', names: ['addChordEvent'] } }];
        } else {
            const wireName = encodeWireToolName('command.batch.propose');
            const tool: unknown = body.tools.find((entry: unknown) => isRecord(entry) && entry.name === wireName);
            if (!isRecord(tool) || !isRecord(tool.parameters)) {
                throw new TypeError('The request offers no proposal tool');
            }
            conforms = matchesJsonSchema(proposal, tool.parameters);
            calls = [{ name: 'command.batch.propose', arguments: proposal }];
        }
        const output = calls.map((call, index) => ({
            type: 'function_call',
            id: `fc_${String(turn)}_${String(index)}`,
            call_id: `call_${String(turn)}_${String(index)}`,
            name: encodeWireToolName(call.name),
            arguments: JSON.stringify(call.arguments),
        }));
        request.onBodyChunk(
            new TextEncoder().encode(
                JSON.stringify({
                    id: `resp_${String(turn)}`,
                    status: 'completed',
                    output,
                    usage: { input_tokens: 900, output_tokens: 120 },
                })
            )
        );
        return Promise.resolve({ status: 200, contentType: 'application/json' });
    });
    return { conforms: () => conforms };
}

function proposedRanges() {
    return (pendingActionConfirmationStore.value?.confirmations ?? [])
        .filter((confirmation) => confirmation.status === 'proposed')
        .map((confirmation) => confirmation.approvalSnapshot.commandBatch?.authority.scope.targetRanges);
}

describe('plan scope ranges on a strict hosted route', () => {
    beforeEach(() => {
        configureAiWorkflowCommandPreflightFixture();
        fillCommandRegisteredPorts();
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('strict plan scope ranges');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getChordTrackHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        clearPendingActionConfirmations();
        agentRunLifecycle.clear();
        setNotificationEventBus({ emit: vi.fn(() => Promise.resolve()), on: vi.fn(() => () => undefined) });
        chordTrackStore.set(defaultChordTrackState);
        chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
    });

    afterEach(() => {
        clearHandlerRegistry();
        resetAiWorkflowCommandPreflightFixture();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each([
        {
            form: 'real target and protected ranges',
            targetRanges: [{ startBeat: 0, endBeat: 0 }],
            protectedRanges: [{ startBeat: 8, endBeat: 12 }],
        },
        { form: 'null target ranges', targetRanges: null, protectedRanges: [] },
    ])('admits $form with full alternatives', ({ targetRanges, protectedRanges }) => {
        const proposal = proposalArguments({ targetRanges, protectedRanges });

        expect(matchesJsonSchema(proposal, projectedProposalParameters())).toBe(true);
    });

    it.each([
        { form: 'target range', targetRanges: [{}], protectedRanges: [], alternatives: [ALTERNATIVE] },
        { form: 'protected range', targetRanges: null, protectedRanges: [{}], alternatives: [ALTERNATIVE] },
        { form: 'alternative', targetRanges: null, protectedRanges: [], alternatives: [{}] },
    ])('rejects an empty $form', ({ targetRanges, protectedRanges, alternatives }) => {
        const proposal = proposalArguments({ targetRanges, protectedRanges });
        const withAlternatives = { ...proposal, plan: { ...proposal.plan, alternatives } };

        expect(matchesJsonSchema(withAlternatives, projectedProposalParameters())).toBe(false);
    });

    it('rejects an extra field in a range', () => {
        const proposal = proposalArguments({
            targetRanges: [{ startBeat: 0, endBeat: 0, label: 'chord' }],
            protectedRanges: [],
        });

        expect(matchesJsonSchema(proposal, projectedProposalParameters())).toBe(false);
    });

    it('proposes the batch from a reply that conforms to the advertised schema', async () => {
        const provider = scriptProvider(proposalArguments({ targetRanges: null, protectedRanges: [] }));
        flushAutomergeStorageWrites();

        await sendChatMessage(PROMPT);

        expect(provider.conforms()).toBe(true);
        expect(proposedRanges()).toEqual([CHORDS.map(({ beat }) => ({ startBeat: beat, endBeat: beat }))]);
    });

    it('refuses a conforming reply that protects a range over an edit', async () => {
        const provider = scriptProvider(
            proposalArguments({ targetRanges: null, protectedRanges: [{ startBeat: 8, endBeat: 12 }] })
        );
        flushAutomergeStorageWrites();

        await sendChatMessage(PROMPT);

        expect(provider.conforms()).toBe(true);
        expect(proposedRanges()).toEqual([]);
        expect(chordTrackStore.value?.events).toEqual([]);
        expect(chatStore.value?.messages.findLast((message) => message.role === 'assistant')?.error).toBe(
            'Provider attempted to enlarge or omit the application-owned scope.'
        );
    });
});
