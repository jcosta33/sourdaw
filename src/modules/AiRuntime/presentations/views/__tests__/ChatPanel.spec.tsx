import { type ReactNode } from 'react';

import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
    compileVersionedCommandBatchEnvelope,
    createVersionedCommandEnvelope,
    parseVersionedCommandBatchEnvelope,
    serializeVersionedCommandEnvelope,
} from '#/modules/Command/useCases';
import * as crdtUseCases from '#/modules/CrdtDocument/useCases';
import { setWorkspaceEventBus } from '#/modules/WorkspaceShell/useCases';

import { type ChatMessage } from '../../../models/Chat';
import { MISSING_EXACT_CHECKPOINT_RECOVERY_REASON } from '../../../models/GetPendingEffectRecoveryPolicy';
import { aiActionHistoryStore } from '../../../stores/aiActionHistoryStore';
import { mixAnalysisStore } from '../../../stores/mixAnalysisStore';
import { digestCommandBatchContent } from '../../../useCases/digestCommandBatchContent';
import * as retainedReviewProjection from '../../../useCases/selectRetainedSectionRenderManualReviews';
import { ChatPanel } from '../ChatPanel';

const READINGS_WITH_PLANS = [
    {
        id: 'reading-1',
        name: 'Darker top end',
        descriptors: ['dark'],
        planLines: [
            'Batch 2 of 3: dark drums',
            'Drums: Tame the top shelf. Expected: Brightness down.',
            'Batch 3 of 3: dark vocal',
            'Vocal: Soften the air band, De-ess. Expected: Air (high) down, Sibilance down.',
        ],
    },
    {
        id: 'reading-2',
        name: 'More low-mid body',
        descriptors: ['warm', 'vintage'],
        planLines: ['Batch 2 of 2: warm and vintage bass', 'Bass: Add low-mid body. Expected: Low-mid energy up.'],
    },
];

const useStoreMock = vi.hoisted(() => vi.fn());
const metricApprovalMock = vi.hoisted(() => vi.fn());
vi.mock('../../../useCases/getAgentApprovalView', () => ({ getAgentApprovalView: metricApprovalMock }));

const retainedPreviewMocks = vi.hoisted(() => ({
    cache: vi.fn(),
    play: vi.fn(),
    release: vi.fn(),
    exportWav: vi.fn(),
    getExact: vi.fn(),
    settle: vi.fn(),
    stopVerse: vi.fn(),
    stopChorus: vi.fn(),
}));

vi.mock('#/infra/store/useStore', () => ({ useStore: useStoreMock }));

vi.mock('#/modules/AiRuntime/stores/chatStore', () => ({
    chatStore: { kind: 'chat' },
    appendChatMessage: vi.fn(),
    clearChatMessages: vi.fn(),
    toggleReasoning: vi.fn(),
    setChatMode: vi.fn(),
    stopGenerating: vi.fn(),
}));

vi.mock('#/modules/AiRuntime/stores/agentRunStore', () => ({
    agentRunStore: { kind: 'agent-runs' },
}));

vi.mock('../../../useCases/getAgentRunControlProjection', () => ({
    agentRunControls: {
        listDecisions: vi.fn(),
        resumeDecision: vi.fn(),
    },
}));
vi.mock('#/modules/AiRuntime/useCases/sendChatMessage', () => ({
    sendChatMessage: vi.fn(),
}));

vi.mock('../../../useCases/confirmPendingChatActions', () => ({
    confirmPendingChatActions: vi.fn(),
}));

vi.mock('../../../useCases/cancelAgentRun', () => ({
    agentRunCancellation: { cancel: vi.fn(async () => undefined) },
}));

vi.mock('../../../useCases/cancelPendingChatActions', () => ({
    cancelPendingChatActions: vi.fn(),
}));
vi.mock('../../../useCases/reproposePendingChatActions', () => ({ reproposePendingChatActions: vi.fn() }));
vi.mock('../../../useCases/skipPendingVibeBatch', () => ({ skipPendingVibeBatch: vi.fn() }));
vi.mock('../../../useCases/chooseVibeBriefReading', () => ({ chooseVibeBriefReading: vi.fn() }));
vi.mock('../../../useCases/revertVibeRun', () => ({ revertVibeRun: vi.fn() }));
vi.mock('../../../useCases/aiPanelActions/proposeAnswerSuggestion', () => ({
    proposeAnswerSuggestion: vi.fn(async () => 'requested'),
}));

// A real subscribed presentation store; planning, approval and mutation remain separate use-case ports.
vi.mock('../../../stores/pendingActionConfirmationStore', async () => {
    const { createStore } = await import('#/infra/store/createStore');
    type Snapshot = { commandBatch?: unknown; metricGoalState?: string };
    const pendingActionConfirmationStore = createStore<{
        confirmations: Array<{ id: string; approvalSnapshot: Snapshot }>;
    }>({
        initialData: { confirmations: [] },
    });
    return {
        pendingActionConfirmationStore,
        clearPendingActionConfirmations: () => pendingActionConfirmationStore.set({ confirmations: [] }),
        getPendingActionConfirmation: (id: string) =>
            pendingActionConfirmationStore.value?.confirmations.find((confirmation) => confirmation.id === id) ?? null,
        proposePendingActionConfirmation: (input: { id: string } & Snapshot) => {
            const confirmations = pendingActionConfirmationStore.value?.confirmations ?? [];
            const approvalSnapshot = { commandBatch: input.commandBatch, metricGoalState: input.metricGoalState };
            pendingActionConfirmationStore.set({
                confirmations: [...confirmations, { id: input.id, approvalSnapshot }],
            });
            return { id: input.id };
        },
    };
});

vi.mock('../../../useCases/recoverAgentRunPendingEffects', () => ({
    recoverAgentRunPendingEffects: vi.fn(),
}));

// This file's store double answers every store with the chat state, so no change line can be read here.
vi.mock('../chatPanel/useChatChangeLines', () => ({ useChatChangeLines: () => new Map() }));

vi.mock('#/modules/AiRuntime/useCases/aiPanelActions/toggleChat', () => ({
    toggleChat: vi.fn(),
}));

vi.mock('#/modules/AiRuntime/useCases/llmOrchestration/backendResolution/isLlmAvailable', () => ({
    isLlmAvailable: vi.fn(() => true),
}));

vi.mock('react-markdown', () => ({
    default: ({ children }: { children: string }) => <div>{children}</div>,
}));

vi.mock('remark-gfm', () => ({
    default: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cacheAudioBuffer: retainedPreviewMocks.cache,
    playCachedAudioBufferPreview: retainedPreviewMocks.play,
    releasePreviewAudioBuffer: retainedPreviewMocks.release,
}));

// Non-spread so the AudioRendering mock does not walk unread AudioEngine names.
vi.mock('#/modules/AudioRendering/useCases', () => ({
    exportExactAgentSectionRenderArtifactAsWav: retainedPreviewMocks.exportWav,
    getExactAgentSectionRenderArtifact: retainedPreviewMocks.getExact,
    renderAgentMeasurementScope: vi.fn(),
}));

vi.mock('../../../useCases/settleRetainedSectionRenderManualReview', () => ({
    settleRetainedSectionRenderManualReview: retainedPreviewMocks.settle,
}));

// Here the test asserts what the card mounts, not the audition component's playback behaviour.
const auditionMock = vi.hoisted(() => vi.fn());
vi.mock('../MeasuredPreviewAudition', () => ({
    MeasuredPreviewAudition: (props: { confirmationId: string; surface: string }) => {
        auditionMock(props);
        return (
            <section
                aria-label="Measured audio comparison"
                data-confirmation-id={props.confirmationId}
                data-surface={props.surface}
            />
        );
    },
}));

vi.mock('../../components/ChatComposer', () => ({
    ChatComposer: ({
        executionMode,
        onSend,
        onStop,
        onChange,
        onExecutionModeChange,
        isGenerating,
        inputValue,
        llmAvailable,
        isCheckingLlmAvailability,
        modelSlot,
    }: {
        executionMode?: string;
        onSend: () => void;
        onStop: () => void;
        onChange: (value: string) => void;
        onExecutionModeChange?: (mode: string) => void;
        isGenerating: boolean;
        inputValue: string;
        llmAvailable: boolean;
        isCheckingLlmAvailability: boolean;
        modelSlot?: ReactNode;
    }) => (
        <div
            data-testid="chat-composer"
            data-llm-available={String(llmAvailable)}
            data-checking-availability={String(isCheckingLlmAvailability)}
        >
            {modelSlot}
            <label>
                Agent execution mode
                <select value={executionMode} onChange={(event) => onExecutionModeChange?.(event.target.value)}>
                    <option value="explain">Explain</option>
                    <option value="plan">Plan</option>
                    <option value="preview">Preview</option>
                    <option value="apply">Apply</option>
                    <option value="macro">Macro</option>
                </select>
            </label>
            <label>
                Chat message input
                <input value={inputValue} onChange={(event) => onChange(event.target.value)} />
            </label>
            <button onClick={onSend} disabled={!inputValue.trim() || isGenerating}>
                Send
            </button>
            {isGenerating ? <button onClick={onStop}>Stop</button> : null}
        </div>
    ),
}));

