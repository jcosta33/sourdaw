import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { captureAgentProjectInspectionState } from '#/app/captureCommandBatchPreflightState';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { agentRunStore, pendingActionConfirmationStore } from '#/modules/AiRuntime/stores';
import {
    cancelPendingChatActions,
    configureCloudProvider,
    confirmPendingChatActions,
    getAgentApprovalView,
    removeCloudProvider,
    setAiBackendPreference,
    submitAdmittedPromptRequest,
} from '#/modules/AiRuntime/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    captureCommandTargetFingerprints,
    clearUndoHistory,
    commandBatchPreflightPort,
    commandBatchPreviewPort,
    commandProjectDivergencePort,
    commandProjectRevisionPort,
    configureCommandBatchIdempotency,
    resetActionReplayAuthority,
} from '#/modules/Command/useCases';
import {
    agentProjectInspectionPort,
    captureProjectIdentity,
    captureProjectRevision,
    createCommandPreviewWorkspace,
    createCrdtDoc,
    getCrdtDoc,
    inspectAgentProjectDivergence,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    settledProjectRevisionMatchesLiveIgnoringSaveWrites,
} from '#/modules/CrdtDocument/useCases';
import { setWorkspaceEventBus } from '#/modules/WorkspaceShell/useCases';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type TimelineRenderModel } from '../../../models/TimelineRenderModel';
import { defaultTimelineEditingState, timelineEditingStore } from '../../../stores/timelineEditingStore';
import { timelineViewStore } from '../../../stores/timelineViewStore';
import { trackStore } from '../../../stores/trackStore';
import { setWarpState } from '../../../stores/warpStates';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { resetArrangementStoresForProject } from '../../../useCases/resetArrangementStoresForProject';
import { TimelineSurface } from '../TimelineSurface';

const drawing = vi.hoisted(() => ({ render: vi.fn<(model: TimelineRenderModel) => void>() }));

vi.mock('../../renderers/createTimelineRenderer', () => ({
    createTimelineRenderer: async () => ({
        backend: 'canvas2d',
        render: drawing.render,
        resize: () => undefined,
        dispose: () => undefined,
    }),
}));

registerDeviceEnginePorts();

const audioBufferId = 'buffer-1';
const source = ClipDummy.create({ id: 'source-audio', trackId: 'audio-track', name: 'Source audio', audioBufferId });
const destinationTrackId = 'destination-audio';
const prompt = 'Duplicate Source audio on Destination audio at beat 8.';
const endpoint = 'http://127.0.0.1:4444/v1';
const model = 'audio-duplicate-fixture';

function readProject() {
    flushAutomergeStorageWrites();
    return structuredClone({
        document: JSON.stringify(getCrdtDoc('root')),
        tracks: trackStore.value,
        undo: undoHistoryStore.value,
    });
}

function drawnClips() {
    const latest = drawing.render.mock.calls.at(-1)?.[0];
    return latest?.tracks.find((track) => track.id === destinationTrackId)?.clips ?? [];
}

async function expectPendingGhost() {
    await waitFor(() => {
        expect(drawnClips().filter((clip) => clip.isGhost)).toEqual([
            expect.objectContaining({
                type: 'audio',
                startBeat: 8,
                endBeat: 12,
                audioBufferId: source.audioBufferId,
                isGhost: true,
            }),
        ]);
    });
}

async function propose() {
    let result: Awaited<ReturnType<typeof submitAdmittedPromptRequest>> | undefined;
    await act(async () => {
        result = await submitAdmittedPromptRequest({ prompt, source: 'prompt-bar', requiresConfirmation: true });
    });
    expect(result?.status).toBe('awaiting-approval');
    if (result?.status !== 'awaiting-approval') {
        throw new Error('The admitted hosted request did not reach ordinary confirmation.');
    }
    expect(getAgentApprovalView({ confirmationId: result.confirmationId })?.canConfirm).toBe(true);
    return result.confirmationId;
}

