import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { MockAudioWorkletNode } = await vi.hoisted(async () => {
    const { createMockAudioContext, createMockAudioNode } = await import('#/helpers/__tests__/audioContext.mock');
    function MockAudioWorkletNode(this: object) {
        Object.assign(this, createMockAudioNode('audio-worklet'));
    }
    // The real engine captures its context before a confirmed bus initializes.
    vi.stubGlobal('AudioContext', createMockAudioContext);
    return { MockAudioWorkletNode };
});

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { captureCommandBatchPreflightState } from '#/app/captureCommandBatchPreflightState';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, runtimeGraphTopology, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import {
    readAudioEngine,
    configureRuntimeGraphProjectRevisionValidator,
    configureRuntimeGraphTopologyValidator,
} from '#/modules/AudioEngine/useCases';
import { configureCollaborationAssetOwner } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandBatchPreflightPort,
    commandProjectDivergencePort,
    compileVersionedCommandBatchEnvelope,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    resetActionReplayAuthority,
    serializeVersionedCommandEnvelope,
    setActionHistoryMetadataPort,
    undo,
    redo,
} from '#/modules/Command/useCases';
import {
    agentProjectInspectionPort,
    captureProjectIdentity,
    captureProjectRevision,
    inspectAgentProjectDivergence,
    createCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { type ExecutableRuntimeAction } from '../../models/ExecutableRuntimeAction';
import { type ProjectContext } from '../../models/ProjectContext';
import { aiActionHistoryStore, clearAiHistory } from '../../stores/aiActionHistoryStore';
import { chatStore } from '../../stores/chatStore';
import {
    clearPendingActionConfirmations,
    getPendingActionConfirmation,
    proposePendingActionConfirmation,
} from '../../stores/pendingActionConfirmationStore';
import { runApplicationOwnedToolLoop } from '../applicationOwnedToolLoop';
import { compileAgentRiskApproval } from '../compileAgentRiskApproval';
import { compileArbitraryCommandList } from '../compileArbitraryCommandList';
import { confirmPendingChatActions } from '../confirmPendingChatActions';
import { materializeActionStateGuards } from '../materializeActionStateGuards';

import {
    configureAiWorkflowCommandCheckpointRuntime,
    resetAiWorkflowCommandCheckpointRuntime,
} from './aiWorkflowCommandCheckpointRuntime';
import { configuredLiteralMetricState } from './metricGoalWorkflowFixture';

// The divergence classifier answers an ambiguous divergence when its project inspection fails.
function failProjectInspection(): never {
    throw new Error('Project inspection is unavailable.');
}

beforeEach(() => {
    fillCommandRegisteredPorts();
});

registerDeviceEnginePorts();

const fixtureStorageOwners = vi.hoisted(() => new Map<string, { flushPendingUnscopedWrite(): void }>());

vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>();
    return {
        ...original,
        createAutomergeStorage: (...args: Parameters<typeof original.createAutomergeStorage>) => {
            const storage = original.createAutomergeStorage(...args);
            fixtureStorageOwners.set(`${args[0]}:${args[1]}`, storage);
            return storage;
        },
    };
});

const runtimeMocks = vi.hoisted(() => ({
    addDeviceToStrip: vi.fn(),
    applyRuntimeGraphDelta: vi.fn(() => ({ acceptance: 'accepted' as const, application: 'applied' as const })),
    clearReportedLatency: vi.fn(),
    engineRemoveSend: vi.fn(),
    engineSetSend: vi.fn(),
    getAllSidechainRoutes: vi.fn(() => []),
    removeDeviceFromStrip: vi.fn(),
    removeTrackStrip: vi.fn(),
    updateDeviceParam: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const original = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...original,
        addDeviceToStrip: runtimeMocks.addDeviceToStrip,
        applyRuntimeGraphDelta: runtimeMocks.applyRuntimeGraphDelta,
        clearReportedLatency: runtimeMocks.clearReportedLatency,
        removeDeviceFromStrip: runtimeMocks.removeDeviceFromStrip,
        removeTrackStrip: runtimeMocks.removeTrackStrip.mockImplementation(original.removeTrackStrip),
        updateDeviceParam: runtimeMocks.updateDeviceParam,
    };
});

vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: runtimeMocks.getAllSidechainRoutes,
    removeSend: runtimeMocks.engineRemoveSend,
    setSend: runtimeMocks.engineSetSend,
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function expectNoRuntimeMutations(): void {
    expect(runtimeMocks.addDeviceToStrip).not.toHaveBeenCalled();
    expect(runtimeMocks.applyRuntimeGraphDelta).not.toHaveBeenCalled();
    expect(runtimeMocks.clearReportedLatency).not.toHaveBeenCalled();
    expect(runtimeMocks.engineRemoveSend).not.toHaveBeenCalled();
    expect(runtimeMocks.engineSetSend).not.toHaveBeenCalled();
    expect(runtimeMocks.removeDeviceFromStrip).not.toHaveBeenCalled();
    expect(runtimeMocks.removeTrackStrip).not.toHaveBeenCalled();
    expect(runtimeMocks.updateDeviceParam).not.toHaveBeenCalled();
}

const BUS_ID = 'bus-ai-00000000-0000-4000-8000-000000000001';
const BUS_ALTERNATIVE_ID = 'alternative-ai-00000000-0000-4000-8000-000000000001';

function createVocalsTrack(): Track {
    return {
        id: 'track-vocals',
        name: 'Vocals',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 72,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: '',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function flushTrackFixtureProjectWrite(): void {
    const storage = fixtureStorageOwners.get('root:tracks');
    if (!storage) {
        throw new Error('Expected fixture-owned tracks storage adapter');
    }
    storage.flushPendingUnscopedWrite();
}

function createCompoundActions(includeConflictingSend = false): ExecutableRuntimeAction[] {
    const actions: ExecutableRuntimeAction[] = [
        {
            type: 'createBus',
            payload: {
                name: 'Vocal Plate',
                busId: BUS_ID,
                initialAlternativeId: BUS_ALTERNATIVE_ID,
                color: '#7b61ff',
            },
        },
        {
            type: 'addDevice',
            payload: { trackId: BUS_ID, deviceType: 'builtin-reverb', expectedDeviceIds: [] },
        },
        {
            type: 'addSend',
            payload: {
                trackId: 'track-vocals',
                busId: BUS_ID,
                level: 0.25,
                expectedAbsent: true,
            },
        },
    ];
    if (includeConflictingSend) {
        actions.push({
            type: 'addSend',
            payload: {
                trackId: 'track-vocals',
                busId: BUS_ID,
                level: 0.5,
                expectedAbsent: true,
            },
        });
    }
    return actions;
}

function createRepeatedMuteCompilerContext(): ProjectContext {
    return {
        tempo: 120,
        timeSignature: [4, 4],
        isPlaying: false,
        isRecording: false,
        isLooping: false,
        loopStart: 0,
        loopEnd: 16,
        punchInEnabled: false,
        punchInBeat: 0,
        punchOutBeat: 16,
        metronomeEnabled: false,
        metronomeVolume: 0.5,
        masterGain: 0.8,
        tracks: [
            {
                id: 'track-vocals',
                name: 'Vocals',
                kind: 'audio',
                muted: false,
                soloed: false,
                soloSafe: false,
                armed: false,
                gain: 1,
                pan: 0,
                automationMode: 'read',
                clipCount: 0,
                deviceCount: 0,
                clips: [],
                devices: [],
                sends: [],
            },
        ],
        selectedTrackId: 'track-vocals',
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'arrange',
        playheadPosition: 0,
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function consumeCatalogReceipt(receiptContext: string | null): void {
    if (!receiptContext) {
        throw new Error('Expected command catalog receipt before the proposal turn.');
    }
    const parsed: unknown = JSON.parse(receiptContext.split('\n').at(-1) ?? '');
    if (!isRecord(parsed) || !Array.isArray(parsed.receipts)) {
        throw new Error('Expected serialized application tool receipts.');
    }
    const discovery = parsed.receipts.find(
        (receipt) => isRecord(receipt) && receipt.toolName === 'agent.catalog.discover'
    );
    if (
        !isRecord(discovery) ||
        discovery.status !== 'success' ||
        discovery.turn !== 1 ||
        !isRecord(discovery.data) ||
        discovery.data.schema !== 'sourdaw.agent-tool-catalog' ||
        discovery.data.schemaVersion !== 1 ||
        discovery.data.category !== 'command' ||
        discovery.data.truncated !== false ||
        !Array.isArray(discovery.data.items) ||
        !discovery.data.items.some(
            (item) =>
                isRecord(item) &&
                isRecord(item.function) &&
                item.function.name === 'muteTrack' &&
                isRecord(item.function.parameters)
        )
    ) {
        throw new Error('Expected a complete disclosed muteTrack schema receipt.');
    }
}

async function compileRepeatedMuteActions(): Promise<ExecutableRuntimeAction[]> {
    const compilerContext = createRepeatedMuteCompilerContext();
    const planning = await runApplicationOwnedToolLoop({
        loopId: 'confirmed-compound-repeated-mute',
        terminalToolNames: new Set(['command.batch.propose']),
        requestTurn: ({ receiptContext, turn }) => {
            if (turn === 1) {
                return Promise.resolve({
                    status: 'complete',
                    toolCalls: [
                        {
                            name: 'agent.catalog.discover',
                            arguments: { category: 'command', names: ['muteTrack'] },
                        },
                    ],
                });
            }
            if (turn !== 2) {
                throw new Error('Expected exactly two provider turns.');
            }
            consumeCatalogReceipt(receiptContext);
            return Promise.resolve({
                status: 'complete',
                toolCalls: [
                    {
                        name: 'command.batch.propose',
                        arguments: {
                            plan: {
                                semantic: { classification: 'simple', uncertainty: [] },
                                objective: 'Mute the exact Vocals track through one canonical repeated command.',
                                constraints: ['Do not target any other track or range.'],
                                scope: {
                                    targetIds: ['track-vocals'],
                                    targetRanges: [],
                                    protectedTargetIds: [],
                                    protectedRanges: [],
                                },
                                capabilityIds: ['muteTrack'],
                                assetIds: [],
                                alternatives: [],
                                validationStrategy: [
                                    'Resolve the exact Vocals selector and canonicalize repeated writes.',
                                ],
                                stoppingConditions: ['Stop if the selector does not resolve to exactly one track.'],
                            },
                            list: {
                                schemaVersion: 1,
                                items: [
                                    {
                                        id: 'mute-vocals',
                                        name: 'muteTrack',
                                        arguments: { muted: true },
                                        selector: {
                                            targetArgument: 'trackId',
                                            entity: 'track',
                                            where: { name: 'Vocals' },
                                            quantity: { unit: 'targets', exactly: 1 },
                                        },
                                        repeat: { count: 2 },
                                    },
                                ],
                            },
                        },
                    },
                ],
            });
        },
    });
    if (planning.status !== 'complete' || planning.turns !== 2 || planning.receipts.length !== 1) {
        throw new Error('Expected a two-turn catalog discovery and proposal outcome.');
    }
    const result = compileArbitraryCommandList({
        context: compilerContext,
        revision: 'revision-repeated-mute',
        calls: planning.toolCalls,
    });
    if (result.status !== 'accepted' || result.compilerEvidence === undefined) {
        throw new Error('Expected repeated mute command compilation.');
    }
    const unguardedActions = result.compilerEvidence.commands.map((command) => {
        if (
            command.name !== 'muteTrack' ||
            typeof command.arguments.trackId !== 'string' ||
            typeof command.arguments.muted !== 'boolean'
        ) {
            throw new Error('Expected canonical mute command.');
        }
        return {
            type: 'muteTrack' as const,
            payload: { trackId: command.arguments.trackId, muted: command.arguments.muted },
        };
    });
    const materialized = materializeActionStateGuards(unguardedActions, compilerContext);
    if (materialized.status !== 'accepted') {
        throw new Error(materialized.reason);
    }
    return materialized.actions;
}

function registerCanonicalMuteHandler(): void {
    clearHandlerRegistry();
    registerHandlerMap({
        muteTrack: {
            canReapplyAfterDivergence: () => true,
            validate: (action) =>
                trackStore.value?.tracks.find((track) => track.id === action.payload.trackId)?.muted ===
                action.payload.expectedMuted,
            execute: (action) => {
                const current = trackStore.value;
                const track = current?.tracks.find((candidate) => candidate.id === action.payload.trackId);
                if (!current || !track || track.muted !== action.payload.expectedMuted) {
                    return { status: 'conflict' };
                }
                trackStore.set({
                    ...current,
                    tracks: current.tracks.map((candidate) =>
                        candidate.id === track.id ? { ...candidate, muted: action.payload.muted } : candidate
                    ),
                });
                return { status: 'written' };
            },
            isNoop: () => false,
            describe: (action) => ({
                label: action.payload.muted ? 'Mute track' : 'Unmute track',
                inverseAction: {
                    type: 'muteTrack',
                    payload: {
                        trackId: action.payload.trackId,
                        muted: action.payload.expectedMuted,
                        expectedMuted: action.payload.muted,
                    },
                },
            }),
            undoable: true,
        },
    });
}

function propose(actions: ExecutableRuntimeAction[], id: string): void {
    const projectRevision = captureProjectRevision();
    const commandBatch = compileVersionedCommandBatchEnvelope({
        runId: id,
        batchId: id,
        projectId: captureProjectIdentity(),
        baseRevision: projectRevision,
        intent: 'create a Vocal Plate bus, add Reverb, and route Vocals to it',
        dynamicEffects: {
            affectedTrackIds: [],
            affectedClipIds: [],
            affectedTargetIds: [],
            automationPoints: 0,
            deletedObjects: 0,
        },
        commands: actions.map((action) =>
            serializeVersionedCommandEnvelope(
                migrateLegacyAppActionToVersionedCommandEnvelope({
                    action,
                    expectedEffect: action.type,
                    normalizedProjectRevision: projectRevision,
                    options: { groupId: id, groupLabel: 'Create Vocal Plate bus', source: 'prompt' },
                })
            )
        ),
    });
    const metricGoalState = configuredLiteralMetricState(commandBatch);
    proposePendingActionConfirmation({
        id,
        prompt: 'create a Vocal Plate bus, add Reverb, and route Vocals to it',
        assistantMessageId: 'assistant-1',
        actions,
        actionLabels: actions.map((action) => action.type),
        commandBatch,
        metricGoalState,
        agentApproval: compileAgentRiskApproval({ commandBatch, metricGoalState }),
        executionMode: 'atomic',
        projectRevision,
    });
}

describe('confirmed compound bus actions', () => {
    beforeEach(() => {
        configureAiWorkflowCommandCheckpointRuntime();
        vi.clearAllMocks();
        vi.stubGlobal('AudioWorkletNode', MockAudioWorkletNode);
        readAudioEngine().resetGraph();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('confirmed compound bus test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        commandBatchPreflightPort.setProvider(captureCommandBatchPreflightState);
        agentProjectInspectionPort.setProvider(failProjectInspection);
        commandProjectDivergencePort.setProvider(inspectAgentProjectDivergence);
        configureCollaborationAssetOwner({
            captureOwnerId: () => 'project:confirmed-compound-bus',
        });
        configureRuntimeGraphProjectRevisionValidator(
            (expectedProjectRevision) => captureProjectRevision() === expectedProjectRevision
        );
        configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        clearAiHistory();
        clearPendingActionConfirmations();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        const vocals = createVocalsTrack();
        trackStore.set({ tracks: [vocals], selectedTrackId: vocals.id, ghostClips: [] });
        flushTrackFixtureProjectWrite();
        chatStore.set({
            messages: [{ id: 'assistant-1', role: 'assistant', content: 'Awaiting confirmation', timestamp: 1 }],
            isGenerating: false,
            enableReasoning: true,
            chatMode: 'prompt',
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        readAudioEngine().resetGraph();
        resetAiWorkflowCommandCheckpointRuntime();
        configureRuntimeGraphProjectRevisionValidator(null);
        configureRuntimeGraphTopologyValidator(null);
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clearAiHistory();
        clearPendingActionConfirmations();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.unstubAllGlobals();
    });

    it('executes the confirmed materialized identity and undoes the whole group', async () => {
        const initialize = vi.spyOn(readAudioEngine(), 'initializeTrackStripFromSnapshot');
        const actions = createCompoundActions();
        propose(actions, 'confirmation-success');

        await expect(confirmPendingChatActions({ confirmationId: 'confirmation-success' })).resolves.toEqual({
            status: 'executed',
        });

        expect(getPendingActionConfirmation('confirmation-success')).toMatchObject({
            status: 'executed',
            actions,
        });
        const committedBus = trackStore.value?.tracks.find((track) => track.id === BUS_ID);
        expect(committedBus?.devices[0]?.type).toBe('builtin-reverb');
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-vocals')?.sends).toEqual([
            { busId: BUS_ID, level: 0.25, preFader: false },
        ]);
        expect(initialize).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                nodes: [
                    expect.objectContaining({
                        id: BUS_ID,
                        devices: [
                            expect.objectContaining({ id: committedBus?.devices[0]?.id, type: 'builtin-reverb' }),
                        ],
                    }),
                ],
            })
        );
        expect(
            readAudioEngine()
                .getTrackStrip(BUS_ID)
                ?.deviceNodes.map((device) => device.deviceId)
        ).toEqual([committedBus?.devices[0]?.id]);
        expect(runtimeMocks.engineSetSend).toHaveBeenCalledWith('track-vocals', BUS_ID, 0.25, false);
        const undoEntries = undoStore.value?.past ?? [];
        expect(undoEntries).toHaveLength(3);

        await undo();

        expect(trackStore.value?.tracks.some((track) => track.id === BUS_ID)).toBe(false);
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-vocals')?.sends).toEqual([]);
        expect(runtimeMocks.removeDeviceFromStrip).not.toHaveBeenCalled();
        expect(runtimeMocks.removeTrackStrip).toHaveBeenCalledWith(BUS_ID);
        expect(readAudioEngine().getTrackStrip(BUS_ID)).toBeUndefined();
        expect(runtimeMocks.engineRemoveSend).toHaveBeenCalledWith('track-vocals', BUS_ID);
    });

    it('rejects a later dependent conflict before any project or runtime effect', async () => {
        propose(createCompoundActions(true), 'confirmation-conflict');

        const result = await confirmPendingChatActions({ confirmationId: 'confirmation-conflict' });

        expect(result.status).toBe('failed');
        expect(trackStore.value?.tracks.some((track) => track.id === BUS_ID)).toBe(false);
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-vocals')?.sends).toEqual([]);
        expectNoRuntimeMutations();
        expect(undoStore.value?.past).toEqual([]);
        expect(getPendingActionConfirmation('confirmation-conflict')?.status).toBe('failed');
    });

    it('commits a compiler-canonical repeated write as one receipt and one undo-redo group', async () => {
        registerCanonicalMuteHandler();
        const actions = await compileRepeatedMuteActions();
        expect(actions).toEqual([
            { type: 'muteTrack', payload: { trackId: 'track-vocals', muted: true, expectedMuted: false } },
        ]);
        propose(actions, 'confirmation-repeated-mute');

        await expect(confirmPendingChatActions({ confirmationId: 'confirmation-repeated-mute' })).resolves.toEqual({
            status: 'executed',
        });

        expect(trackStore.value?.tracks.find((track) => track.id === 'track-vocals')?.muted).toBe(true);
        expect(getPendingActionConfirmation('confirmation-repeated-mute')).toMatchObject({
            status: 'executed',
            executedActions: [
                {
                    actionType: 'muteTrack',
                    affectedIds: ['track-vocals'],
                    outcome: 'committed',
                },
            ],
        });
        expect(undoStore.value?.past).toHaveLength(1);
        expect(aiActionHistoryStore.value?.groups).toHaveLength(1);

        await undo();
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-vocals')?.muted).toBe(false);
        await redo();
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-vocals')?.muted).toBe(true);
    });

    it('does not write a canonical repeated batch after a competing track update', async () => {
        registerCanonicalMuteHandler();
        const actions = await compileRepeatedMuteActions();
        propose(actions, 'confirmation-repeated-mute-conflict');
        const vocals = trackStore.value?.tracks.find((track) => track.id === 'track-vocals');
        if (!vocals) {
            throw new Error('Expected vocals track.');
        }
        trackStore.set({ tracks: [{ ...vocals, muted: true }], selectedTrackId: vocals.id, ghostClips: [] });
        flushTrackFixtureProjectWrite();

        await expect(
            confirmPendingChatActions({ confirmationId: 'confirmation-repeated-mute-conflict' })
        ).resolves.toMatchObject({ status: 'invalidated' });
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-vocals')?.muted).toBe(true);
        expect(undoStore.value?.past).toEqual([]);
        expect(aiActionHistoryStore.value?.groups).toEqual([]);
    });

    it('does not write a canonical repeated batch after its confirmation snapshot is stale', async () => {
        registerCanonicalMuteHandler();
        const actions = await compileRepeatedMuteActions();
        propose(actions, 'confirmation-repeated-mute-stale');
        mutateCrdtDoc<Record<string, unknown>>({
            id: 'root',
            changeFn: (document) => {
                document.collaboratorRevision = true;
            },
        });

        await expect(
            confirmPendingChatActions({ confirmationId: 'confirmation-repeated-mute-stale' })
        ).resolves.toMatchObject({ status: 'invalidated' });
        expect(trackStore.value?.tracks.find((track) => track.id === 'track-vocals')?.muted).toBe(false);
        expect(undoStore.value?.past).toEqual([]);
        expect(aiActionHistoryStore.value?.groups).toEqual([]);
    });
});
