import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { defaultTrackState } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { DEFAULT_AGENT_RESOURCE_LIMITS } from '../../models/AgentResourceLimits';
import { type ProjectContext } from '../../models/ProjectContext';
import { agentResourceLimitsStore } from '../../stores/agentResourceLimitsStore';
import { chatStore, clearChatMessages } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    pendingActionConfirmationStore,
} from '../../stores/pendingActionConfirmationStore';
import { tryPresetMatch } from '../../transformers/promptParser/parsing';
import { orchestratePromptChatRequest } from '../agentRequestOrchestration/orchestratePromptChatRequest';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { runApplicationOwnedToolLoop } from '../applicationOwnedToolLoop';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { parsePromptToActions } from '../parsePromptToActions';

registerDeviceEnginePorts();

const mocks = vi.hoisted(() => ({
    getProjectContext: vi.fn(),
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const revision = JSON.stringify({ documentIdentityEpoch: 1, mutationEpoch: 1, documents: [] });
    const capture = vi.fn(() => revision);
    return {
        ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
        captureProjectRevision: capture,
        settlePendingProjectWritesAndCaptureRevision: vi.fn(() => revision),
        projectRevisionMatchesLiveIgnoringSaveWrites: vi.fn((expected: string) => expected === capture()),
    };
});

vi.mock('../getProjectContext', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../getProjectContext')>()),
    getProjectContext: mocks.getProjectContext,
}));

vi.mock('../../repositories/webLlm/getActiveModelId', () => ({ getActiveModelId: () => 'fixture-model' }));

vi.mock('../../transformers/promptParser/parsing', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../transformers/promptParser/parsing')>();
    return {
        ...original,
        tryPresetMatch: vi.fn(original.tryPresetMatch),
    };
});

vi.mock('../llmOrchestration/inference', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../llmOrchestration/inference')>()),
    generateToolPlanningOutcome: vi.fn(),
}));

const PROMPT = 'Describe the project structure.';
const ANSWER_TEXT = 'The project has 0 tracks and tempo is 120 BPM in 4/4.';
const RUN_ID = 'agent-run-00000000-0000-0000-0000-000000000001';
const TERMINAL_TOOL_NAMES = new Set(['command.batch.propose', 'command.batch.decline', 'answer.respond']);

const context: ProjectContext = {
    tempo: 120,
    timeSignature: [4, 4],
    isPlaying: false,
    isRecording: false,
    isLooping: false,
    loopStart: 0,
    loopEnd: 0,
    punchInEnabled: false,
    punchInBeat: 0,
    punchOutBeat: 16,
    metronomeEnabled: false,
    metronomeVolume: 0.5,
    masterGain: 0.8,
    tracks: [],
    selectedTrackId: null,
    selectedClipId: null,
    selectedClipIds: [],
    activeView: 'arrange',
    playheadPosition: 0,
};

function scriptDirectAnswer(answerArgs: Record<string, unknown> = { answer: ANSWER_TEXT, receiptIds: ['query'] }) {
    vi.mocked(generateToolPlanningOutcome)
        .mockResolvedValueOnce({
            status: 'complete',
            toolCalls: [{ id: 'query', name: 'project.query', arguments: { type: 'project-summary' } }],
            proposal: null,
        })
        .mockResolvedValueOnce({
            status: 'complete',
            toolCalls: [{ id: 'answer', name: 'answer.respond', arguments: answerArgs }],
            proposal: null,
        });
}