beforeEach(async () => {
    vi.clearAllMocks();
    fillAudioEngineToken();
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    vi.stubGlobal('navigator', {
        ...navigator,
        locks: { request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()) },
    });
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        }
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 300));
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('pending audio duplicate fixture');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    resetArrangementStoresForProject();
    trackStore.set({
        tracks: [
            TrackDummy.create({ id: source.trackId, name: 'Audio track', clips: [source] }),
            TrackDummy.create({
                id: destinationTrackId,
                name: 'Destination audio',
                activeAlternativeId: 'destination-alternative',
                alternatives: [{ id: 'destination-alternative', name: 'Destination', clips: [] }],
            }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    timelineEditingStore.set(defaultTimelineEditingState);
    timelineViewStore.set({
        scrollX: 0,
        scrollY: 0,
        pixelsPerBeat: 20,
        autoScrollEnabled: false,
        viewportWidth: 800,
        viewportHeight: 300,
    });
    flushAutomergeStorageWrites();
    clearUndoHistory();
    resetActionReplayAuthority();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    setArrangementEventBus({ emit: async () => undefined });
    setWorkspaceEventBus(createEventBus<Record<string, never>>());
    agentRunStore.set({ schemaVersion: 1, runs: [] });
    pendingActionConfirmationStore.set({ confirmations: [] });
    configureCommandBatchIdempotency({ canExecute: () => true });
    commandProjectRevisionPort.setProvider(captureProjectRevision);
    commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites(settledProjectRevisionMatchesLiveIgnoringSaveWrites);
    commandBatchPreflightPort.setProvider(({ projectDocument, targetIds }) => ({
        projectId: captureProjectIdentity(),
        targetFingerprints: captureCommandTargetFingerprints({
            document: projectDocument ?? getCrdtDoc('root'),
            targetIds,
        }),
        availableAssetHashes: [],
        availableAudioBufferIds: [audioBufferId],
        lockedRanges: [],
        projectInvariantsValid: true,
        audioGraphValid: true,
    }));
    agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
    commandProjectDivergencePort.setProvider(inspectAgentProjectDivergence);
    commandBatchPreviewPort.setProvider(createCommandPreviewWorkspace);

    vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (url, init) => {
            expect(url).toBe(`${endpoint}/chat/completions`);
            expect(init?.method).toBe('POST');
            if (typeof init?.body !== 'string') {
                throw new TypeError('Expected a JSON hosted planning request.');
            }
            expect(JSON.parse(init.body)).toMatchObject({
                model,
                tools: expect.arrayContaining([
                    expect.objectContaining({ function: expect.objectContaining({ name: 'command_batch_propose' }) }),
                ]),
            });
            return new Response(
                JSON.stringify({
                    model,
                    choices: [
                        {
                            message: {
                                role: 'assistant',
                                content: null,
                                tool_calls: [
                                    {
                                        id: 'duplicate-proposal',
                                        type: 'function',
                                        function: {
                                            name: 'command_batch_propose',
                                            arguments: JSON.stringify({
                                                commands: [
                                                    {
                                                        name: 'duplicateClipAt',
                                                        arguments: {
                                                            clipId: source.id,
                                                            destinationTrackId,
                                                            startBeat: 8,
                                                        },
                                                    },
                                                ],
                                                plan: {
                                                    semantic: { classification: 'simple', uncertainty: [] },
                                                    objective: prompt,
                                                    constraints: [],
                                                    scope: {
                                                        targetIds: [source.id, destinationTrackId],
                                                        targetRanges: [],
                                                        protectedTargetIds: [],
                                                        protectedRanges: [],
                                                    },
                                                    capabilityIds: ['duplicateClipAt'],
                                                    assetIds: [],
                                                    alternatives: [],
                                                    validationStrategy: ['Inspect the pending duplicate.'],
                                                    stoppingConditions: ['Wait for ordinary confirmation.'],
                                                },
                                            }),
                                        },
                                    },
                                ],
                            },
                            finish_reason: 'tool_calls',
                        },
                    ],
                    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
        })
    );
    await configureCloudProvider({
        provider: 'openai-compatible',
        model,
        baseUrl: endpoint,
        authentication: 'none',
        apiKey: '',
    });
    setAiBackendPreference('cloud');
    render(
        <TooltipProvider>
            <TimelineSurface />
        </TooltipProvider>
    );
    await waitFor(() => expect(drawing.render).toHaveBeenCalled());
});

afterEach(async () => {
    cleanup();
    await removeCloudProvider();
    setAiBackendPreference('auto');
    clearHandlerRegistry();
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    resetArrangementStoresForProject();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('pending hosted audio duplicate on the Arrangement surface', () => {
    it('draws a disposable exact-destination ghost without project or history writes and clears it on decline', async () => {
        const before = readProject();
        const confirmationId = await propose();
        expect(readProject()).toEqual(before);
        await expectPendingGhost();
        expect(trackStore.value?.ghostClips).toEqual([]);

        await act(async () => {
            expect(await cancelPendingChatActions({ confirmationId })).toEqual({ status: 'cancelled' });
        });
        await waitFor(() => expect(drawnClips().filter((clip) => clip.isGhost)).toEqual([]));
        expect(readProject()).toEqual(before);
    });

    it('clears the pending ghost on stale content while preserving the source', async () => {
        await propose();
        await expectPendingGhost();
        await act(async () => {
            mutateCrdtDoc<Record<string, unknown>>({
                id: 'root',
                changeFn: (document) => {
                    document.duplicatePreviewWitness = true;
                },
            });
        });
        const changed = readProject();
        await waitFor(() => expect(drawnClips().filter((clip) => clip.isGhost)).toEqual([]));
        expect(readProject()).toEqual(changed);
        expect(trackStore.value?.tracks[0]?.clips).toEqual([source]);
    });

    it('retires the pending ghost and outgoing projection when project identity changes', async () => {
        await propose();
        await expectPendingGhost();
        const previousIdentity = captureProjectIdentity();
        await act(async () => {
            resetCrdtProjectAuthority('replacement audio project');
        });
        expect(captureProjectIdentity()).not.toBe(previousIdentity);
        expect(trackStore.value?.tracks).toEqual([]);
        const changed = readProject();
        await waitFor(() => {
            const latest = drawing.render.mock.calls.at(-1)?.[0];
            expect(latest).toBeDefined();
            expect(latest?.tracks).toEqual([]);
            expect(latest?.tracks.flatMap((track) => track.clips).filter((clip) => clip.isGhost)).toEqual([]);
        });
        expect(readProject()).toEqual(changed);
    });

    it('creates one physical duplicate only through ordinary Confirm and retires the ghost', async () => {
        const before = readProject();
        const confirmationId = await propose();
        await expectPendingGhost();
        expect(readProject()).toEqual(before);
        const proposedClipId = drawnClips().find((clip) => clip.isGhost)?.id;
        expect(proposedClipId).toEqual(expect.any(String));

        await act(async () => {
            expect(await confirmPendingChatActions({ confirmationId })).toEqual({ status: 'executed' });
        });
        await waitFor(() => expect(drawnClips().filter((clip) => clip.isGhost)).toEqual([]));
        expect(trackStore.value?.tracks[0]?.clips).toEqual([source]);
        const clips = trackStore.value?.tracks[1]?.clips ?? [];
        expect(clips).toHaveLength(1);
        expect(clips[0]).toMatchObject({
            id: proposedClipId,
            type: 'audio',
            trackId: destinationTrackId,
            startBeat: 8,
            endBeat: 12,
            audioBufferId: source.audioBufferId,
        });
        expect(undoHistoryStore.value?.past).toHaveLength((before.undo?.past.length ?? 0) + 1);
        const committed = readProject();
        await act(async () => {
            expect((await confirmPendingChatActions({ confirmationId })).status).not.toBe('executed');
        });
        expect(readProject()).toEqual(committed);
    });

    it('draws the existing trimmed loop and source warp without materializing duplicate state', async () => {
        const trimmed = {
            ...source,
            audioOffsetBeats: 1,
            audioOffsetSeconds: 0.25,
            audioLoopPassOriginBeat: 0,
            loopEnabled: true,
            loopLength: 2,
            loopOriginBeat: 1,
        };
        const warp = {
            enabled: true,
            markers: [{ id: 'source-warp', originalBeat: 1, warpedBeat: 1.5 }],
            stretchMode: 'repitch' as const,
            originalTempo: 120,
        };
        await act(async () => {
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) => {
                    if (track.id === source.trackId) {
                        return { ...track, clips: [trimmed] };
                    }
                    return track;
                }),
            });
            setWarpState(source.id, warp);
        });
        const before = readProject();
        await propose();
        await expectPendingGhost();
        expect(drawnClips().find((clip) => clip.isGhost)).toMatchObject({
            audioOffsetBeats: 1,
            audioOffsetSeconds: 0.25,
            audioLoopPassOriginBeat: 8,
            loopEnabled: true,
            loopLength: 2,
            loopOriginBeat: 9,
            warp,
        });
        expect(readProject()).toEqual(before);
    });
});
