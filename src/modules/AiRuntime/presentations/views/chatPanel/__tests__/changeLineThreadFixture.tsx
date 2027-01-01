import { type ReactElement } from 'react';

import { vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    generateGroupId,
    parseVersionedCommandBatchEnvelope,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    captureProjectIdentity,
    captureProjectRevision,
    clearActionHistory,
    createCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { clearAiHistory } from '../../../../stores/aiActionHistoryStore';
import { chatStore } from '../../../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    proposePendingActionConfirmation,
} from '../../../../stores/pendingActionConfirmationStore';
import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from '../../../../useCases/__tests__/aiWorkflowCommandPreflightFixture';
import { configuredLiteralMetricState } from '../../../../useCases/__tests__/metricGoalWorkflowFixture';
import { executeImmediatePromptCommand } from '../../../../useCases/agentRequestOrchestration/executeImmediatePromptCommand';
import { agentRunLifecycle } from '../../../../useCases/agentRunLifecycle';
import { compileAgentRiskApproval } from '../../../../useCases/compileAgentRiskApproval';
import { compilePlannedActionCommandBatch } from '../../../../useCases/compilePlannedActionCommandBatch';
import { confirmPendingChatActions } from '../../../../useCases/confirmPendingChatActions';
import { getProjectContext } from '../../../../useCases/getProjectContext';
import { initDiscardedUndoTracking } from '../../../../useCases/initDiscardedUndoTracking';
import { ChatThread } from '../ChatThread';

registerDeviceEnginePorts();
registerSupportingServicePorts();

export const notificationEventBus = {
    emit: vi.fn(() => Promise.resolve()),
    on: vi.fn(() => () => undefined),
};

const retainedPreviewCoordinator = {
    stopOther: () => undefined,
    register: () => undefined,
    release: () => undefined,
};

export const turnDownKeys: AppAction = {
    type: 'setTrackGain',
    payload: { trackId: 'track-keys', gain: 10 ** (-4.2 / 20), expectedGain: 1 },
};

export const muteBass: AppAction = {
    type: 'muteTrack',
    payload: { trackId: 'track-bass', muted: true, expectedMuted: false },
};

let requestCount = 0;
let stopDiscardedUndoTracking = (): void => undefined;

