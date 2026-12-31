import { useState } from 'react';

import { fireEvent, render, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { ChatPanel } from '#/modules/AiRuntime/presentations/views';
import { agentRunStore, pendingActionConfirmationStore } from '#/modules/AiRuntime/stores';
import {
    configureCloudProvider,
    getPendingGainAutomationPreviewSource,
    removeCloudProvider,
    setAiBackendPreference,
} from '#/modules/AiRuntime/useCases';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    addTrack,
    getArrangementHandlers,
    resetArrangementStoresForProject,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandBatchPreflightPort,
    commandProjectRevisionPort,
    configureCommandBatchIdempotency,
    executeAppAction,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import {
    captureProjectIdentity,
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    removeCrdtDoc,
    registerCrdtStorageRuntime,
    projectRevisionMatchesLiveIgnoringSaveWrites,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { AgentWorkspace } from '../AgentWorkspace';
import { PromptBar } from '../PromptBar';

registerDeviceEnginePorts();

const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');

const prompt = 'Scale the Review track gain automation by 2.';
const lane: AutomationLane = {
    id: 'review-gain',
    trackId: 'review-track',
    parameterId: 'gain',
    parameterName: 'Gain',
    points: [
        { id: 'quiet', beat: 0, value: 0.2, curve: 'linear', tension: 0 },
        { id: 'loud', beat: 8, value: 0.4, curve: 'linear', tension: 0 },
    ],
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: 0,
    maxValue: 1,
};

type Route = 'chat' | 'prompt-bar';

function Surface({ route }: { route: Route }) {
    const [request, setRequest] = useState<{ runId: string } | null>(null);
    if (route === 'chat') {
        return <ChatPanel />;
    }
    return (
        <>
            <PromptBar onReviewRun={(runId) => setRequest({ runId })} />
            <AgentWorkspace requestedRun={request} />
        </>
    );
}

async function submit(route: Route) {
    if (route === 'chat') {
        fireEvent.change(screen.getByRole('combobox', { name: 'Agent execution mode' }), {
            target: { value: 'apply' },
        });
        fireEvent.change(screen.getByRole('textbox', { name: 'Chat message input' }), {
            target: { value: prompt },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
        return;
    }
    const input = screen.getByRole('combobox', { name: 'Prompt command input' });
    fireEvent.change(input, { target: { value: prompt } });
    const form = input.closest('form');
    if (form === null) {
        throw new Error('Prompt Bar form is missing.');
    }
    fireEvent.submit(form);
    fireEvent.click(await screen.findByRole('button', { name: 'Review in Agent' }));
}

function projectState() {
    flushAutomergeStorageWrites();
    return {
        identity: captureProjectIdentity(),
        revision: captureProjectRevision(),
        document: JSON.stringify(getCrdtDoc('root')),
        tracks: JSON.stringify(trackStore.value),
        automation: JSON.stringify(automationStore.value),
        history: JSON.stringify(undoHistoryStore.value),
    };
}

function proposalResponse(discover: boolean) {
    const proposal = {
        commands: [{ name: 'scaleAutomation', arguments: { laneId: lane.id, factor: 2 } }],
        plan: {
            semantic: { classification: 'simple', uncertainty: [] },
            objective: prompt,
            constraints: [],
            scope: {
                targetIds: [lane.id, lane.trackId],
                targetRanges: [],
                protectedTargetIds: [],
                protectedRanges: [],
            },
            capabilityIds: ['scaleAutomation'],
            assetIds: [],
            alternatives: [],
            validationStrategy: ['Inspect gain preview.'],
            stoppingConditions: ['One proposal.'],
        },
    };
    let tool = { name: 'command_batch_propose', arguments: JSON.stringify(proposal) };
    if (discover) {
        tool = {
            name: 'agent_catalog_discover',
            arguments: JSON.stringify({ category: 'command', names: ['scaleAutomation'] }),
        };
    }
    const response = new Response(
        JSON.stringify({
            choices: [
                {
                    index: 0,
                    message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [{ id: crypto.randomUUID(), type: 'function', function: tool }],
                    },
                    finish_reason: 'tool_calls',
                },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
    return { tool, response };
}

describe('gain automation cancellation parity', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
        fillCommandRegisteredPorts();
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: { request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()) },
        });
        agentRunStore.set({ schemaVersion: 1, runs: [] });
        pendingActionConfirmationStore.set({ confirmations: [] });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('gain cancellation parity');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        resetArrangementStoresForProject();
        setArrangementEventBus({ emit: async () => undefined });
        expect(addTrack({ id: lane.trackId, name: 'Review track', kind: 'audio' })).not.toBeNull();
        expect(addTrack({ id: 'history-control', name: 'History original', kind: 'audio' })).not.toBeNull();
        automationStore.set({ lanes: [structuredClone(lane)] });
        flushAutomergeStorageWrites();
        resetActionReplayAuthority();
        clearUndoHistory();
        configureCommandBatchIdempotency({ canExecute: () => true });
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getAutomationHandlers());
        commandProjectRevisionPort.setProvider(captureProjectRevision);
        commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites(projectRevisionMatchesLiveIgnoringSaveWrites);
        commandBatchPreflightPort.setProvider(() => ({
            projectId: captureProjectIdentity(),
            targetFingerprints: { 'review-track': 'review-track', 'review-gain': 'review-gain' },
            availableAssetHashes: [],
            availableAudioBufferIds: [],
            lockedRanges: [],
            projectInvariantsValid: true,
            audioGraphValid: true,
        }));
        await executeAppAction({
            type: 'renameTrack',
            payload: { trackId: 'history-control', name: 'History first', expectedName: 'History original' },
        });
        await executeAppAction({
            type: 'renameTrack',
            payload: { trackId: 'history-control', name: 'History second', expectedName: 'History first' },
        });
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        expect(await undo()).toEqual({ headConsumed: true });
        expect(trackStore.value?.tracks.find((track) => track.id === 'history-control')?.name).toBe('History first');
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        flushAutomergeStorageWrites();

        let providerTurn = 0;
        vi.stubGlobal(
            'fetch',
            vi.fn<typeof fetch>(async (url, init) => {
                expect(url).toBe('http://127.0.0.1:4444/v1/chat/completions');
                expect(init?.method).toBe('POST');
                if (typeof init?.body !== 'string') {
                    throw new TypeError('Expected a JSON tool request.');
                }
                const request: unknown = JSON.parse(init.body);
                providerTurn += 1;
                const { tool, response } = proposalResponse(providerTurn % 2 === 1);
                expect(request).toMatchObject({
                    model: 'gain-cancel-fixture',
                    stream: false,
                    tools: expect.arrayContaining([
                        expect.objectContaining({ function: expect.objectContaining({ name: tool.name }) }),
                    ]),
                });
                return response;
            })
        );
        await configureCloudProvider({
            provider: 'openai-compatible',
            model: 'gain-cancel-fixture',
            baseUrl: 'http://127.0.0.1:4444/v1',
            authentication: 'none',
            apiKey: '',
        });
        setAiBackendPreference('cloud');
    });

    afterEach(async () => {
        cleanup();
        await removeCloudProvider();
        setAiBackendPreference('auto');
        vi.restoreAllMocks();
        if (scrollIntoViewDescriptor === undefined) {
            Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
        } else {
            Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
        }
        vi.unstubAllGlobals();
        clearHandlerRegistry();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        resetArrangementStoresForProject();
        automationStore.set({ lanes: [] });
        clearUndoHistory();
    });

    it.each(['chat', 'prompt-bar'] as const)(
        'cancels the %s gain proposal without changing the project and admits another',
        async (route) => {
            render(<Surface route={route} />);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(undoHistoryStore.value?.future).toHaveLength(1);
            const original = projectState();
            const source = getPendingGainAutomationPreviewSource();
            expect(source.value).toBeNull();
            await submit(route);
            await waitFor(() => expect(source.value).not.toBeNull());
            const preview = source.value;
            if (preview === null) {
                throw new Error('Expected the approval-bound gain preview.');
            }
            const confirmationId = preview.confirmationId;
            const points = [
                { ...lane.points[0], value: 0.4 },
                { ...lane.points[1], value: 0.8 },
            ];
            expect(preview).toMatchObject({ confirmationId, laneId: lane.id, trackId: lane.trackId, points });
            expect(projectState()).toEqual(original);
            const cancelName = route === 'chat' ? 'Cancel pending actions' : 'Cancel agent actions';
            fireEvent.click(screen.getByRole('button', { name: cancelName }));
            await waitFor(() => expect(source.value).toBeNull());
            const cancelled = pendingActionConfirmationStore.value?.confirmations.find(
                (entry) => entry.id === confirmationId
            );
            expect(cancelled?.status).toBe('cancelled');
            expect(screen.queryByRole('button', { name: cancelName })).not.toBeInTheDocument();
            expect(projectState()).toEqual(original);

            await submit(route);
            await waitFor(() => expect(source.value).not.toBeNull());
            const fresh = source.value;
            if (fresh === null) {
                throw new Error('Expected a fresh gain proposal after cancellation.');
            }
            expect(fresh.confirmationId).not.toBe(confirmationId);
            expect(fresh).toMatchObject({ laneId: lane.id, points });
            expect(screen.getByRole('button', { name: cancelName })).toBeInTheDocument();
            expect(projectState()).toEqual(original);
        }
    );
});