describe('answer.respond ends a run as an answer outcome', () => {
    let uuidCounter = 0;

    beforeEach(() => {
        vi.clearAllMocks();
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            initialized: true,
            loading: false,
        });
        setTrackStoreState(defaultTrackState);
        uuidCounter = 0;
        vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
            uuidCounter += 1;
            return `00000000-0000-0000-0000-${String(uuidCounter).padStart(12, '0')}`;
        });
        vi.mocked(tryPresetMatch).mockReturnValue([]);
        mocks.getProjectContext.mockReturnValue(context);
        clearPendingActionConfirmations();
        clearChatMessages();
        agentRunLifecycle.clear();
        agentResourceLimitsStore.set(DEFAULT_AGENT_RESOURCE_LIMITS);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('plans an answer carrying prose text and validated receipt evidence from this run, with no actions', async () => {
        scriptDirectAnswer();

        const result = await parsePromptToActions({
            prompt: PROMPT,
            context,
            projectRevision: JSON.stringify({ documentIdentityEpoch: 1, mutationEpoch: 1, documents: [] }),
        });

        const receipts = result.applicationToolReceipts ?? [];
        expect(receipts.map(({ callId, status }) => ({ callId, status }))).toEqual([
            { callId: 'query', status: 'success' },
        ]);
        expect(result.actions).toEqual([]);
        expect(result.rejectionReason).toBeUndefined();
        expect(result.requiresConfirmation).toBe(false);
        expect(result.planningOutcome).toEqual({
            kind: 'answer',
            text: ANSWER_TEXT,
            evidence: receipts.map(({ callId, toolName, summary }) => ({ callId, toolName, summary })),
        });
    });

    it('answers in the chat with no pending confirmation and completes the run', async () => {
        scriptDirectAnswer();

        await orchestratePromptChatRequest({
            userText: PROMPT,
            requestedRoute: 'auto',
            backend: 'webllm',
            interactionMode: 'apply',
            options: undefined,
        });

        const run = agentRunLifecycle.get(RUN_ID);
        expect(run?.phase).toBe('completed');
        expect(pendingActionConfirmationStore.value?.confirmations).toEqual([]);
        const queryReceipt = run?.plan?.applicationToolReceipts?.find((receipt) => receipt.callId === 'query');
        expect(queryReceipt?.status).toBe('success');
        const messages = chatStore.value?.messages ?? [];
        expect(messages.map(({ role, content, error }) => ({ role, content, error }))).toEqual([
            { role: 'user', content: PROMPT, error: undefined },
            { role: 'assistant', content: ANSWER_TEXT, error: undefined },
        ]);
        expect(messages[1]?.answerEvidence).toEqual([
            { callId: 'query', toolName: 'project.query', summary: queryReceipt?.summary },
        ]);
        expect(messages[1]?.pendingActionConfirmationId).toBeUndefined();
    });

    it('auto-attaches successful receipts when receiptIds is omitted and leaves evidence empty when receiptIds is []', async () => {
        const omitted = await runApplicationOwnedToolLoop({
            loopId: 'answer-auto-attach',
            terminalToolNames: TERMINAL_TOOL_NAMES,
            requestTurn: vi
                .fn()
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [{ id: 'q1', name: 'project.query', arguments: { type: 'project-summary' } }],
                })
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [{ id: 'a1', name: 'answer.respond', arguments: { answer: 'Summary ready.' } }],
                }),
        });
        expect(omitted).toMatchObject({
            status: 'complete',
            answer: {
                text: 'Summary ready.',
                evidence: [expect.objectContaining({ callId: 'q1', toolName: 'project.query' })],
            },
        });

        const explicitEmpty = await runApplicationOwnedToolLoop({
            loopId: 'answer-explicit-empty',
            terminalToolNames: TERMINAL_TOOL_NAMES,
            requestTurn: vi
                .fn()
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [{ id: 'q1', name: 'project.query', arguments: { type: 'project-summary' } }],
                })
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [
                        {
                            id: 'a1',
                            name: 'answer.respond',
                            arguments: { answer: 'Answered from context.', receiptIds: [] },
                        },
                    ],
                }),
        });
        expect(explicitEmpty).toMatchObject({
            status: 'complete',
            answer: { text: 'Answered from context.', evidence: [] },
        });
    });

    it('refuses two answers by the answer-alone rule', async () => {
        const result = await runApplicationOwnedToolLoop({
            loopId: 'answer-two',
            terminalToolNames: TERMINAL_TOOL_NAMES,
            requestTurn: vi.fn().mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    { id: 'a1', name: 'answer.respond', arguments: { answer: 'First.' } },
                    { id: 'a2', name: 'answer.respond', arguments: { answer: 'Second.' } },
                ],
            }),
        });

        expect(result).toMatchObject({
            status: 'rejected',
            reason: 'Provider combined an answer with another terminal call.',
        });
    });

    it('refuses an answer whose text is empty once trimmed', async () => {
        const result = await runApplicationOwnedToolLoop({
            loopId: 'answer-empty',
            terminalToolNames: TERMINAL_TOOL_NAMES,
            requestTurn: vi.fn().mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [{ id: 'a1', name: 'answer.respond', arguments: { answer: '   \n\t  ' } }],
            }),
        });

        expect(result).toMatchObject({ status: 'rejected' });
    });

    it('refuses an answer that cites an unknown, failed, or duplicate receipt id', async () => {
        const unknown = await runApplicationOwnedToolLoop({
            loopId: 'answer-unknown-receipt',
            terminalToolNames: TERMINAL_TOOL_NAMES,
            requestTurn: vi.fn().mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    { id: 'a1', name: 'answer.respond', arguments: { answer: 'Hello', receiptIds: ['never-called'] } },
                ],
            }),
        });
        expect(unknown).toMatchObject({ status: 'rejected' });

        const failed = await runApplicationOwnedToolLoop({
            loopId: 'answer-failed-receipt',
            terminalToolNames: TERMINAL_TOOL_NAMES,
            requestTurn: vi
                .fn()
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [{ id: 'bad-q', name: 'project.query', arguments: { type: 'nonexistent-type' } }],
                })
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [
                        { id: 'a1', name: 'answer.respond', arguments: { answer: 'Hello', receiptIds: ['bad-q'] } },
                    ],
                }),
        });
        expect(failed).toMatchObject({ status: 'rejected' });

        const duplicate = await runApplicationOwnedToolLoop({
            loopId: 'answer-duplicate-receipt',
            terminalToolNames: TERMINAL_TOOL_NAMES,
            requestTurn: vi
                .fn()
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [{ id: 'q1', name: 'project.query', arguments: { type: 'project-summary' } }],
                })
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [
                        { id: 'a1', name: 'answer.respond', arguments: { answer: 'Hello', receiptIds: ['q1', 'q1'] } },
                    ],
                }),
        });
        expect(duplicate).toMatchObject({ status: 'rejected' });
    });

    it('refuses a turn that answers and proposes a batch at once, so an answer never runs a batch', async () => {
        const result = await runApplicationOwnedToolLoop({
            loopId: 'answer-with-proposal',
            terminalToolNames: TERMINAL_TOOL_NAMES,
            requestTurn: vi.fn().mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    { id: 'a1', name: 'answer.respond', arguments: { answer: 'All good.' } },
                    {
                        id: 'p1',
                        name: 'command.batch.propose',
                        arguments: { commands: [{ name: 'setTempo', arguments: { bpm: 140 } }] },
                    },
                ],
            }),
        });

        expect(result).toMatchObject({
            status: 'rejected',
            reason: 'Provider combined an answer with another terminal call.',
        });
    });

    it('validates a recipe suggestion against a successful recipe.discover receipt and live track', async () => {
        const vocal = createTrack({ id: 'track-vocal', name: 'Lead Vocal', kind: 'audio' });
        setTrackStoreState({ tracks: [vocal], selectedTrackId: vocal.id, ghostClips: [] });
        mocks.getProjectContext.mockReturnValue({
            ...context,
            tracks: [
                {
                    id: vocal.id,
                    name: vocal.name,
                    kind: 'audio',
                    canonicalRole: { role: 'lead vocal', source: 'name-tags', evidence: 'name-tokens' },
                    muted: false,
                    soloed: false,
                    soloSafe: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    automationMode: 'read',
                    outputId: 'master',
                    clipCount: 0,
                    deviceCount: 0,
                    clips: [],
                    devices: [],
                    sends: [],
                },
            ],
        });

        const valid = await runApplicationOwnedToolLoop({
            loopId: 'answer-valid-suggestion',
            terminalToolNames: TERMINAL_TOOL_NAMES,
            requestTurn: vi
                .fn()
                .mockResolvedValueOnce({
                    status: 'complete',
                    toolCalls: [
                        {
                            id: 'disc-1',
                            name: 'recipe.discover',
                            arguments: { descriptors: ['warm'], targetId: vocal.id },
                        },
                    ],
                })
                .mockImplementationOnce(async ({ receiptContext }) => {
                    const parsed: unknown = JSON.parse(receiptContext.split('\n').at(-1) ?? '{}');
                    let recipeId = '';
                    if (
                        typeof parsed === 'object' &&
                        parsed !== null &&
                        'receipts' in parsed &&
                        Array.isArray(parsed.receipts)
                    ) {
                        const firstReceipt: unknown = parsed.receipts[0];
                        if (
                            typeof firstReceipt === 'object' &&
                            firstReceipt !== null &&
                            'data' in firstReceipt &&
                            typeof firstReceipt.data === 'object' &&
                            firstReceipt.data !== null &&
                            'candidates' in firstReceipt.data &&
                            Array.isArray(firstReceipt.data.candidates)
                        ) {
                            const firstCandidate: unknown = firstReceipt.data.candidates[0];
                            if (
                                typeof firstCandidate === 'object' &&
                                firstCandidate !== null &&
                                'id' in firstCandidate &&
                                typeof firstCandidate.id === 'string'
                            ) {
                                recipeId = firstCandidate.id;
                            }
                        }
                    }
                    return {
                        status: 'complete',
                        toolCalls: [
                            {
                                id: 'a1',
                                name: 'answer.respond',
                                arguments: {
                                    answer: 'Try warming up Lead Vocal.',
                                    receiptIds: ['disc-1'],
                                    suggestion: { callId: 'disc-1', recipeId, targetId: vocal.id },
                                },
                            },
                        ],
                    };
                }),
        });
        expect(valid).toMatchObject({
            status: 'complete',
            answer: {
                text: 'Try warming up Lead Vocal.',
                suggestion: expect.objectContaining({
                    targetId: vocal.id,
                    targetName: 'Lead Vocal',
                    recipeRole: 'vocal',
                    roleSource: 'target',
                }),
            },
        });

        const fabricated = await runApplicationOwnedToolLoop({
            loopId: 'answer-invalid-suggestion',
            terminalToolNames: TERMINAL_TOOL_NAMES,
            requestTurn: vi.fn().mockResolvedValueOnce({
                status: 'complete',
                toolCalls: [
                    {
                        id: 'a1',
                        name: 'answer.respond',
                        arguments: {
                            answer: 'Try this.',
                            suggestion: { callId: 'missing-disc', recipeId: 'fake', targetId: vocal.id },
                        },
                    },
                ],
            }),
        });
        expect(fabricated).toMatchObject({ status: 'rejected' });
    });
});