/** A project of four tracks with the real command, history and document route behind the thread. */
export function setUpChangeLineThread(): void {
    vi.clearAllMocks();
    configureAiWorkflowCommandPreflightFixture();
    // Filled last: the preflight setup installs a history port that records nothing.
    setActionHistoryMetadataPort({
        record: recordActionHistoryEntry,
        recordBatch: recordActionHistoryEntries,
        markReverted: markActionHistoryEntryReverted,
        clear: clearActionHistory,
    });
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('chat change line test');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    registerHandlerMap(getTransportHandlers());
    clearUndoHistory();
    clearActionHistory();
    resetActionReplayAuthority();
    clearAiHistory();
    clearPendingActionConfirmations();
    agentRunLifecycle.clear();
    setArrangementEventBus({ emit: () => Promise.resolve() });
    setNotificationEventBus(notificationEventBus);
    macroStore.set({ macros: [], recording: false, currentRecording: [] });
    trackStore.set({
        tracks: [
            { ...createTrack({ id: 'track-keys', name: 'Keys', kind: 'audio' }), gain: 1 },
            createTrack({ id: 'track-bass', name: 'Bass', kind: 'audio' }),
            { ...createTrack({ id: 'track-drums', name: 'Drums', kind: 'audio' }), muted: true, soloed: true },
            { ...createTrack({ id: 'track-lead', name: 'Lead', kind: 'audio' }), pan: 20 },
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    automationStore.set({ lanes: [] });
    transportStore.set(structuredClone(defaultTransportState));
    flushAutomergeStorageWrites();
    requestCount = 0;
    stopDiscardedUndoTracking = initDiscardedUndoTracking();
}

export function tearDownChangeLineThread(): void {
    stopDiscardedUndoTracking();
    setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
    clearUndoHistory();
    clearActionHistory();
    resetAiWorkflowCommandPreflightFixture();
    resetActionReplayAuthority();
    clearHandlerRegistry();
    clearAiHistory();
    clearPendingActionConfirmations();
    agentRunLifecycle.clear();
    chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    automationStore.set({ lanes: [] });
    transportStore.set(structuredClone(defaultTransportState));
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
}

export function ThreadHarness(): ReactElement {
    const chatState = useStore(chatStore);
    return (
        <ChatThread
            chatState={chatState}
            pendingEffectContinuations={[]}
            preparedStemManualRepairs={[]}
            retainedSectionRenderManualReviews={[]}
            handleConfirmPendingActions={vi.fn()}
            handleCancelPendingActions={vi.fn()}
            handleProposeSuggestion={vi.fn()}
            handleStopRun={vi.fn()}
            handleRecoverPendingEffects={vi.fn()}
            setRetainedReviewStatusMessage={vi.fn()}
            retainedPreviewCoordinator={retainedPreviewCoordinator}
            messagesEndRef={{ current: null }}
        />
    );
}

function compileBatch(input: {
    runId: string;
    group: { groupId: string; groupLabel: string };
    prompt: string;
    projectRevision: string;
    actions: readonly AppAction[];
    autoCommitApproval?: () => { status: 'valid' };
}) {
    const { commandBatch } = compilePlannedActionCommandBatch({
        actions: input.actions,
        actionLabels: input.actions.map((action) => action.type),
        autoCommit: input.autoCommitApproval !== undefined,
        autoCommitApproval: input.autoCommitApproval,
        context: getProjectContext(),
        group: input.group,
        intent: input.prompt,
        projectRevision: input.projectRevision,
        runId: input.runId,
    });
    return commandBatch;
}

/** Puts one request and its still empty reply at the end of the thread. */
function askInChat(requestId: string, replyId: string, prompt: string): void {
    const earlier = chatStore.value?.messages ?? [];

    chatStore.set({
        messages: [
            ...earlier,
            { id: requestId, role: 'user', content: prompt, timestamp: 0 },
            {
                id: replyId,
                role: 'assistant',
                content: '',
                timestamp: 0,
                isCommandAction: true,
                projectId: captureProjectIdentity(),
            },
        ],
        isGenerating: false,
        enableReasoning: true,
        chatMode: 'prompt',
    });
}

function readMessage(messageId: string) {
    return chatStore.value?.messages.find((message) => message.id === messageId);
}

/** Sends one request through the direct apply route, from the real command batch to the settled message. */
export async function applyInChat(actions: readonly AppAction[], unplannedChordNotice: string | null = null) {
    requestCount += 1;
    const runId = `run-${requestCount}`;
    const assistantMessageId = `assistant-${requestCount}`;
    const prompt = `Request ${requestCount}`;
    const group = generateGroupId(prompt);

    flushAutomergeStorageWrites();
    const projectRevision = captureProjectRevision();
    askInChat(`user-${requestCount}`, assistantMessageId, prompt);

    agentRunLifecycle.create({ runId, request: prompt, mode: 'apply', createdRevision: projectRevision });
    agentRunLifecycle.transitionPhase({ runId, phase: 'planning' });
    const commandBatch = compileBatch({
        runId,
        group,
        prompt,
        projectRevision,
        actions,
        autoCommitApproval: () => ({ status: 'valid' }),
    });
    const parsedCommandBatch = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsedCommandBatch.status === 'invalid') {
        throw new TypeError(parsedCommandBatch.reason);
    }
    agentRunLifecycle.recordBatch({
        runId,
        batch: {
            batchId: parsedCommandBatch.envelope.batchId,
            commandIds: parsedCommandBatch.envelope.commands.map((command) => command.commandId),
            status: 'planned',
            receiptIdentity: null,
        },
    });

    await executeImmediatePromptCommand({
        runId,
        prompt,
        actions,
        assistantMessageId,
        abortController: new AbortController(),
        projectRevision,
        executionMode: undefined,
        group,
        unplannedChordNotice,
        commandBatch,
        parsedCommandBatch,
        onExecutionSettlementWarning: vi.fn(),
    });
    flushAutomergeStorageWrites();
    return readMessage(assistantMessageId);
}

/** Sends one request through the confirmed route: a proposal waiting on its card, then Confirm. */
export async function confirmInChat(action: AppAction) {
    const runId = 'run-confirmed';
    const batchId = 'batch-confirmed';
    const prompt = 'Turn the keys down';

    flushAutomergeStorageWrites();
    const projectRevision = captureProjectRevision();
    askInChat('user-confirmed', 'assistant-confirmed', prompt);

    const commandBatch = compileBatch({
        runId,
        group: { groupId: batchId, groupLabel: prompt },
        prompt,
        projectRevision,
        actions: [action],
    });
    const metricGoalState = configuredLiteralMetricState(commandBatch);
    agentRunLifecycle.create({ runId, request: prompt, mode: 'macro', createdRevision: projectRevision });
    agentRunLifecycle.transitionPhase({ runId, phase: 'planning' });
    agentRunLifecycle.transitionPhase({ runId, phase: 'waiting-for-approval' });
    proposePendingActionConfirmation({
        id: 'confirmation-1',
        runId,
        prompt,
        assistantMessageId: 'assistant-confirmed',
        actions: [action],
        actionLabels: ['Turn Keys down'],
        commandBatch,
        agentApproval: compileAgentRiskApproval({ commandBatch, metricGoalState }),
        metricGoalState,
        executionMode: 'atomic',
        groupId: batchId,
        groupLabel: prompt,
        projectRevision,
    });

    const result = await confirmPendingChatActions({ confirmationId: 'confirmation-1' });
    flushAutomergeStorageWrites();
    return { result, message: readMessage('assistant-confirmed') };
}

export function readTrack(trackId: string) {
    return trackStore.value?.tracks.find((track) => track.id === trackId);
}
