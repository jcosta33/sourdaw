import { type ReactElement } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandProjectRevisionPort,
    compileVersionedCommandBatchEnvelope,
    generateGroupId,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    parseVersionedCommandBatchEnvelope,
    resetActionReplayAuthority,
    serializeVersionedCommandEnvelope,
} from '#/modules/Command/useCases';
import {
    captureProjectIdentity,
    captureProjectRevision,
    createCrdtDoc,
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
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from '../../../../useCases/__tests__/aiWorkflowCommandPreflightFixture';
import { executeImmediatePromptCommand } from '../../../../useCases/agentRequestOrchestration/executeImmediatePromptCommand';
import { agentRunLifecycle } from '../../../../useCases/agentRunLifecycle';
import { ChatThread } from '../ChatThread';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    setTrackGain: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackSoloGate: vi.fn(),
    resolveToasterPadBinding: () => null,
}));

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: () => [],
}));

registerDeviceEnginePorts();

const notificationEventBus = {
    emit: vi.fn(() => Promise.resolve()),
    on: vi.fn(() => () => undefined),
};

const retainedPreviewCoordinator = {
    stopOther: () => undefined,
    register: () => undefined,
    release: () => undefined,
};

const turnDownKeys: AppAction = {
    type: 'setTrackGain',
    payload: { trackId: 'track-keys', gain: 10 ** (-4.2 / 20), expectedGain: 1 },
};

let requestCount = 0;