const { useStore } = await import('#/infra/store/useStore');
const { useStore: useRealStore } =
    await vi.importActual<typeof import('#/infra/store/useStore')>('#/infra/store/useStore');
const { sendChatMessage } = await import('#/modules/AiRuntime/useCases/sendChatMessage');
const { confirmPendingChatActions } = await import('../../../useCases/confirmPendingChatActions');
const { cancelPendingChatActions } = await import('../../../useCases/cancelPendingChatActions');
const { agentRunCancellation } = await import('../../../useCases/cancelAgentRun');
const { skipPendingVibeBatch } = await import('../../../useCases/skipPendingVibeBatch');
const { chooseVibeBriefReading } = await import('../../../useCases/chooseVibeBriefReading');
const { revertVibeRun } = await import('../../../useCases/revertVibeRun');
const { proposeAnswerSuggestion } = await import('../../../useCases/aiPanelActions/proposeAnswerSuggestion');
const { recoverAgentRunPendingEffects } = await import('../../../useCases/recoverAgentRunPendingEffects');
const { agentRunStore } = await import('#/modules/AiRuntime/stores/agentRunStore');
const { clearPendingActionConfirmations, pendingActionConfirmationStore, proposePendingActionConfirmation } =
    await import('../../../stores/pendingActionConfirmationStore');
const { appendChatMessage, clearChatMessages } = await import('#/modules/AiRuntime/stores/chatStore');
const { agentSectionRenderArtifactStore } = await import('#/modules/AudioRendering/stores');
const { capabilityStore, isWebGpuAvailable } = await import('#/modules/BrowserAi/stores');
const { toggleChat } = await import('#/modules/AiRuntime/useCases/aiPanelActions/toggleChat');
const { isLlmAvailable } =
    await import('#/modules/AiRuntime/useCases/llmOrchestration/backendResolution/isLlmAvailable');
const { agentRunControls } = await import('../../../useCases/getAgentRunControlProjection');

const chatState = {
    messages: [],
    isGenerating: false,
    chatMode: 'chat',
    enableReasoning: false,
};
const capabilityReport = {
    capability: 'supported' as const,
    webGpu: { status: 'supported' as const },
    webGpuTier: 'webgpu-fast' as const,
    crossOriginIsolated: true,
    workerAvailable: true,
    opfsAvailable: true,
    inference: {
        status: 'measured' as const,
        modelId: 'kokoro-82m-q8',
        executionProviders: ['webgpu', 'wasm'],
        audioSeconds: 4,
        elapsedSeconds: 2,
        realtimeFactor: 2,
    },
    detectedAt: 0,
};

type RetainedReview = ReturnType<typeof retainedReviewProjection.selectRetainedSectionRenderManualReviews>[number];

const verseBuffer = { numberOfChannels: 2 } as AudioBuffer;
const chorusBuffer = { numberOfChannels: 2 } as AudioBuffer;

function createRetainedReview(input: {
    runId: string;
    batchId: string;
    commandId: string;
    jobId: string;
    sectionName: string;
    buffer: AudioBuffer;
}): RetainedReview {
    const job = {
        jobId: input.jobId,
        sectionId: `section-${input.jobId}`,
        sectionName: input.sectionName,
        startBeat: input.sectionName === 'Verse' ? 0 : 16,
        endBeat: input.sectionName === 'Verse' ? 16 : 32,
        sampleRate: 48_000,
        tailSeconds: 1,
    };
    return {
        binding: {
            runId: input.runId,
            batchId: input.batchId,
            receiptIdentity: `receipt-${input.batchId}`,
            sourceRevision: `revision-${input.batchId}`,
            commands: [{ commandId: input.commandId, jobs: [job] }],
        },
        jobs: [
            {
                commandId: input.commandId,
                job,
                availability: 'available',
                artifact: {
                    owner: 'agent-section-render',
                    retention: 'session',
                    ...job,
                    sourceRevision: `revision-${input.batchId}`,
                    renderedAt: 1,
                    durationSeconds: 1,
                    frameCount: 48_000,
                    channelCount: 2,
                    byteSize: 384_000,
                    contentAddress: 'content-address-fixture',
                    warnings: [],
                    buffer: input.buffer,
                },
                warnings: [],
            },
        ],
    };
}

type ProposalSnapshot = Pick<
    Parameters<typeof proposePendingActionConfirmation>[0],
    'commandBatch' | 'metricGoalState'
>;

function usePendingChatState(
    state: {
        messages: ChatMessage[];
        isGenerating: boolean;
        chatMode: 'prompt' | 'chat';
        enableReasoning: boolean;
    },
    snapshot: ProposalSnapshot = {}
): void {
    for (const message of state.messages) {
        if (
            message.pendingActionConfirmationStatus !== 'proposed' ||
            message.pendingActionConfirmationId === undefined
        ) {
            continue;
        }
        proposePendingActionConfirmation({
            id: message.pendingActionConfirmationId,
            prompt: 'Set tempo to 120',
            assistantMessageId: message.id,
            actions: [{ type: 'setTempo', payload: { bpm: 120 } }],
            actionLabels: ['Set tempo to 120'],
            projectRevision: 'chat-presentation-revision',
            ...snapshot,
        });
    }
    function usePendingFixtureStore(store: unknown) {
        const confirmations = useRealStore(pendingActionConfirmationStore);
        const capability = useRealStore(capabilityStore);
        const artifacts = useRealStore(agentSectionRenderArtifactStore);
        if (store === pendingActionConfirmationStore) {
            return confirmations;
        }
        if (store === agentRunStore) {
            return { schemaVersion: 1, runs: [] };
        }
        if (store === capabilityStore) {
            return capability;
        }
        if (store === agentSectionRenderArtifactStore) {
            return artifacts;
        }
        return state;
    }
    useStoreMock.mockImplementation(usePendingFixtureStore);
}

async function chooseFromMoreMenu(item: string): Promise<void> {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More chat actions' }), { pointerId: 1 });
    fireEvent.click(await screen.findByRole('menuitem', { name: item }));
}

describe('ChatPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearPendingActionConfirmations();
        metricApprovalMock.mockReturnValue({
            canConfirm: true,
            metricGoals: { status: 'not-required', reason: null, criteria: [] },
            rePreview: { available: false, reason: 'The proposal still matches the current project.' },
            skip: { available: false, reason: null },
        });
        Element.prototype.scrollIntoView = vi.fn();
        capabilityStore.set({ phase: 'idle' });
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store: unknown) => {
            if (store === agentRunStore) {
                return { schemaVersion: 1, runs: [] };
            }
            if (store === capabilityStore) {
                return useRealStore(capabilityStore);
            }
            if (store === agentSectionRenderArtifactStore) {
                return useRealStore(agentSectionRenderArtifactStore);
            }
            return chatState;
        });
        (agentRunControls.listDecisions as ReturnType<typeof vi.fn>).mockReturnValue([]);
        // Production sendChatMessage always returns a promise; default submissions to acceptance.
        (sendChatMessage as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
        (agentRunControls.resumeDecision as ReturnType<typeof vi.fn>).mockResolvedValue({
            status: 'resumed',
            sourceRunId: 'decision-run',
            runId: 'resumed-run',
            decisionId: 'decision-1',
            selectedAlternativeId: 'keep-tempo',
        });
        (isLlmAvailable as ReturnType<typeof vi.fn>).mockReturnValue(true);
        retainedPreviewMocks.cache.mockImplementation(({ buffer }: { buffer: AudioBuffer }) =>
            buffer === verseBuffer ? 'cached-verse' : 'cached-chorus'
        );
        retainedPreviewMocks.play
            .mockReturnValueOnce({ stop: retainedPreviewMocks.stopVerse })
            .mockReturnValue({ stop: retainedPreviewMocks.stopChorus });
        retainedPreviewMocks.exportWav.mockResolvedValue(true);
        retainedPreviewMocks.getExact.mockImplementation(({ job }: { job: { jobId: string } }) => ({
            buffer: job.jobId.includes('verse') ? verseBuffer : chorusBuffer,
        }));
        agentSectionRenderArtifactStore.set({ artifacts: [] });
    });

    it('should render without crashing', () => {
        render(<ChatPanel />);
        expect(screen.getByRole('heading', { name: 'Agent' })).toBeInTheDocument();
    });

    it('should render with custom style', () => {
        const customStyle = { width: 400 };
        const { container } = render(<ChatPanel style={customStyle} />);
        expect(container.firstChild).toHaveAttribute('style');
    });

    it('should render empty state when no messages', () => {
        render(<ChatPanel />);
        expect(
            screen.getByText('Ask about music production, finding your way around, or your project.')
        ).toBeInTheDocument();
    });

    it('clears saved creative context after a reload leaves the chat transcript empty', async () => {
        const storageKey = 'sourdaw-creative-thread-session';
        sessionStorage.setItem(storageKey, 'saved creative context');
        try {
            render(<ChatPanel />);
            expect(
                screen.getByText('Ask about music production, finding your way around, or your project.')
            ).toBeInTheDocument();
            await chooseFromMoreMenu('Clear chat history');
            expect(clearChatMessages).toHaveBeenCalled();
            expect(sessionStorage.getItem(storageKey)).toBeNull();
        } finally {
            sessionStorage.removeItem(storageKey);
        }
    });

    it('refuses to clear the chat history while a request is generating', async () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({ ...chatState, isGenerating: true });
        render(<ChatPanel />);

        fireEvent.pointerDown(screen.getByRole('button', { name: 'More chat actions' }), { pointerId: 1 });
        const clearItem = await screen.findByRole('menuitem', { name: 'Clear chat history' });
        expect(clearItem).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(clearItem);

        expect(clearChatMessages).not.toHaveBeenCalled();
    });

    it('shows and hides the action history from the More menu', async () => {
        render(<ChatPanel />);
        expect(aiActionHistoryStore.value?.panelOpen).toBe(false);

        await chooseFromMoreMenu('Action history');
        expect(aiActionHistoryStore.value?.panelOpen).toBe(true);

        await chooseFromMoreMenu('Action history');
        expect(aiActionHistoryStore.value?.panelOpen).toBe(false);
    });

    it('shows and hides the mix analysis from the More menu', async () => {
        render(<ChatPanel />);
        expect(mixAnalysisStore.value?.panelOpen).toBe(false);

        await chooseFromMoreMenu('Mix analysis');
        expect(mixAnalysisStore.value?.panelOpen).toBe(true);

        await chooseFromMoreMenu('Mix analysis');
        expect(mixAnalysisStore.value?.panelOpen).toBe(false);
    });

    it('asks the shell to show the Agent tab from the More menu', async () => {
        const emit = vi.fn(async () => undefined);
        setWorkspaceEventBus({ emit, on: vi.fn(() => () => undefined) });
        render(<ChatPanel />);

        await chooseFromMoreMenu('Open the Agent tab');

        expect(emit).toHaveBeenCalledExactlyOnceWith('bottomDock.showAgent', undefined);
    });

    it('should render close chat button', () => {
        render(<ChatPanel />);
        const closeButton = screen.getByRole('button', { name: 'Close chat panel' });
        expect(closeButton).toBeInTheDocument();
        fireEvent.click(closeButton);
        expect(toggleChat).toHaveBeenCalled();
    });

    it('tells the composer the AI is unavailable when no model is ready', () => {
        capabilityStore.set({ phase: 'error', message: 'adapter unavailable' });
        (isLlmAvailable as ReturnType<typeof vi.fn>).mockReturnValue(false);

        render(<ChatPanel />);
        const composer = screen.getByTestId('chat-composer');
        expect(composer).toHaveAttribute('data-llm-available', 'false');
        expect(composer).toHaveAttribute('data-checking-availability', 'false');
    });

    it('re-renders from capability checking to available when BrowserAi detection completes', () => {
        capabilityStore.set({ phase: 'detecting' });
        (isLlmAvailable as ReturnType<typeof vi.fn>).mockImplementation(isWebGpuAvailable);
        render(<ChatPanel />);
        const composer = screen.getByTestId('chat-composer');
        expect(composer).toHaveAttribute('data-checking-availability', 'true');
        expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

        act(() => {
            capabilityStore.set({ phase: 'done', report: capabilityReport });
        });

        expect(composer).toHaveAttribute('data-checking-availability', 'false');
        expect(composer).toHaveAttribute('data-llm-available', 'true');
        expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    });

    it('should render ChatComposer component', () => {
        render(<ChatPanel />);
        expect(screen.getByTestId('chat-composer')).toBeInTheDocument();
    });

    it('routes the selected execution mode into the agent interaction', async () => {
        render(<ChatPanel />);

        fireEvent.change(screen.getByLabelText('Agent execution mode'), { target: { value: 'plan' } });
        fireEvent.change(screen.getByLabelText('Chat message input'), {
            target: { value: 'Outline the chorus' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));
        await act(async () => {});

        expect(sendChatMessage).toHaveBeenCalledWith('Outline the chorus', { mode: 'plan' });
    });

    it('submits a command while model availability is false', async () => {
        capabilityStore.set({ phase: 'error', message: 'adapter unavailable' });
        (isLlmAvailable as ReturnType<typeof vi.fn>).mockReturnValue(false);
        render(<ChatPanel />);

        fireEvent.change(screen.getByLabelText('Agent execution mode'), { target: { value: 'apply' } });
        fireEvent.change(screen.getByLabelText('Chat message input'), { target: { value: 'set tempo to 128' } });
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));
        await act(async () => {});

        expect(sendChatMessage).toHaveBeenCalledWith('set tempo to 128', { mode: 'apply' });
    });

    it('restores a rejected submission in the composer and announces the failure in the conversation', async () => {
        const appended: ChatMessage[] = [];
        (appendChatMessage as ReturnType<typeof vi.fn>).mockImplementation((message: ChatMessage) => {
            appended.push(message);
        });
        (sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('Hosted AI is not configured.'));
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store: unknown) => {
            if (store === agentRunStore) {
                return { schemaVersion: 1, runs: [] };
            }
            if (store === capabilityStore) {
                return useRealStore(capabilityStore);
            }
            if (store === agentSectionRenderArtifactStore) {
                return useRealStore(agentSectionRenderArtifactStore);
            }
            return { ...chatState, messages: [...appended] };
        });

        render(<ChatPanel />);

        fireEvent.change(screen.getByLabelText('Chat message input'), {
            target: { value: 'Return the drums to the intro fill' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));

        expect(sendChatMessage).toHaveBeenCalledWith('Return the drums to the intro fill', { mode: 'explain' });

        await act(async () => {});

        expect(screen.getByText('Hosted AI is not configured.')).toBeInTheDocument();
        expect(screen.getByText('Assistant')).toBeInTheDocument();
        expect(appendChatMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                role: 'assistant',
                content: 'Hosted AI is not configured.',
                error: 'Hosted AI is not configured.',
            })
        );
        expect(screen.getByLabelText('Chat message input')).toHaveValue('Return the drums to the intro fill');
    });

    it('clears the composer for an accepted submission and never announces a failure', async () => {
        let resolveSend: (() => void) | null = null;
        const pendingSend = new Promise<void>((resolve) => {
            resolveSend = resolve;
        });
        (sendChatMessage as ReturnType<typeof vi.fn>).mockReturnValueOnce(pendingSend);

        render(<ChatPanel />);

        fireEvent.change(screen.getByLabelText('Chat message input'), {
            target: { value: 'Summarize the mix balance' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));

        expect(sendChatMessage).toHaveBeenCalledWith('Summarize the mix balance', { mode: 'explain' });
        expect(screen.getByLabelText('Chat message input')).toHaveValue('');

        await act(async () => {
            resolveSend?.();
        });

        expect(screen.getByLabelText('Chat message input')).toHaveValue('');
        expect(appendChatMessage).not.toHaveBeenCalled();
    });

    it('should let the user confirm or cancel pending prompt actions', () => {
        usePendingChatState({
            messages: [
                {
                    id: 'assistant-1',
                    role: 'assistant',
                    content: 'This prompt requires confirmation\n\nInterpretation: A small vintage receiver',
                    timestamp: 1,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'confirm-1',
                    pendingActionConfirmationStatus: 'proposed',
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });

        render(<ChatPanel />);

        expect(screen.getByText('Action')).toBeInTheDocument();
        expect(screen.getByText(/Interpretation: A small vintage receiver/u)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Confirm pending actions' }));
        expect(confirmPendingChatActions).toHaveBeenCalledWith({ confirmationId: 'confirm-1' });

        fireEvent.click(screen.getByRole('button', { name: 'Cancel pending actions' }));
        expect(cancelPendingChatActions).toHaveBeenCalledWith({ confirmationId: 'confirm-1' });
    });

    it('refreshes the pending approval after CRDT changes without a card-store update', () => {
        const docId = 'chat-approval-revision-test';
        crdtUseCases.createCrdtDoc(docId);
        usePendingChatState({
            messages: [
                {
                    id: 'revision-card',
                    role: 'assistant',
                    content: 'Proposed',
                    timestamp: 1,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'revision-confirmation',
                    pendingActionConfirmationStatus: 'proposed',
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });
        let canConfirm = true;
        metricApprovalMock.mockImplementation(() => ({
            canConfirm,
            metricGoals: { status: 'not-required', reason: null, criteria: [] },
            rePreview: { available: !canConfirm },
            skip: { available: false },
        }));
        const rendered = render(<ChatPanel />);
        expect(screen.getByRole('button', { name: 'Confirm pending actions' })).toBeEnabled();
        const cardState = pendingActionConfirmationStore.value;
        act(() => {
            crdtUseCases.mutateCrdtDoc({
                id: docId,
                changeFn: (doc: { saved?: boolean }) => {
                    doc.saved = true;
                },
            });
        });
        expect(screen.getByRole('button', { name: 'Confirm pending actions' })).toBeEnabled();
        expect(pendingActionConfirmationStore.value).toBe(cardState);
        canConfirm = false;
        act(() => {
            crdtUseCases.mutateCrdtDoc({
                id: docId,
                changeFn: (doc: { edited?: boolean }) => {
                    doc.edited = true;
                },
            });
        });
        expect(screen.getByRole('button', { name: 'Confirm pending actions' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Re-preview pending actions' })).toBeEnabled();
        expect(pendingActionConfirmationStore.value).toBe(cardState);
        rendered.unmount();
        crdtUseCases.removeCrdtDoc(docId);
    });

    it('does not subscribe to revisions for historical or non-proposal messages', () => {
        const subscribe = vi.spyOn(crdtUseCases, 'subscribeToCrdtChanges');
        usePendingChatState({
            messages: [
                {
                    id: 'historical-card',
                    role: 'assistant',
                    content: 'Done',
                    timestamp: 1,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'old-confirmation',
                    pendingActionConfirmationStatus: 'executed',
                },
                { id: 'plain-card', role: 'assistant', content: 'Hello', timestamp: 2 },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });
        const rendered = render(<ChatPanel />);
        expect(screen.queryByRole('button', { name: 'Confirm pending actions' })).not.toBeInTheDocument();
        expect(subscribe).not.toHaveBeenCalled();
        rendered.unmount();
        subscribe.mockRestore();
    });

    describe('measured comparison on a proposal card', () => {
        function measuredCardState(): Parameters<typeof usePendingChatState>[0] {
            return {
                messages: [
                    {
                        id: 'measured-card',
                        role: 'assistant',
                        content: 'Make the drums punchier',
                        timestamp: 1,
                        isCommandAction: true,
                        pendingActionConfirmationId: 'measured-confirmation',
                        pendingActionConfirmationStatus: 'proposed',
                    },
                ],
                isGenerating: false,
                chatMode: 'prompt',
                enableReasoning: false,
            };
        }
        function approval(overrides: { status?: string }) {
            return {
                confirmationId: 'measured-confirmation',
                status: 'proposed',
                canConfirm: true,
                metricGoals: { status: 'verified', reason: null, criteria: [] },
                rePreview: { available: false, reason: null },
                skip: { available: false, reason: null },
                intentGroups: [{ id: 'gain' }, { id: 'trim' }],
                // A goal proof measured the batch; the card's own preview figures stay empty.
                measuredPreview: null,
                ...overrides,
            };
        }
        const commandBatch = compileVersionedCommandBatchEnvelope({
            runId: 'measured-run',
            batchId: 'measured-batch',
            projectId: 'measured-project',
            baseRevision: 'chat-presentation-revision',
            intent: 'Match Drums loudness to Bass over Chorus',
            commands: [
                serializeVersionedCommandEnvelope({
                    ...createVersionedCommandEnvelope({
                        action: { type: 'setTrackGain', payload: { trackId: 'drums', gain: 0.8, expectedGain: 1 } },
                        availableDeviceVersions: {},
                        expectedEffect: 'Set Drums gain to 0.8.',
                        normalizedProjectRevision: 'chat-presentation-revision',
                        objectReferences: [{ argument: 'trackId', id: 'drums', scope: 'stable' }],
                        parameterUnits: [
                            { argument: 'gain', unit: 'linear-gain' },
                            { argument: 'expectedGain', unit: 'linear-gain' },
                        ],
                        reason: 'Set Drums gain to 0.8.',
                        time: [],
                    }),
                    commandId: '44444444-4444-4444-8444-444444444441',
                }),
            ],
        });
        function batchContentHash(): string {
            const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
            if (parsed.status === 'invalid') {
                throw new Error(parsed.reason);
            }
            return digestCommandBatchContent(parsed.envelope);
        }
        /** A metric-goal state holding one goal proof whose preview measured the batch `hash` names. */
        function goalProofState(hash: string): string {
            const retained = (contentAddress: string) => ({ route: 'isolated-subgraph', artifact: { contentAddress } });
            return JSON.stringify({
                schemaVersion: 1,
                authorities: [],
                steps: [],
                binding: null,
                proofs: [
                    {
                        receiptDigest: 'measure-receipt',
                        preview: {
                            scope: { kind: 'tracks', ids: ['drums'] },
                            range: { startBeat: 0, endBeat: 8, sectionId: null },
                            targets: [
                                { targetId: 'drums', targetKind: 'track', baseline: {}, preview: {}, deltas: {} },
                            ],
                            batchContentHash: hash,
                            revision: 'chat-presentation-revision',
                            provenance: {
                                origin: 'planner',
                                callId: 'measure-1',
                                turn: 1,
                                runId: 'measured-run',
                                targets: [
                                    {
                                        targetId: 'drums',
                                        baseline: retained('baseline-pcm'),
                                        preview: retained('preview-pcm'),
                                    },
                                ],
                            },
                        },
                    },
                ],
            });
        }

        // Red when the card gates on the approval's preview figures instead of the audition's retained proofs.
        it('mounts the shared comparison for every intent group of a proposal its goal proof measured', () => {
            usePendingChatState(measuredCardState(), {
                commandBatch,
                metricGoalState: goalProofState(batchContentHash()),
            });
            metricApprovalMock.mockReturnValue(approval({}));

            render(<ChatPanel />);

            const comparison = screen.getByRole('region', { name: 'Measured audio comparison' });
            expect(comparison).toHaveAttribute('data-confirmation-id', 'measured-confirmation');
            expect(comparison).toHaveAttribute('data-surface', 'chat');
            expect(auditionMock).toHaveBeenLastCalledWith({
                confirmationId: 'measured-confirmation',
                selectedIntentGroupIds: ['gain', 'trim'],
                surface: 'chat',
            });
        });

        it.each([
            { label: 'without a measured proof', proof: () => undefined, overrides: {} },
            {
                label: 'whose proof measured another batch',
                proof: () => goalProofState('another-batch'),
                overrides: {},
            },
            {
                label: 'no longer proposed',
                proof: () => goalProofState(batchContentHash()),
                overrides: { status: 'invalidated' },
            },
        ])('offers no comparison on a card $label', ({ proof, overrides }) => {
            usePendingChatState(measuredCardState(), { commandBatch, metricGoalState: proof() });
            metricApprovalMock.mockReturnValue(approval(overrides));

            render(<ChatPanel />);

            expect(screen.getByRole('button', { name: 'Confirm pending actions' })).toBeInTheDocument();
            expect(screen.queryByRole('region', { name: 'Measured audio comparison' })).not.toBeInTheDocument();
            expect(auditionMock).not.toHaveBeenCalled();
        });
    });

    it('hands the shell-supplied model slot to the composer', () => {
        render(<ChatPanel modelSlot={<span role="status">Answering with Browser · Pro</span>} />);

        const composer = screen.getByTestId('chat-composer');
        expect(composer).toHaveAttribute('data-llm-available', 'true');
        expect(within(composer).getByRole('status')).toHaveTextContent('Answering with Browser · Pro');
    });

    it('marks a failed answer in words', () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            ...chatState,
            messages: [
                {
                    id: 'failed-answer',
                    role: 'assistant',
                    content: 'The provider did not reply.',
                    timestamp: 1,
                    error: 'The provider did not reply.',
                },
            ],
        });

        render(<ChatPanel />);

        expect(screen.getByText('The provider did not reply.')).toBeInTheDocument();
        expect(screen.getByText('Failed')).toBeInTheDocument();
    });

    it('divides a first request from an answer that precedes it', () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            ...chatState,
            messages: [
                { id: 'opening-answer', role: 'assistant', content: 'Ready when you are.', timestamp: 1 },
                { id: 'first-request', role: 'user', content: 'Warm up the drums.', timestamp: 2 },
            ],
        });

        render(<ChatPanel />);

        const request = screen.getByText('You').parentElement;
        expect(request?.previousElementSibling).toHaveAttribute('aria-hidden', 'true');
    });

    it('draws no divider above a request that opens the thread', () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            ...chatState,
            messages: [{ id: 'first-request', role: 'user', content: 'Warm up the drums.', timestamp: 1 }],
        });

        render(<ChatPanel />);

        const request = screen.getByText('You').parentElement;
        expect(request?.previousElementSibling).toBeNull();
    });

    it('offers Skip batch and Stop run on a vibe batch card, skipping that card on activation', () => {
        usePendingChatState({
            messages: [
                {
                    id: 'vibe-batch-card',
                    role: 'assistant',
                    content: 'Batch 2 of 4: warm drums',
                    timestamp: 1,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'vibe-batch-confirmation',
                    pendingActionConfirmationStatus: 'proposed',
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });
        metricApprovalMock.mockReturnValue({
            canConfirm: true,
            metricGoals: { status: 'verified', reason: null, criteria: [] },
            rePreview: { available: false, reason: 'The proposal still matches the current project.' },
            skip: { available: true, reason: null },
        });

        render(<ChatPanel />);

        expect(screen.queryByRole('button', { name: 'Cancel pending actions' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Stop run' })).toHaveTextContent('Stop run');
        const skip = screen.getByRole('button', { name: 'Skip batch' });
        expect(skip).toHaveTextContent('Skip batch');
        fireEvent.click(skip);
        expect(skipPendingVibeBatch).toHaveBeenCalledExactlyOnceWith({ confirmationId: 'vibe-batch-confirmation' });
        expect(cancelPendingChatActions).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Stop run' }));
        expect(cancelPendingChatActions).toHaveBeenCalledExactlyOnceWith({ confirmationId: 'vibe-batch-confirmation' });
    });

    it('offers no Skip on a card whose run cannot skip it, keeping its Cancel', () => {
        usePendingChatState({
            messages: [
                {
                    id: 'plain-card',
                    role: 'assistant',
                    content: 'This prompt requires confirmation',
                    timestamp: 1,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'plain-confirmation',
                    pendingActionConfirmationStatus: 'proposed',
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });

        render(<ChatPanel />);

        expect(screen.getByRole('button', { name: 'Cancel pending actions' })).toHaveTextContent('Cancel');
        expect(screen.queryByRole('button', { name: 'Skip batch' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Stop run' })).not.toBeInTheDocument();
    });

    it('shows each reading its own plan inside its group, beside its button', () => {
        usePendingChatState({
            messages: [
                {
                    id: 'brief-card',
                    role: 'assistant',
                    content: 'This request reads more than one way',
                    timestamp: 1,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'brief-confirmation',
                    pendingActionConfirmationStatus: 'proposed',
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });
        metricApprovalMock.mockReturnValue({
            canConfirm: true,
            metricGoals: { status: 'not-required', reason: null, criteria: [] },
            rePreview: { available: false, reason: 'The proposal still matches the current project.' },
            skip: { available: false, reason: null },
            readings: READINGS_WITH_PLANS,
        });

        render(<ChatPanel />);

        for (const reading of READINGS_WITH_PLANS) {
            const group = screen.getByRole('group', { name: reading.name });
            expect(
                within(group)
                    .getAllByRole('listitem')
                    .map((item) => item.textContent)
            ).toEqual(reading.planLines);
            expect(within(group).getByRole('button', { name: `Plan reading: ${reading.name}` })).toBeInTheDocument();
        }
        fireEvent.click(screen.getByRole('button', { name: 'Plan reading: Darker top end' }));
        expect(chooseVibeBriefReading).toHaveBeenCalledExactlyOnceWith({
            confirmationId: 'brief-confirmation',
            readingId: 'reading-1',
        });
    });

    it('offers one button per reading on an ambiguous brief card, planning the chosen one on activation', () => {
        usePendingChatState({
            messages: [
                {
                    id: 'brief-card',
                    role: 'assistant',
                    content: 'This request reads more than one way',
                    timestamp: 1,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'brief-confirmation',
                    pendingActionConfirmationStatus: 'proposed',
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });
        metricApprovalMock.mockReturnValue({
            canConfirm: true,
            metricGoals: { status: 'not-required', reason: null, criteria: [] },
            rePreview: { available: false, reason: 'The proposal still matches the current project.' },
            skip: { available: false, reason: null },
            readings: READINGS_WITH_PLANS,
        });

        render(<ChatPanel />);

        const darker = screen.getByRole('button', { name: 'Plan reading: Darker top end' });
        expect(darker.textContent).toBe('Darker top end dark');
        expect(screen.getByRole('button', { name: 'Plan reading: More low-mid body' }).textContent).toBe(
            'More low-mid body warm, vintage'
        );
        expect(screen.getByRole('button', { name: 'Confirm pending actions' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Plan reading: More low-mid body' }));
        expect(chooseVibeBriefReading).toHaveBeenCalledExactlyOnceWith({
            confirmationId: 'brief-confirmation',
            readingId: 'reading-2',
        });
    });

    it('offers no reading button on a card that offers no readings', () => {
        usePendingChatState({
            messages: [
                {
                    id: 'plain-brief-card',
                    role: 'assistant',
                    content: 'This prompt requires confirmation',
                    timestamp: 1,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'plain-brief-confirmation',
                    pendingActionConfirmationStatus: 'proposed',
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });
        metricApprovalMock.mockReturnValue({
            canConfirm: true,
            metricGoals: { status: 'not-required', reason: null, criteria: [] },
            rePreview: { available: false, reason: 'The proposal still matches the current project.' },
            skip: { available: false, reason: null },
            readings: [],
        });

        render(<ChatPanel />);

        expect(screen.getByRole('button', { name: 'Confirm pending actions' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Plan reading:/u })).not.toBeInTheDocument();
    });

    it('offers Revert run on a vibe run summary and reverts that run on activation', () => {
        usePendingChatState({
            messages: [
                {
                    id: 'vibe-run-summary-run-7',
                    role: 'assistant',
                    content: 'The vibe run finished: the brief and 1 of 3 batches were applied.',
                    timestamp: 1,
                    isCommandAction: true,
                    agentRunId: 'run-7',
                    vibeRunRevert: { runId: 'run-7' },
                },
                {
                    id: 'plain-reply',
                    role: 'assistant',
                    content: 'An ordinary reply',
                    timestamp: 2,
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });

        render(<ChatPanel />);

        expect(
            screen.getByText('Revert run undoes every applied batch together; the production brief stays as written.')
        ).toBeInTheDocument();
        const revert = screen.getAllByRole('button', { name: 'Revert run' });
        expect(revert).toHaveLength(1);
        fireEvent.click(revert[0]!);
        expect(revertVibeRun).toHaveBeenCalledExactlyOnceWith({ runId: 'run-7' });
    });

    it('keeps Confirm disabled until the subscribed metric approval view verifies the proposal', () => {
        usePendingChatState({
            messages: [
                {
                    id: 'metric-chat-card',
                    role: 'assistant',
                    content: 'Warm vocal proposal',
                    timestamp: 1,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'metric-chat-confirmation',
                    pendingActionConfirmationStatus: 'proposed',
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });
        const criterion = 'Lead Vocal: spectral centroid must decrease over Chorus. Objective proxy only.';
        metricApprovalMock.mockReturnValue({
            canConfirm: false,
            metricGoals: {
                status: 'blocked',
                reason: 'Actual compatible preview measurements are missing.',
                criteria: [{ goalId: 'warm-centroid', stepId: 'warm-vocal', criterionText: criterion }],
            },
            rePreview: { available: true, reason: null },
            skip: { available: false, reason: null },
        });
        render(<ChatPanel />);
        expect(screen.getByText('Warm vocal proposal')).toBeInTheDocument();
        expect(screen.getByText('Actual compatible preview measurements are missing.')).toBeInTheDocument();
        expect(screen.getByText(criterion)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Confirm pending actions' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Re-preview pending actions' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Confirm pending actions' }));
        expect(confirmPendingChatActions).not.toHaveBeenCalled();
        metricApprovalMock.mockReturnValue({
            canConfirm: true,
            metricGoals: {
                status: 'verified',
                reason: null,
                criteria: [{ goalId: 'warm-centroid', stepId: 'warm-vocal', criterionText: criterion }],
            },
            rePreview: { available: false, reason: 'The proposal still matches the current project.' },
            skip: { available: false, reason: null },
        });
        act(() => {
            pendingActionConfirmationStore.set({
                confirmations: structuredClone(pendingActionConfirmationStore.value?.confirmations ?? []),
            });
        });
        expect(screen.getByText('Objective verification: verified')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Confirm pending actions' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Confirm pending actions' }));
        expect(confirmPendingChatActions).toHaveBeenCalledExactlyOnceWith({
            confirmationId: 'metric-chat-confirmation',
        });
    });

    // Red when the card a refinement replaced keeps a Confirm beside the replacement's own.
    it('offers Confirm only on the refined proposal, never on the one it replaced', () => {
        usePendingChatState({
            messages: [
                {
                    id: 'assistant-replaced',
                    role: 'assistant',
                    content:
                        'This proposal was replaced by a refined one. Review and confirm the new proposal instead.',
                    timestamp: 1,
                    isCommandAction: true,
                    error: 'Replaced by a refined proposal.',
                    pendingActionConfirmationId: 'confirm-replaced',
                    pendingActionConfirmationStatus: 'invalidated',
                },
                {
                    id: 'assistant-refined',
                    role: 'assistant',
                    content: 'This prompt requires confirmation',
                    timestamp: 2,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'confirm-refined',
                    pendingActionConfirmationStatus: 'proposed',
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });

        render(<ChatPanel />);

        expect(screen.getByText(/This proposal was replaced by a refined one\./u)).toBeInTheDocument();
        const confirmButtons = screen.getAllByRole('button', { name: 'Confirm pending actions' });
        expect(confirmButtons).toHaveLength(1);
        fireEvent.click(confirmButtons[0]!);
        expect(confirmPendingChatActions).toHaveBeenCalledExactlyOnceWith({ confirmationId: 'confirm-refined' });
    });

    it('shows an answer as an ordinary assistant reply with a collapsed evidence block that expands on activation', () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            messages: [
                {
                    id: 'assistant-answer',
                    role: 'assistant',
                    content: 'The mix peaks at -1.2 dBFS.',
                    timestamp: 1,
                    answerEvidence: [{ callId: 'call-1', toolName: 'analysis.measure', summary: 'Peak -1.2 dBFS.' }],
                },
            ],
            isGenerating: false,
            chatMode: 'chat',
            enableReasoning: false,
        });

        render(<ChatPanel />);

        expect(screen.getByText('The mix peaks at -1.2 dBFS.')).toBeInTheDocument();
        expect(screen.getByText('Assistant')).toBeInTheDocument();
        expect(screen.queryByText('Action')).not.toBeInTheDocument();
        expect(screen.queryByText('Failed')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Confirm pending actions' })).not.toBeInTheDocument();
        const toggle = screen.getByRole('button', { name: /Evidence/ });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText('analysis.measure')).not.toBeInTheDocument();

        fireEvent.click(toggle);

        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByText('analysis.measure')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Propose / })).not.toBeInTheDocument();
    });

    function answerWithSuggestion(isGenerating: boolean) {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            messages: [
                {
                    id: 'assistant-suggestion',
                    role: 'assistant',
                    content: 'The catalog recipe suggests a chest-register lift.',
                    timestamp: 1,
                    answerEvidence: [{ callId: 'recipe', toolName: 'recipe.discover', summary: 'One recipe.' }],
                    answerSuggestion: {
                        recipeId: 'vocal-warm',
                        recipeTitle: 'Chest-register lift with a softened upper shelf',
                        targetId: 'track-lead-vocal',
                        targetName: 'Lead Vocal',
                        recipeRole: 'vocal',
                        roleSource: 'target',
                    },
                    projectId: 'project-a',
                    projectRevision: 'revision-a',
                },
            ],
            isGenerating,
            chatMode: 'chat',
            enableReasoning: false,
        });
    }

    it('offers the suggestion an answer carries and proposes it from that message only on activation', () => {
        answerWithSuggestion(false);

        render(<ChatPanel />);

        const propose = screen.getByRole('button', {
            name: 'Propose Chest-register lift with a softened upper shelf for Lead Vocal',
        });
        expect(propose).toHaveTextContent('Propose this');
        expect(proposeAnswerSuggestion).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: 'Confirm pending actions' })).not.toBeInTheDocument();

        fireEvent.click(propose);

        expect(proposeAnswerSuggestion).toHaveBeenCalledExactlyOnceWith('assistant-suggestion');
    });

    it('offers Stop only on a message still measuring, and cancels that message’s run on activation', () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            messages: [
                {
                    id: 'batch-preparing',
                    role: 'assistant',
                    content: 'Preparing batch 2 of 3: rendering Kick as it is now...',
                    timestamp: 1,
                    isCommandAction: true,
                    stoppableRunId: 'vibe-run',
                },
                {
                    id: 'batch-earlier',
                    role: 'assistant',
                    content: 'Batch 1 of 3 committed.',
                    timestamp: 0,
                    isCommandAction: true,
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });

        render(<ChatPanel />);

        const stops = screen.getAllByRole('button', { name: 'Stop measuring' });
        expect(stops).toHaveLength(1);
        expect(agentRunCancellation.cancel).not.toHaveBeenCalled();

        fireEvent.click(stops[0]!);

        expect(agentRunCancellation.cancel).toHaveBeenCalledExactlyOnceWith({
            runId: 'vibe-run',
            reason: 'Cancelled by user',
        });
    });

    it('holds the suggestion offer while a request is generating', () => {
        answerWithSuggestion(true);

        render(<ChatPanel />);

        expect(
            screen.getByRole('button', {
                name: 'Propose Chest-register lift with a softened upper shelf for Lead Vocal',
            })
        ).toBeDisabled();
    });

    it('offers one accessible retry for receipt-bound missing render artifacts', () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            messages: [
                {
                    id: 'assistant-1',
                    role: 'assistant',
                    content: 'The project committed, but one section render is missing.',
                    timestamp: 1,
                    isCommandAction: true,
                    pendingActionConfirmationId: 'confirm-1',
                    pendingActionConfirmationStatus: 'failed',
                    pendingActionFollowUpStatus: 'retryable',
                },
            ],
            isGenerating: false,
            chatMode: 'prompt',
            enableReasoning: false,
        });

        render(<ChatPanel />);

        fireEvent.click(screen.getByRole('button', { name: 'Retry missing section renders' }));
        expect(confirmPendingChatActions).toHaveBeenCalledWith({ confirmationId: 'confirm-1' });
    });

    it('renders a pending decision in the production chat workspace and resumes only after explicit activation', async () => {
        (agentRunControls.listDecisions as ReturnType<typeof vi.fn>).mockReturnValue([
            {
                runId: 'decision-run',
                allowedActions: { resume: true },
                resumeRejectionReason: null,
                decision: {
                    reason: 'Choose the bounded interpretation before the run can continue.',
                    alternatives: [
                        {
                            id: 'keep tempo / primary!',
                            label: 'Keep the current tempo',
                            changesAuthority: false,
                        },
                    ],
                },
            },
        ]);

        render(<ChatPanel />);

        expect(screen.getByText('Choose the bounded interpretation before the run can continue.')).toBeInTheDocument();
        const choice = screen.getByRole('button', { name: 'Select Keep the current tempo' });
        expect(choice).toHaveAttribute('type', 'button');
        expect(choice).toHaveFocus();
        expect(agentRunControls.resumeDecision).not.toHaveBeenCalled();

        fireEvent.click(choice);

        expect(agentRunControls.resumeDecision).toHaveBeenCalledWith({
            runId: 'decision-run',
            alternativeId: 'keep tempo / primary!',
        });
        expect(await screen.findByText('Started replacement agent run resumed-run.')).toBeInTheDocument();
        const status = screen.getByRole('status');
        expect(status).toHaveAttribute('aria-live', 'polite');
        expect(status).toHaveAttribute('aria-atomic', 'true');
        expect(status).toHaveFocus();
    });

    it('replaces the provisional resume status with the public rejection reason', async () => {
        (agentRunControls.listDecisions as ReturnType<typeof vi.fn>).mockReturnValue([
            {
                runId: 'decision-run',
                allowedActions: { resume: true },
                resumeRejectionReason: null,
                decision: {
                    reason: 'Choose the bounded interpretation before the run can continue.',
                    alternatives: [{ id: 'keep-tempo', label: 'Keep the current tempo', changesAuthority: false }],
                },
            },
        ]);
        (agentRunControls.resumeDecision as ReturnType<typeof vi.fn>).mockResolvedValue({
            status: 'rejected',
            reason: 'The pending decision is unavailable or already consumed.',
        });

        render(<ChatPanel />);

        fireEvent.click(screen.getByRole('button', { name: 'Select Keep the current tempo' }));

        expect(await screen.findByText('The pending decision is unavailable or already consumed.')).toBeInTheDocument();
        const status = screen.getByRole('status');
        expect(status).toHaveAttribute('aria-live', 'polite');
        expect(status).toHaveAttribute('aria-atomic', 'true');
        expect(status).toHaveFocus();
    });

    it('keeps unavailable decisions visible but disabled with their public rejection reason', () => {
        (agentRunControls.listDecisions as ReturnType<typeof vi.fn>).mockReturnValue([
            {
                runId: 'stale-run',
                allowedActions: { resume: false },
                resumeRejectionReason: 'The project revision changed while the decision was pending.',
                decision: {
                    reason: 'Choose a tempo before continuing.',
                    alternatives: [
                        {
                            id: 'keep tempo / primary!',
                            label: 'Keep the current tempo',
                            changesAuthority: false,
                        },
                    ],
                },
            },
        ]);

        render(<ChatPanel />);

        const choice = screen.getByRole('button', { name: 'Select Keep the current tempo' });
        expect(choice).toBeDisabled();
        expect(choice).toHaveAccessibleDescription(
            /Unavailable: The project revision changed while the decision was pending\./
        );
    });

    it('shows persisted pending-effect continuations as manual guidance after chat history is gone', () => {
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) =>
            store === agentRunStore
                ? {
                      schemaVersion: 1,
                      runs: [
                          {
                              runId: 'run-retry',
                              revisions: { created: null, planned: null, approved: null, committed: null },
                              pendingEffectContinuations: [
                                  {
                                      batchId: 'batch-retry',
                                      effects: [
                                          {
                                              commandId: 'command-retry',
                                              kind: 'runtime-graph',
                                              operation: 'setTrackGain',
                                              reason: 'The gain node rejected the update.',
                                              remediation: 'retry',
                                              state: 'pending',
                                          },
                                      ],
                                      recovery: 'reconcile-batch',
                                      lastError: null,
                                  },
                              ],
                          },
                          {
                              runId: 'run-repair',
                              revisions: { created: null, planned: null, approved: null, committed: null },
                              pendingEffectContinuations: [
                                  {
                                      batchId: 'batch-repair',
                                      effects: [
                                          {
                                              commandId: 'command-repair',
                                              kind: 'runtime-graph',
                                              operation: 'addDevice',
                                              reason: 'The audio graph is stale.',
                                              remediation: 'repair',
                                              state: 'pending',
                                          },
                                      ],
                                      recovery: 'reconcile-batch',
                                      lastError: 'The graph needs reconciliation.',
                                  },
                              ],
                          },
                          {
                              runId: 'run-reconcile',
                              revisions: { created: null, planned: null, approved: null, committed: null },
                              pendingEffectContinuations: [
                                  {
                                      batchId: 'batch-reconcile',
                                      effects: [
                                          {
                                              commandId: 'command-reconcile',
                                              kind: 'external-effect',
                                              operation: 'renderProjectSections',
                                              reason: 'The publication queue is unavailable.',
                                              remediation: 'reconcile',
                                              state: 'pending',
                                          },
                                      ],
                                      recovery: 'reconcile-batch',
                                      lastError: null,
                                  },
                              ],
                          },
                          {
                              runId: 'run-manual',
                              revisions: { created: null, planned: null, approved: null, committed: null },
                              pendingEffectContinuations: [
                                  {
                                      batchId: 'batch-manual',
                                      effects: [
                                          {
                                              commandId: 'command-manual',
                                              kind: 'external-effect',
                                              operation: 'publishRender',
                                              reason: 'The external system cannot prove an exact retry.',
                                              remediation: 'manual-repair',
                                              state: 'pending',
                                          },
                                      ],
                                      recovery: 'manual-repair',
                                      lastError: null,
                                  },
                              ],
                          },
                      ],
                      pendingEffectRecoveryLedger: [
                          {
                              runId: 'run-repair',
                              batchId: 'batch-repair',
                              checkpoint: 'durable',
                              effects: [
                                  {
                                      commandId: 'command-repair',
                                      kind: 'runtime-graph',
                                      operation: 'addDevice',
                                      reason: 'The durable recovery ledger owns this repair.',
                                      remediation: 'repair',
                                      state: 'pending',
                                  },
                              ],
                              recovery: 'reconcile-batch',
                              lastError: 'The durable graph repair is ready.',
                          },
                      ],
                  }
                : {
                      messages: [],
                      isGenerating: false,
                      chatMode: 'chat',
                      enableReasoning: false,
                  }
        );

        render(<ChatPanel />);

        expect(screen.queryByRole('button', { name: 'Reconcile pending effects' })).not.toBeInTheDocument();
        expect(recoverAgentRunPendingEffects).not.toHaveBeenCalled();
        expect(screen.getAllByText('Manual repair required')).toHaveLength(4);
        expect(screen.getAllByText(MISSING_EXACT_CHECKPOINT_RECOVERY_REASON)).toHaveLength(1);
        expect(screen.getByRole('list', { name: 'Pending effects for batch batch-manual' })).toHaveTextContent(
            'publishRender: The external system cannot prove an exact retry.'
        );
        expect(screen.getByRole('list', { name: 'Pending effects for batch batch-reconcile' })).toHaveTextContent(
            'renderProjectSections: The publication queue is unavailable.'
        );
        expect(screen.getAllByRole('list', { name: 'Pending effects for batch batch-repair' })).toHaveLength(1);
        expect(screen.getByRole('list', { name: 'Pending effects for batch batch-repair' })).toHaveTextContent(
            'addDevice: The durable recovery ledger owns this repair.'
        );
        expect(screen.getByText('The durable graph repair is ready.')).toBeInTheDocument();
    });

    it('renders the reconcile action for a render-only continuation bound to its source revision', () => {
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) =>
            store === agentRunStore
                ? {
                      schemaVersion: 1,
                      runs: [
                          {
                              runId: 'run-reconcile',
                              revisions: { created: null, planned: null, approved: null, committed: null },
                              pendingEffectContinuations: [
                                  {
                                      batchId: 'batch-reconcile',
                                      effects: [
                                          {
                                              commandId: 'command-reconcile',
                                              kind: 'external-effect',
                                              operation: 'renderProjectSections',
                                              reason: 'The publication queue is unavailable.',
                                              remediation: 'reconcile',
                                              state: 'pending',
                                          },
                                      ],
                                      sourceRevision: 'revision-bound',
                                      recovery: 'reconcile-batch',
                                      lastError: null,
                                  },
                              ],
                          },
                      ],
                      pendingEffectRecoveryLedger: [],
                  }
                : {
                      messages: [],
                      isGenerating: false,
                      chatMode: 'chat',
                      enableReasoning: false,
                  }
        );

        render(<ChatPanel />);

        const reconcileButton = screen.getByRole('button', { name: 'Reconcile pending effects' });
        expect(reconcileButton).toBeInTheDocument();
        expect(screen.queryByText('Manual repair required')).not.toBeInTheDocument();
        expect(
            screen.getByText('Reconcile every receipt-bound external effect without replaying project actions.')
        ).toBeInTheDocument();

        fireEvent.click(reconcileButton);

        expect(recoverAgentRunPendingEffects).toHaveBeenCalledTimes(1);
        expect(recoverAgentRunPendingEffects).toHaveBeenCalledWith({
            runId: 'run-reconcile',
            batchId: 'batch-reconcile',
        });
    });

    it('renders evicted-run recovery as manual guidance from the non-evictable ledger', () => {
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) =>
            store === agentRunStore
                ? {
                      schemaVersion: 1,
                      runs: [],
                      pendingEffectRecoveryLedger: [
                          {
                              runId: 'run-evicted',
                              batchId: 'batch-evicted',
                              checkpoint: 'durable',
                              effects: [
                                  {
                                      commandId: 'command-evicted',
                                      kind: 'runtime-graph',
                                      operation: 'loadExternalPlugin',
                                      reason: 'The native plugin host needs a graph rebuild.',
                                      remediation: 'repair',
                                      state: 'pending',
                                  },
                              ],
                              recovery: 'reconcile-batch',
                              lastError: null,
                          },
                      ],
                  }
                : {
                      messages: [],
                      isGenerating: false,
                      chatMode: 'chat',
                      enableReasoning: false,
                  }
        );

        render(<ChatPanel />);

        expect(
            screen.queryByText('Ask about music production, finding your way around, or your project.')
        ).not.toBeInTheDocument();
        expect(screen.getByRole('list', { name: 'Pending effects for batch batch-evicted' })).toHaveTextContent(
            'loadExternalPlugin: The native plugin host needs a graph rebuild.'
        );
        expect(screen.getByText('Manual repair required')).toBeInTheDocument();
        expect(screen.getByText(MISSING_EXACT_CHECKPOINT_RECOVERY_REASON)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Repair audio graph' })).not.toBeInTheDocument();
        expect(recoverAgentRunPendingEffects).not.toHaveBeenCalled();
    });

    it('surfaces retained prepared media when an evicted run requires manual repair', () => {
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) =>
            store === agentRunStore
                ? {
                      schemaVersion: 1,
                      runs: [],
                      preparedStemImportRecoveryLedger: [
                          {
                              schemaVersion: 1,
                              runId: 'run-evicted-stems',
                              batchId: 'batch-evicted-stems',
                              serializedCommandBatch: 'invalid retained batch',
                              resources: [
                                  {
                                      audioBufferId: 'buffer-evicted-stems',
                                      assetLeaseId: 'lease-evicted-stems',
                                  },
                              ],
                              status: 'manual-repair',
                              lastError: 'The retained command proof is invalid. Keep the staged media for inspection.',
                              manualRepairRequiredAt: 500,
                          },
                      ],
                  }
                : {
                      messages: [],
                      isGenerating: false,
                      chatMode: 'chat',
                      enableReasoning: false,
                  }
        );

        render(<ChatPanel />);

        expect(
            screen.queryByText('Ask about music production, finding your way around, or your project.')
        ).not.toBeInTheDocument();
        expect(screen.getByText('Prepared stem import requires manual repair')).toBeInTheDocument();
        expect(screen.getByText('Retained media: buffer-evicted-stems')).toBeInTheDocument();
        expect(screen.getByText(/retained command proof is invalid/i)).toBeInTheDocument();
    });

    it('renders the focused retained-review surface while preserving generic manual repair guidance', () => {
        const selectReview = vi.spyOn(retainedReviewProjection, 'selectRetainedSectionRenderManualReviews');
        selectReview.mockReturnValue([
            createRetainedReview({
                runId: 'run-render-review',
                batchId: 'batch-render-review',
                commandId: 'command-render-review',
                jobId: 'job-render-review',
                sectionName: 'Chorus',
                buffer: chorusBuffer,
            }),
        ]);
        (useStore as ReturnType<typeof vi.fn>).mockImplementation((store) =>
            store === agentRunStore
                ? {
                      schemaVersion: 1,
                      runs: [
                          {
                              runId: 'run-render-review',
                              revisions: { created: null, planned: null, approved: null, committed: null },
                              pendingEffectContinuations: [
                                  {
                                      batchId: 'batch-render-review',
                                      effects: [
                                          {
                                              commandId: 'command-render-review',
                                              kind: 'external-effect',
                                              operation: 'renderProjectSections',
                                              reason: 'The retained render must be reviewed.',
                                              remediation: 'manual-repair',
                                              state: 'pending',
                                          },
                                      ],
                                      recovery: 'manual-repair',
                                      lastError: null,
                                  },
                                  {
                                      batchId: 'batch-generic-repair',
                                      effects: [
                                          {
                                              commandId: 'command-publish',
                                              kind: 'external-effect',
                                              operation: 'publishRender',
                                              reason: 'Publication evidence must be inspected manually.',
                                              remediation: 'manual-repair',
                                              state: 'pending',
                                          },
                                      ],
                                      recovery: 'manual-repair',
                                      lastError: null,
                                  },
                              ],
                          },
                          {
                              runId: 'run-unrelated-review',
                              revisions: { created: null, planned: null, approved: null, committed: null },
                              pendingEffectContinuations: [
                                  {
                                      batchId: 'batch-other-run-repair',
                                      effects: [
                                          {
                                              commandId: 'command-other-run',
                                              kind: 'external-effect',
                                              operation: 'renderProjectSections',
                                              reason: 'Another run still requires manual repair.',
                                              remediation: 'manual-repair',
                                              state: 'pending',
                                          },
                                      ],
                                      recovery: 'manual-repair',
                                      lastError: null,
                                  },
                              ],
                          },
                      ],
                  }
                : chatState
        );

        render(<ChatPanel />);

        expect(screen.getByText('Retained section render requires review')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Play Chorus' })).toBeInTheDocument();
        expect(
            screen.queryByRole('list', { name: 'Pending effects for batch batch-render-review' })
        ).not.toBeInTheDocument();
        expect(screen.getByRole('list', { name: 'Pending effects for batch batch-generic-repair' })).toHaveTextContent(
            'publishRender: Publication evidence must be inspected manually.'
        );
        expect(
            screen.getByRole('list', { name: 'Pending effects for batch batch-other-run-repair' })
        ).toHaveTextContent('renderProjectSections: Another run still requires manual repair.');
        expect(screen.getAllByText('Manual repair required')).toHaveLength(2);
        selectReview.mockRestore();
    });

    it('announces retained-review outcomes and errors when no agent decision exists', async () => {
        const selectReview = vi.spyOn(retainedReviewProjection, 'selectRetainedSectionRenderManualReviews');
        selectReview.mockReturnValue([
            createRetainedReview({
                runId: 'run-render-review',
                batchId: 'batch-render-review',
                commandId: 'command-render-review',
                jobId: 'job-render-review',
                sectionName: 'Chorus',
                buffer: chorusBuffer,
            }),
        ]);

        render(<ChatPanel />);

        expect(agentRunControls.listDecisions).toHaveReturnedWith([]);
        expect(screen.queryByText('Agent decision required')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Export Chorus WAV' }));
        expect(await screen.findByRole('status')).toHaveTextContent('Exported the exact retained WAV.');
        expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
        expect(screen.getByRole('status')).toHaveAttribute('aria-atomic', 'true');

        retainedPreviewMocks.exportWav.mockRejectedValueOnce(new Error('The exact WAV encoder failed.'));
        fireEvent.click(screen.getByRole('button', { name: 'Export Chorus WAV' }));
        expect(await screen.findByRole('status')).toHaveTextContent('The exact WAV encoder failed.');
        selectReview.mockRestore();
    });

    it('stops and releases the active retained preview before another review card starts', () => {
        const selectReview = vi.spyOn(retainedReviewProjection, 'selectRetainedSectionRenderManualReviews');
        selectReview.mockReturnValue([
            createRetainedReview({
                runId: 'run-shared-review',
                batchId: 'batch-verse-review',
                commandId: 'command-verse-review',
                jobId: 'job-verse-review',
                sectionName: 'Verse',
                buffer: verseBuffer,
            }),
            createRetainedReview({
                runId: 'run-shared-review',
                batchId: 'batch-chorus-review',
                commandId: 'command-chorus-review',
                jobId: 'job-chorus-review',
                sectionName: 'Chorus',
                buffer: chorusBuffer,
            }),
        ]);

        render(<ChatPanel />);
        fireEvent.click(screen.getByRole('button', { name: 'Play Verse' }));
        fireEvent.click(screen.getByRole('button', { name: 'Play Chorus' }));

        expect(retainedPreviewMocks.stopVerse).toHaveBeenCalledOnce();
        expect(retainedPreviewMocks.release).toHaveBeenNthCalledWith(1, 'cached-verse');
        expect(retainedPreviewMocks.stopVerse.mock.invocationCallOrder[0]).toBeLessThan(
            retainedPreviewMocks.play.mock.invocationCallOrder[1]!
        );
        expect(retainedPreviewMocks.release.mock.invocationCallOrder[0]).toBeLessThan(
            retainedPreviewMocks.play.mock.invocationCallOrder[1]!
        );
        expect(screen.getByRole('button', { name: 'Play Verse' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'Stop Chorus' })).toHaveAttribute('aria-pressed', 'true');
        selectReview.mockRestore();
    });

    it('keeps the active preview when another review card has expired', () => {
        const selectReview = vi.spyOn(retainedReviewProjection, 'selectRetainedSectionRenderManualReviews');
        selectReview.mockReturnValue([
            createRetainedReview({
                runId: 'run-shared-review',
                batchId: 'batch-verse-review',
                commandId: 'command-verse-review',
                jobId: 'job-verse-review',
                sectionName: 'Verse',
                buffer: verseBuffer,
            }),
            createRetainedReview({
                runId: 'run-shared-review',
                batchId: 'batch-chorus-review',
                commandId: 'command-chorus-review',
                jobId: 'job-chorus-review',
                sectionName: 'Chorus',
                buffer: chorusBuffer,
            }),
        ]);
        retainedPreviewMocks.getExact.mockImplementation(({ job }: { job: { jobId: string } }) =>
            job.jobId === 'job-verse-review' ? { buffer: verseBuffer } : null
        );

        render(<ChatPanel />);
        fireEvent.click(screen.getByRole('button', { name: 'Play Verse' }));
        fireEvent.click(screen.getByRole('button', { name: 'Play Chorus' }));

        expect(retainedPreviewMocks.stopVerse).not.toHaveBeenCalled();
        expect(retainedPreviewMocks.release).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Stop Verse' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('status')).toHaveTextContent('Preview audio for Chorus is unavailable.');
        selectReview.mockRestore();
    });

    it.each(['expired', 'evicted'] as const)(
        'updates retained review availability immediately when its artifact is %s',
        (transition) => {
            const review = createRetainedReview({
                runId: 'run-live-review',
                batchId: 'batch-live-review',
                commandId: 'command-live-review',
                jobId: 'job-live-review',
                sectionName: 'Chorus',
                buffer: chorusBuffer,
            });
            const availableArtifact = review.jobs[0]?.availability === 'available' ? review.jobs[0].artifact : null;
            if (!availableArtifact) {
                throw new Error('Expected an available retained artifact fixture.');
            }
            const freshArtifact = { ...availableArtifact, renderedAt: Date.now() };
            const selectReview = vi.spyOn(retainedReviewProjection, 'selectRetainedSectionRenderManualReviews');
            selectReview.mockImplementation(() => {
                const artifact = agentSectionRenderArtifactStore.value?.artifacts[0];
                const available = artifact !== undefined && Date.now() - artifact.renderedAt < 60_000;
                return [
                    {
                        ...review,
                        jobs: available
                            ? review.jobs
                            : [
                                  {
                                      commandId: review.jobs[0]!.commandId,
                                      job: review.jobs[0]!.job,
                                      availability: 'unavailable' as const,
                                      reason: 'The exact retained render evidence is unavailable.',
                                      warnings: [] as const,
                                  },
                              ],
                    },
                ];
            });
            agentSectionRenderArtifactStore.set({ artifacts: [freshArtifact] });
            render(<ChatPanel />);
            expect(screen.getByRole('button', { name: 'Play Chorus' })).toBeEnabled();

            act(() => {
                agentSectionRenderArtifactStore.set({
                    artifacts: transition === 'expired' ? [{ ...freshArtifact, renderedAt: Date.now() - 60_001 }] : [],
                });
            });

            expect(screen.getByText('The exact retained render evidence is unavailable.')).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Play Chorus' })).not.toBeInTheDocument();
            selectReview.mockRestore();
        }
    );

    it('should have correct accessibility attributes', () => {
        render(<ChatPanel />);
        const panel = screen.getByRole('complementary', { name: 'Agent' });
        expect(within(panel).getByRole('heading', { name: 'Agent' })).toBeInTheDocument();
        expect(within(panel).getByRole('log')).toBeInTheDocument();
    });
});