function ThreadHarness(): ReactElement {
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

/** Sends one request through the direct apply route, from the real command batch to the settled message. */
async function applyInChat(actions: readonly AppAction[], unplannedChordNotice: string | null = null) {
    requestCount += 1;
    const runId = `run-${requestCount}`;
    const assistantMessageId = `assistant-${requestCount}`;
    const prompt = `Request ${requestCount}`;

    flushAutomergeStorageWrites();
    const projectRevision = captureProjectRevision();
    chatStore.set({
        messages: [
            ...(chatStore.value?.messages ?? []),
            { id: `user-${requestCount}`, role: 'user', content: prompt, timestamp: 0 },
            {
                id: assistantMessageId,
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

    agentRunLifecycle.create({ runId, request: prompt, mode: 'apply', createdRevision: projectRevision });
    agentRunLifecycle.transitionPhase({ runId, phase: 'planning' });
    const commandBatch = compileVersionedCommandBatchEnvelope({
        runId,
        batchId: `batch-${requestCount}`,
        projectId: captureProjectIdentity(),
        baseRevision: projectRevision,
        intent: prompt,
        commands: actions.map((action) =>
            serializeVersionedCommandEnvelope(
                migrateLegacyAppActionToVersionedCommandEnvelope({
                    action,
                    expectedEffect: action.type,
                    normalizedProjectRevision: projectRevision,
                })
            )
        ),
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
        group: generateGroupId(prompt),
        unplannedChordNotice,
        commandBatch,
        parsedCommandBatch,
        onExecutionSettlementWarning: vi.fn(),
    });
    flushAutomergeStorageWrites();
    return chatStore.value?.messages.find((message) => message.id === assistantMessageId);
}

function readTrack(trackId: string) {
    return trackStore.value?.tracks.find((track) => track.id === trackId);
}

function lastEntryLabel(): string {
    return undoHistoryStore.value?.past.at(-1)?.label ?? '';
}

/** A gain change whose follow-up after the commit fails, which settles as committed with a warning. */
function failGainFollowUp(): void {
    const handlers = getArrangementHandlers();
    const failFollowUp = () => Promise.reject(new Error('Meter follow-up unavailable'));
    clearHandlerRegistry();
    registerHandlerMap({
        ...handlers,
        setTrackGain: {
            ...handlers.setTrackGain,
            execute: (action, context) => {
                const result = handlers.setTrackGain.execute(action, context);
                if (result instanceof Promise || result?.status !== 'written') {
                    return result;
                }
                return { ...result, afterCommit: failFollowUp, afterAmbiguousCommit: failFollowUp };
            },
        },
    });
}

describe('chat change line', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillCommandRegisteredPorts();
        commandProjectRevisionPort.setProvider(captureProjectRevision);
        configureAiWorkflowCommandPreflightFixture();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('chat change line test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        clearAiHistory();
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
    });

    afterEach(() => {
        setNotificationEventBus({ emit: () => Promise.resolve(), on: () => () => undefined });
        clearUndoHistory();
        resetAiWorkflowCommandPreflightFixture();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clearAiHistory();
        agentRunLifecycle.clear();
        chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        transportStore.set(structuredClone(defaultTransportState));
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('says an applied change in place of the plain report, with its Undo', async () => {
        const message = await applyInChat([turnDownKeys]);
        const { container } = render(<ThreadHarness />);

        const line = screen.getByRole('group', { name: 'Change applied' });
        expect(within(line).getByText('Applied')).toBeInTheDocument();
        expect(within(line).getByText('Keys, Volume −4.2 dB')).toBeInTheDocument();
        expect(within(line).getByRole('button', { name: 'Undo Keys, Volume −4.2 dB' })).toBeInTheDocument();
        expect(message?.plainApplyReport).toBe(message?.content);
        expect(screen.queryByText(/Executed:/)).not.toBeInTheDocument();
        expect(container.textContent).not.toContain('track-');
    });

    it.each<[string, AppAction, string]>([
        [
            'a pan to the left',
            { type: 'setTrackPan', payload: { trackId: 'track-keys', pan: -12, expectedPan: 0 } },
            'Keys, Pan L12',
        ],
        [
            'a pan to the right',
            { type: 'setTrackPan', payload: { trackId: 'track-keys', pan: 3, expectedPan: 0 } },
            'Keys, Pan R3',
        ],
        [
            'a pan to the centre',
            { type: 'setTrackPan', payload: { trackId: 'track-lead', pan: 0, expectedPan: 20 } },
            'Lead, Pan C',
        ],
        [
            'a mute',
            { type: 'muteTrack', payload: { trackId: 'track-bass', muted: true, expectedMuted: false } },
            'Bass, Muted',
        ],
        [
            'an unmute',
            { type: 'muteTrack', payload: { trackId: 'track-drums', muted: false, expectedMuted: true } },
            'Drums, Unmuted',
        ],
        [
            'a solo',
            { type: 'soloTrack', payload: { trackId: 'track-bass', soloed: true, expectedSoloed: false } },
            'Bass, Soloed',
        ],
        [
            'a solo released',
            { type: 'soloTrack', payload: { trackId: 'track-drums', soloed: false, expectedSoloed: true } },
            'Drums, Solo off',
        ],
    ])('names %s by its track and value', async (_form, action, summary) => {
        await applyInChat([action]);
        render(<ThreadHarness />);

        expect(screen.getByRole('button', { name: `Undo ${summary}` })).toBeInTheDocument();
    });

    it('names another change to a track by the track and the history label', async () => {
        await applyInChat([{ type: 'renameTrack', payload: { trackId: 'track-bass', name: 'Sub' } }]);
        render(<ThreadHarness />);

        expect(screen.getByRole('button', { name: `Undo Sub, ${lastEntryLabel()}` })).toBeInTheDocument();
    });

    it('names a change to no track by its history label', async () => {
        await applyInChat([{ type: 'setTempo', payload: { bpm: 128 } }]);
        render(<ThreadHarness />);

        expect(screen.getByRole('button', { name: `Undo ${lastEntryLabel()}` })).toBeInTheDocument();
    });

    it('counts several changes and lists the first six', async () => {
        await applyInChat([
            turnDownKeys,
            { type: 'setTrackPan', payload: { trackId: 'track-keys', pan: -12, expectedPan: 0 } },
            { type: 'muteTrack', payload: { trackId: 'track-bass', muted: true, expectedMuted: false } },
            { type: 'soloTrack', payload: { trackId: 'track-bass', soloed: true, expectedSoloed: false } },
            { type: 'muteTrack', payload: { trackId: 'track-drums', muted: false, expectedMuted: true } },
            { type: 'soloTrack', payload: { trackId: 'track-drums', soloed: false, expectedSoloed: true } },
            { type: 'setTrackPan', payload: { trackId: 'track-lead', pan: 0, expectedPan: 20 } },
        ]);
        render(<ThreadHarness />);

        const line = screen.getByRole('group', { name: 'Change applied' });
        const listed = within(line).getAllByRole('listitem');
        expect(within(line).getByText('7 changes')).toBeInTheDocument();
        expect(listed.map((item) => item.textContent)).toEqual([
            'Keys, Volume −4.2 dB',
            'Keys, Pan L12',
            'Bass, Muted',
            'Bass, Soloed',
            'Drums, Unmuted',
            'Drums, Solo off',
            '1 more',
        ]);
    });

    it('takes the change back once, and the line turns to Undone and keeps the focus', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);
        const undoKey = screen.getByRole('button', { name: 'Undo Keys, Volume −4.2 dB' });
        notificationEventBus.emit.mockClear();

        undoKey.focus();
        fireEvent.click(undoKey);
        fireEvent.click(undoKey);

        expect(await screen.findByText('Undone, your song is as it was')).toBeInTheDocument();
        expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Change undone' }));
        expect(readTrack('track-keys')?.gain).toBe(1);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(notificationEventBus.emit).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
        expect(screen.queryByText(/Keys, Volume/)).not.toBeInTheDocument();
        const request = screen.getByText('Request 1').closest('[class*="flex-col"]');
        expect(request?.nextElementSibling).toHaveAttribute('data-change-state', 'undone');
    });

    it('keeps the report and offers no Undo once the history no longer lists the change', async () => {
        await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        act(() => clearUndoHistory());

        const line = screen.getByRole('group', { name: 'Change no longer listed' });
        expect(within(line).getByText('No longer in the undo history.')).toBeInTheDocument();
        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
    });

    it('keeps a warning under the line and does not mark the reply Failed', async () => {
        failGainFollowUp();
        const message = await applyInChat([turnDownKeys]);
        render(<ThreadHarness />);

        expect(message?.error).toContain('Meter follow-up unavailable');
        expect(screen.getByRole('group', { name: 'Change applied' })).toBeInTheDocument();
        expect(screen.getByText(/Meter follow-up unavailable/)).toBeInTheDocument();
        expect(screen.queryByText('Failed')).not.toBeInTheDocument();
    });

    it('keeps a chord notice under the line', async () => {
        await applyInChat([turnDownKeys], 'The chord track was left as it was.');
        render(<ThreadHarness />);

        expect(screen.getByRole('group', { name: 'Change applied' })).toBeInTheDocument();
        expect(screen.getByText('The chord track was left as it was.')).toBeInTheDocument();
    });

    it('draws no line for a reply that only drove the transport', async () => {
        const transport = getTransportHandlers();
        clearHandlerRegistry();
        registerHandlerMap({ setPlayback: { ...transport.setPlayback, execute: () => undefined } });

        await applyInChat([{ type: 'setPlayback', payload: { playing: true } }]);
        render(<ThreadHarness />);

        expect(screen.getByText(/Executed:/)).toBeInTheDocument();
        expect(screen.queryByRole('group', { name: /^Change/ })).not.toBeInTheDocument();
    });
});
