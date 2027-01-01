import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Logger } from '#/infra/logger/types';
import {
    AutomergeStorageWriteConflictError,
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import {
    addClip,
    createTrack,
    getArrangementHandlers,
    getTrackStoreState,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { doesProductionBriefAllowActionBatch, productionBriefActionBatchAdmission } from '#/modules/Project/useCases';
import {
    type ActionHandler,
    type AppAction,
    type HandlerNoopContext,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import {
    fillCommandDeviceVersionsPort,
    fillCommandProjectRevisionPort,
    fillCommandTrackDefaultsPort,
    fillProductionBriefAdmissionPort,
    fillUndoReplayPreparationPort,
    fillUndoRecordingSettlementPort,
} from '../../__tests__/fillRegisteredPorts';
import { type UndoEntry } from '../../models/UndoEntry';
import { clearActionReplayCapabilities, hasActionReplayCapability } from '../../stores/actionReplayCapabilities';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { type ActionHistoryMetadata } from '../actionHistoryMetadataPort';
import { commandTrackDefaultsPort } from '../commandTrackDefaultsPort';
import { createExecutionCommandEnvelope } from '../createExecutionCommandEnvelope';
import { executeAppActionBatch } from '../executeAppActionBatch';
import { productionBriefAdmissionPort } from '../productionBriefAdmissionPort';
import { undo } from '../undo';

beforeEach(() => {
    fillProductionBriefAdmissionPort();
    fillUndoReplayPreparationPort();
    fillUndoRecordingSettlementPort();
    fillCommandProjectRevisionPort();
    fillCommandDeviceVersionsPort();
    fillCommandTrackDefaultsPort();
});

type SetEditingToolAction = Extract<AppAction, { type: 'setEditingTool' }>;
type SetSnapValueAction = Extract<AppAction, { type: 'setSnapValue' }>;
type SetPlaybackAction = Extract<AppAction, { type: 'setPlayback' }>;
type StopPlaybackAction = Extract<AppAction, { type: 'stopPlayback' }>;
type RestoreDeviceAction = Extract<AppAction, { type: 'restoreDevice' }>;
type RestoreTrackAction = Extract<AppAction, { type: 'restoreTrack' }>;
type RemoveClipAction = Extract<AppAction, { type: 'removeClip' }>;
type AddTrackAction = Extract<AppAction, { type: 'addTrack' }>;

const mocks = vi.hoisted(() => ({
    agentProjectRepairStateStore: { value: null as null | { status: 'repair-required' } },
    logger: {
        error: vi.fn<Logger['error']>(),
        info: vi.fn<Logger['info']>(),
        warn: vi.fn<Logger['warn']>(),
        debug: vi.fn<Logger['debug']>(),
        setWriters: vi.fn<Logger['setWriters']>(),
    } satisfies Logger,
    recordActionHistoryMetadata: vi.fn<(entry: ActionHistoryMetadata) => string[]>(() => []),
    commitUndoEntry: vi.fn(),
    recordAction: vi.fn(),
    // Reached only through the barrel's import graph — `sessionManagement`
    // subscribes to `branchStore`, `automergeSync` reads `actionHistoryStore` —
    // never by this spec's own subject. They stand still so the graph resolves.
    branchStore: { value: null, subscribe: vi.fn(() => vi.fn()) },
    actionHistoryStore: { value: null, subscribe: vi.fn(() => vi.fn()) },
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: mocks.logger }));
vi.mock('#/modules/CrdtDocument/stores', () => ({
    agentProjectRepairStateStore: mocks.agentProjectRepairStateStore,
    captureProjectIdentity: vi.fn(() => 'command-batch-project'),
    captureProjectRootIdentity: vi.fn(() => 'command-batch-root'),
    branchStore: mocks.branchStore,
    actionHistoryStore: mocks.actionHistoryStore,
    MAIN_BRANCH_ID: 'main',
}));
vi.mock('../actionHistoryMetadataPort', () => ({
    actionHistoryMetadataPort: {
        record: mocks.recordActionHistoryMetadata,
        recordBatch: (entries: readonly ActionHistoryMetadata[]) =>
            entries.flatMap((entry) => mocks.recordActionHistoryMetadata(entry)),
    },
}));
vi.mock('../commitUndoEntries', () => ({
    commitUndoEntries: (entries: readonly unknown[]) => {
        for (const entry of entries) {
            mocks.commitUndoEntry(entry);
        }
    },
}));
vi.mock('../macro/recording/recordAction', () => ({ recordAction: mocks.recordAction }));

function createHandler<Action extends AppAction>(input: {
    batchExecution?: ActionHandler<Action>['batchExecution'];
    execute: ActionHandler<Action>['execute'];
    describe?: ActionHandler<Action>['describe'];
    executionKind?: ActionHandler<Action>['executionKind'];
    isNoop?: ActionHandler<Action>['isNoop'];
    materializeCommandArguments?: ActionHandler<Action>['materializeCommandArguments'];
    materializeCommandArgumentsAt?: ActionHandler<Action>['materializeCommandArgumentsAt'];
    validate?: ActionHandler<Action>['validate'];
    compensationRefusalReason?: ActionHandler<Action>['compensationRefusalReason'];
    leaseDescription?: ActionHandler<Action>['leaseDescription'];
    requiresAbortCompensation?: boolean;
    undoable?: boolean;
}): ActionHandler<Action> {
    return {
        batchExecution: input.batchExecution,
        execute: input.execute,
        describe: input.describe ?? ((action) => ({ label: 'Batch action', inverseAction: action })),
        executionKind: input.executionKind,
        isNoop: input.isNoop,
        materializeCommandArguments: input.materializeCommandArguments,
        materializeCommandArgumentsAt: input.materializeCommandArgumentsAt,
        validate: input.validate ?? (() => true),
        compensationRefusalReason: input.compensationRefusalReason,
        leaseDescription: input.leaseDescription,
        requiresAbortCompensation: input.requiresAbortCompensation,
        undoable: input.undoable ?? true,
    };
}

function createRestoreTrackAction(trackId: string, trackIndex: number): RestoreTrackAction {
    return {
        type: 'restoreTrack',
        payload: {
            trackId,
            trackSnapshot: { id: trackId },
            trackName: trackId,
            trackKind: 'audio',
            trackGain: 1,
            trackParentId: null,
            trackIndex,
            wasSelected: false,
            routingPatches: [],
            automationLaneSnapshots: [],
            clipSatellites: [],
            midiNotesByClipId: {},
            midiCcByClipId: {},
            midiPitchBendByClipId: {},
            takeLaneSnapshots: [],
            sidechainRouteSnapshots: [],
            ownedModulatorSnapshots: [],
            incomingModulationMappingSnapshots: [],
        },
    };
}

function createRestoreDeviceAction(
    trackId: string,
    deviceId: string,
    deviceIndex: number,
    expectedDeviceIds: readonly string[]
): RestoreDeviceAction {
    return {
        type: 'restoreDevice',
        payload: {
            trackId,
            deviceSnapshot: {
                id: deviceId,
                name: deviceId,
                type: 'builtin-delay',
                bypassed: false,
                parameterValues: {},
            },
            deviceIndex,
            expectedDeviceIds,
        },
    };
}

describe('executeAppActionBatch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearHandlerRegistry();
        clearActionReplayCapabilities();
        configureAutomergeStoragePort(null);
        mocks.agentProjectRepairStateStore.value = null;
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
    });

    it('passes each member its runtime authority to execution and abort preparation', async () => {
        configureAutomergeStoragePort({
            getDoc: () => ({}),
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => changeFn({}),
        });
        const authorities = ['one', 'two'].map((deviceId) => ({
            trackId: 'track',
            deviceId,
            paramId: 'gain',
            owner: Symbol(deviceId),
            isCurrent: () => true,
        }));
        const execute = vi.fn((_action: SetEditingToolAction, _context?: HandlerValidationContext) => undefined);
        const prepareAbort = vi.fn((_action: SetEditingToolAction, _context?: HandlerValidationContext) => () => {});
        const handler = createHandler<SetEditingToolAction>({ execute });
        handler.prepareAbort = prepareAbort;
        registerHandlerMap({ setEditingTool: handler });
        const resolve = vi.fn((action: AppAction) =>
            action.type === 'setEditingTool' && action.payload.tool === 'select' ? authorities[0] : authorities[1]
        );

        const actions: AppAction[] = [
            { type: 'setEditingTool', payload: { tool: 'select' } },
            { type: 'setEditingTool', payload: { tool: 'marquee' } },
        ];
        await executeAppActionBatch(actions, { deviceParameterRuntimeAuthority: resolve });

        expect(resolve).toHaveBeenCalledTimes(2);
        for (const [index, authority] of authorities.entries()) {
            expect(prepareAbort.mock.calls[index]?.[1]).toMatchObject({ actions, actionIndex: index });
            expect(prepareAbort.mock.calls[index]?.[1]?.deviceParameterRuntimeAuthority).toBe(authority);
            expect(execute.mock.calls[index]?.[1]?.deviceParameterRuntimeAuthority).toBe(authority);
        }
    });

    it('commits every action as one project document mutation', async () => {
        const document: Record<string, unknown> = {
            editingTool: { tool: 'select' },
            snapValue: { value: 1 },
        };
        const mutations: Array<Record<string, unknown>> = [];
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(document);
                mutations.push(structuredClone(document));
            },
        });
        const editingToolStorage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
        const snapValueStorage = createAutomergeStorage<{ value: number }>('root', 'snapValue');
        expect(editingToolStorage.hydrate?.()).toBe(true);
        expect(snapValueStorage.hydrate?.()).toBe(true);
        const editingAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const snapAction: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => editingToolStorage.set({ tool: 'marquee' }),
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: () => snapValueStorage.set({ value: 0.5 }),
            }),
        });

        const result = await executeAppActionBatch([editingAction, snapAction], {
            groupId: 'batch-1',
            groupLabel: 'Change editing controls',
            source: 'prompt',
        });

        expect(result.status).toBe('committed');
        expect(mutations).toEqual([
            {
                editingTool: { tool: 'marquee' },
                snapValue: { value: 0.5 },
            },
        ]);
        expect(mocks.commitUndoEntry).toHaveBeenCalledTimes(2);
    });

    it('validates the whole batch before the first handler effect', async () => {
        const firstEffect = vi.fn();
        const secondEffect = vi.fn();
        const editingAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const snapAction: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: firstEffect,
                validate: () => true,
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: secondEffect,
                validate: () => false,
            }),
        });

        const result = await executeAppActionBatch([editingAction, snapAction]);

        expect(result).toEqual({
            status: 'conflicted',
            reason: 'Action conflicts with current project state: setSnapValue',
            actions: [],
        });
        expect(firstEffect).not.toHaveBeenCalled();
        expect(secondEffect).not.toHaveBeenCalled();
    });

    it('rejects a batch before dispatch when handler argument materialization fails', async () => {
        const execute = vi.fn();
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                materializeCommandArguments: () => {
                    throw new Error('editing tool arguments are invalid');
                },
            }),
        });

        await expect(executeAppActionBatch([action])).resolves.toEqual({
            status: 'rejected',
            reason: 'Could not preflight setEditingTool: editing tool arguments are invalid',
            actions: [],
        });
        expect(execute).not.toHaveBeenCalled();
    });

    it('captures opted-in arguments once before waiting and materializes ordinary handlers after waiting', async () => {
        let releaseSnapshot!: () => void;
        const snapshotWait = new Promise<void>((resolve) => {
            releaseSnapshot = resolve;
        });
        configureAutomergeStoragePort({
            getDoc: () => ({}),
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: vi.fn(),
            waitForSnapshotTransaction: () => snapshotWait,
        });
        const admissionAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };
        const ordinaryAction: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const phases: string[] = [];
        const executed: AppAction[] = [];
        let phase = 'admission';
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: (action) => {
                    executed.push(action);
                },
                materializeCommandArguments: (action) => {
                    phases.push(`opted-in:${phase}`);
                    action.payload.tool = 'marquee';
                },
                materializeCommandArgumentsAt: 'admission',
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: (action) => {
                    executed.push(action);
                },
                materializeCommandArguments: (action) => {
                    phases.push(`ordinary:${phase}`);
                    action.payload.value = 1;
                },
            }),
        });
        const onCommitted = vi.fn<(actions: readonly AppAction[]) => void>();

        const execution = executeAppActionBatch([admissionAction, ordinaryAction], { onCommitted });
        phase = 'waiting';
        await Promise.resolve();

        expect(phases).toEqual(['opted-in:admission']);
        releaseSnapshot();
        phase = 'after-wait';
        await expect(execution).resolves.toMatchObject({ status: 'committed' });

        expect(phases).toEqual(['opted-in:admission', 'ordinary:after-wait']);
        expect(executed).toEqual([
            { type: 'setEditingTool', payload: { tool: 'marquee' } },
            { type: 'setSnapValue', payload: { value: 1 } },
        ]);
        expect(admissionAction.payload.tool).toBe('select');
        expect(ordinaryAction.payload.value).toBe(0.5);
        expect(onCommitted.mock.calls[0]?.[0]?.[0]).toBe(admissionAction);
        expect(onCommitted.mock.calls[0]?.[0]?.[1]).toBe(ordinaryAction);
    });

    it('rejects admission materialization failures without waiting or dispatching', async () => {
        const waitForSnapshotTransaction = vi.fn(() => new Promise<void>(() => undefined));
        configureAutomergeStoragePort({
            getDoc: () => ({}),
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: vi.fn(),
            waitForSnapshotTransaction,
        });
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                materializeCommandArguments: () => {
                    throw new Error('admission capture failed');
                },
                materializeCommandArgumentsAt: 'admission',
            }),
        });

        await expect(executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'select' } }])).resolves.toEqual(
            {
                status: 'rejected',
                reason: 'Could not preflight setEditingTool: admission capture failed',
                actions: [],
            }
        );
        expect(waitForSnapshotTransaction).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
    });

    it.each(['admission', 'after wait'] as const)(
        'gives materializers the full ordered raw batch and a separate prepared prefix: %s',
        async (phase) => {
            const events: string[] = [];
            const actions: SetEditingToolAction[] = [
                { type: 'setEditingTool', payload: { tool: 'select' } },
                { type: 'setEditingTool', payload: { tool: 'marquee' } },
            ];
            configureAutomergeStoragePort({
                getDoc: () => ({}),
                getSemanticMessage: () => undefined,
                hasDoc: () => true,
                mutateDoc: vi.fn(),
                waitForSnapshotTransaction: () => {
                    events.push('wait');
                    return Promise.resolve();
                },
            });
            registerHandlerMap({
                setEditingTool: createHandler<SetEditingToolAction>({
                    execute: () => ({ status: 'written' }),
                    materializeCommandArguments: (action, context) => {
                        expect(context?.actions).toBe(actions);
                        expect(context?.actions.map((raw) => raw.payload)).toEqual([
                            { tool: 'select' },
                            { tool: 'marquee' },
                        ]);
                        expect(context?.preparedPrefix).toHaveLength(context?.actionIndex ?? 0);
                        if (context?.actionIndex === 1) {
                            expect(context.preparedPrefix?.[0]?.payload).toEqual({ tool: 'marquee' });
                        }
                        action.payload.tool = 'marquee';
                        events.push(`materialize:${String(context?.actionIndex)}`);
                    },
                    materializeCommandArgumentsAt: phase === 'admission' ? 'admission' : undefined,
                }),
            });

            await expect(executeAppActionBatch(actions)).resolves.toMatchObject({ status: 'committed' });

            expect(events).toEqual(
                phase === 'admission'
                    ? ['materialize:0', 'materialize:1', 'wait']
                    : ['wait', 'materialize:0', 'materialize:1']
            );
        }
    );

    it('authenticates supplied envelopes against admission-captured arguments', async () => {
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                materializeCommandArguments: (action) => {
                    action.payload.tool = 'marquee';
                },
                materializeCommandArgumentsAt: 'admission',
            }),
        });
        const requested: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };
        const matching = createExecutionCommandEnvelope({
            action: { type: 'setEditingTool', payload: { tool: 'marquee' } },
            expectedEffect: 'Batch action',
            options: { groupId: 'admission-envelope' },
        }).envelope;

        await expect(
            executeAppActionBatch([requested], {
                commandEnvelopes: [matching],
                groupId: 'admission-envelope',
            })
        ).resolves.toMatchObject({ status: 'committed' });
        expect(execute).toHaveBeenCalledOnce();

        execute.mockClear();
        const mismatching = createExecutionCommandEnvelope({
            action: requested,
            expectedEffect: 'Batch action',
            options: { groupId: 'admission-envelope' },
        }).envelope;
        await expect(
            executeAppActionBatch([requested], {
                commandEnvelopes: [mismatching],
                groupId: 'admission-envelope',
            })
        ).resolves.toEqual({
            status: 'rejected',
            reason: 'Command envelope does not match action setEditingTool',
            actions: [],
        });
        expect(execute).not.toHaveBeenCalled();
    });

    it('passes hasCommandEnvelope to canonicalization-loop materialization when envelopes are supplied', async () => {
        const seen: Array<boolean | undefined> = [];
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: vi.fn(),
                materializeCommandArguments: (_action, context) => {
                    seen.push(context?.hasCommandEnvelope);
                },
            }),
        });
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };
        const envelope = createExecutionCommandEnvelope({
            action,
            expectedEffect: 'Batch action',
            options: { groupId: 'canonical-envelope' },
        }).envelope;

        await expect(
            executeAppActionBatch([action], {
                commandEnvelopes: [envelope],
                groupId: 'canonical-envelope',
            })
        ).resolves.toMatchObject({ status: 'committed' });
        await expect(executeAppActionBatch([action])).resolves.toMatchObject({ status: 'committed' });

        expect(seen).toEqual([true, false]);
    });

    it('passes the exact execution signal through the command boundary to project handlers', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const controller = new AbortController();
        const onDeferredEffectAttempt = vi.fn();
        const execute = vi.fn((_action: SetEditingToolAction, context?: HandlerValidationContext) => {
            expect(context?.signal).toBe(controller.signal);
            expect(context?.onDeferredEffectAttempt).toBe(onDeferredEffectAttempt);
            return { status: 'written' as const };
        });
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({ execute }),
        });

        await expect(
            executeAppActionBatch([action], { signal: controller.signal, onDeferredEffectAttempt })
        ).resolves.toMatchObject({ status: 'committed' });
        expect(execute).toHaveBeenCalledOnce();
    });

    it('should block project batches before the first handler effect while project repair is required', async () => {
        const effect = vi.fn();
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({ execute: effect }),
        });
        mocks.agentProjectRepairStateStore.value = { status: 'repair-required' };

        const result = await executeAppActionBatch([action]);

        expect(result).toEqual({
            status: 'conflicted',
            reason: 'Project repair is required before project actions can execute',
            actions: [],
        });
        expect(effect).not.toHaveBeenCalled();
    });

    it('should abort a project batch when repair becomes required before commit', async () => {
        let releaseHandler: (() => void) | undefined;
        let markHandlerStarted: (() => void) | undefined;
        const handlerStarted = new Promise<void>((resolve) => {
            markHandlerStarted = resolve;
        });
        const handlerRelease = new Promise<void>((resolve) => {
            releaseHandler = resolve;
        });
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: async () => {
                    markHandlerStarted?.();
                    await handlerRelease;
                    return { status: 'written' };
                },
            }),
        });

        const execution = executeAppActionBatch([action]);
        await handlerStarted;
        mocks.agentProjectRepairStateStore.value = { status: 'repair-required' };
        releaseHandler?.();

        await expect(execution).resolves.toEqual({
            status: 'conflicted',
            reason: 'Project repair is required before project actions can execute',
            actions: [],
            failureKind: 'verification',
        });
    });

    it('aborts a project batch when a collaborator locks the removed clip range before commit', async () => {
        const previousProject = projectStore.value ? structuredClone(projectStore.value) : null;
        const previousTracks = trackStore.value ? structuredClone(trackStore.value) : null;

        let releaseHandler: (() => void) | undefined;
        let markHandlerStarted: (() => void) | undefined;
        const handlerStarted = new Promise<void>((resolve) => {
            markHandlerStarted = resolve;
        });
        const handlerRelease = new Promise<void>((resolve) => {
            releaseHandler = resolve;
        });
        const clipId = 'clip-vocal-verse';
        const initialTrack = createTrack({ id: 'track-vocal', name: 'Vocal', kind: 'audio' });
        const document: Record<string, unknown> = {};
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => changeFn(document),
        });
        setTrackStoreState({ ...structuredClone(defaultTrackState), tracks: [initialTrack] });
        const initialClip = addClip({
            id: clipId,
            trackId: initialTrack.id,
            name: 'Vocal verse',
            type: 'audio',
            startBeat: 8,
            endBeat: 16,
        });
        if (!initialClip) {
            throw new Error('Expected the range-lock fixture clip');
        }
        projectStore.set(structuredClone(defaultProjectStoreState));
        flushAutomergeStorageWrites();
        productionBriefAdmissionPort.setGuard(productionBriefActionBatchAdmission.capture);

        const action: RemoveClipAction = { type: 'removeClip', payload: { clipId } };
        const afterCommit = vi.fn();
        registerHandlerMap({
            removeClip: createHandler<RemoveClipAction>({
                execute: async () => {
                    const currentTracks = trackStore.value;
                    if (!currentTracks) {
                        throw new Error('Expected current tracks');
                    }
                    setTrackStoreState({
                        ...currentTracks,
                        tracks: currentTracks.tracks.map((track) =>
                            track.id === initialTrack.id
                                ? { ...track, clips: track.clips.filter((clip) => clip.id !== clipId) }
                                : track
                        ),
                    });
                    markHandlerStarted?.();
                    await handlerRelease;
                    return { status: 'written', afterCommit, afterAmbiguousCommit: afterCommit };
                },
            }),
        });
        expect(doesProductionBriefAllowActionBatch([action])).toBe(true);

        try {
            const execution = executeAppActionBatch([action]);
            await handlerStarted;
            expect(trackStore.value?.tracks[0]?.clips).toEqual([]);
            const currentProject = projectStore.value;
            if (!currentProject) {
                throw new Error('Expected a current project');
            }
            projectStore.set({
                ...currentProject,
                productionBrief: {
                    ...currentProject.productionBrief,
                    revision: currentProject.productionBrief.revision + 1,
                    locks: [
                        {
                            id: 'collaborator-track-lock',
                            scope: { kind: 'range', startBeat: 8, endBeat: 16 },
                            statement: 'Keep the vocal verse fixed',
                            createdAt: currentProject.productionBrief.updatedAt + 1,
                        },
                    ],
                    updatedAt: currentProject.productionBrief.updatedAt + 1,
                },
            });
            releaseHandler?.();

            await expect(execution).resolves.toEqual({
                status: 'conflicted',
                reason: 'Action batch conflicts with locked production intent',
                actions: [],
                failureKind: 'verification',
            });
            expect(trackStore.value?.tracks[0]?.clips).toEqual([initialClip]);
            expect(document).toHaveProperty('tracks.tracks.0.clips', [initialClip]);
            expect(afterCommit).not.toHaveBeenCalled();
            expect(mocks.recordAction).not.toHaveBeenCalled();
            expect(mocks.recordActionHistoryMetadata).toHaveBeenCalledOnce();
            expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        } finally {
            releaseHandler?.();
            if (previousProject) {
                projectStore.set(previousProject);
            }
            if (previousTracks) {
                setTrackStoreState(previousTracks);
            }
        }
    });

    it('records original identities and indices on sibling restore inverses from one atomic batch', async () => {
        const firstAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const secondAction: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const firstRestore = createRestoreTrackAction('track-a', 0);
        const secondRestore = createRestoreTrackAction('track-b', 1);
        const batchRestoreTracks = [
            { trackId: 'track-a', trackIndex: 0 },
            { trackId: 'track-b', trackIndex: 1 },
        ];
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => ({ status: 'written' }),
                describe: () => ({ label: 'First', inverseAction: firstRestore }),
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: () => ({ status: 'written' }),
                describe: () => ({ label: 'Second', inverseAction: secondRestore }),
            }),
        });

        await executeAppActionBatch([firstAction, secondAction], { groupId: 'batch-restore' });

        expect(mocks.commitUndoEntry).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                inverseAction: {
                    ...firstRestore,
                    payload: { ...firstRestore.payload, batchRestoreTracks },
                },
            })
        );
        expect(mocks.commitUndoEntry).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                inverseAction: {
                    ...secondRestore,
                    payload: { ...secondRestore.payload, batchRestoreTracks },
                },
            })
        );
    });

    it('keeps restore inverses independent when a multi-action batch has no history group', async () => {
        const firstAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const secondAction: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const firstRestore = createRestoreTrackAction('track-a', 0);
        const secondRestore = createRestoreTrackAction('track-b', 1);
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => ({ status: 'written' }),
                describe: () => ({ label: 'First', inverseAction: firstRestore }),
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: () => ({ status: 'written' }),
                describe: () => ({ label: 'Second', inverseAction: secondRestore }),
            }),
        });

        await executeAppActionBatch([firstAction, secondAction]);

        expect(mocks.commitUndoEntry).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ inverseAction: firstRestore })
        );
        expect(mocks.commitUndoEntry).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ inverseAction: secondRestore })
        );
        expect(mocks.commitUndoEntry.mock.calls[0]?.[0]).not.toHaveProperty('groupId');
        expect(mocks.commitUndoEntry.mock.calls[1]?.[0]).not.toHaveProperty('groupId');
    });

    it('records original identities and indices on sibling device restores from one atomic batch', async () => {
        const firstAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const secondAction: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const firstRestore = createRestoreDeviceAction('track-a', 'delay-a', 1, ['eq-a', 'reverb-a']);
        const secondRestore = createRestoreDeviceAction('track-a', 'reverb-a', 2, ['eq-a', 'delay-a']);
        const batchRestoreDevices = [
            { trackId: 'track-a', deviceId: 'delay-a', deviceIndex: 1 },
            { trackId: 'track-a', deviceId: 'reverb-a', deviceIndex: 2 },
        ];
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => ({ status: 'written' }),
                describe: () => ({ label: 'First', inverseAction: firstRestore }),
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: () => ({ status: 'written' }),
                describe: () => ({ label: 'Second', inverseAction: secondRestore }),
            }),
        });

        await executeAppActionBatch([firstAction, secondAction], { groupId: 'batch-device-restore' });

        expect(mocks.commitUndoEntry).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                inverseAction: {
                    ...firstRestore,
                    payload: { ...firstRestore.payload, batchRestoreDevices },
                },
            })
        );
        expect(mocks.commitUndoEntry).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({
                inverseAction: {
                    ...secondRestore,
                    payload: { ...secondRestore.payload, batchRestoreDevices },
                },
            })
        );
    });

    it('retains a handler-provided guarded redo action in the committed undo entry', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const redoAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => ({ status: 'written' }),
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                    redoAction,
                }),
            }),
        });

        const result = await executeAppActionBatch([action]);

        expect(result.status).toBe('committed');
        expect(mocks.commitUndoEntry).toHaveBeenCalledWith(expect.objectContaining({ action, redoAction }));
    });

    it('rejects a singleton-only action mixed with another action before dispatch and runs it alone', async () => {
        const singletonExecute = vi.fn();
        const companionExecute = vi.fn();
        const singletonAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                batchExecution: 'singleton',
                execute: singletonExecute,
            }),
            setSnapValue: createHandler<SetSnapValueAction>({ execute: companionExecute }),
        });

        await expect(
            executeAppActionBatch([singletonAction, { type: 'setSnapValue', payload: { value: 0.5 } }])
        ).resolves.toEqual({
            status: 'rejected',
            reason: 'Action must execute as a singleton batch: setEditingTool',
            actions: [],
        });
        expect(singletonExecute).not.toHaveBeenCalled();
        expect(companionExecute).not.toHaveBeenCalled();

        await expect(executeAppActionBatch([singletonAction])).resolves.toMatchObject({ status: 'committed' });
        expect(singletonExecute).toHaveBeenCalledOnce();
    });

    it('runs deferred external effects after the project transaction commits', async () => {
        const afterCommit = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => ({ status: 'written', afterCommit, afterAmbiguousCommit: afterCommit }),
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }]);

        expect(result.status).toBe('committed');
        expect(afterCommit).toHaveBeenCalledOnce();
    });

    it('checkpoints a declared runtime repair before its deferred effect runs', async () => {
        const afterCommit = vi.fn();
        const onProjectCommitPrepared = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => ({
                    status: 'written',
                    afterCommit,
                    afterAmbiguousCommit: afterCommit,
                    postCommitEffect: { kind: 'runtime-graph', remediation: 'repair' },
                }),
            }),
        });

        await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }], {
            onProjectCommitPrepared,
        });

        expect(onProjectCommitPrepared).toHaveBeenCalledWith({
            status: 'committed',
            actions: expect.any(Array),
            pendingEffects: [
                {
                    commandId: expect.any(String),
                    kind: 'runtime-graph',
                    operation: 'setEditingTool',
                    reason: 'Post-commit effect has not completed',
                    remediation: 'repair',
                    state: 'pending',
                },
            ],
        });
        expect(onProjectCommitPrepared.mock.invocationCallOrder[0]).toBeLessThan(
            afterCommit.mock.invocationCallOrder[0]!
        );
    });

    it('checkpoints a declared external reconciliation with its exact receipt contract', async () => {
        const afterCommit = vi.fn();
        const onProjectCommitPrepared = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => ({
                    status: 'written',
                    afterCommit,
                    afterAmbiguousCommit: afterCommit,
                    postCommitEffect: { kind: 'external-effect', remediation: 'reconcile' },
                }),
            }),
        });

        await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }], {
            onProjectCommitPrepared,
        });

        expect(onProjectCommitPrepared).toHaveBeenCalledWith({
            status: 'committed',
            actions: expect.any(Array),
            pendingEffects: [
                {
                    commandId: expect.any(String),
                    kind: 'external-effect',
                    operation: 'setEditingTool',
                    reason: 'Post-commit effect has not completed',
                    remediation: 'reconcile',
                    state: 'pending',
                },
            ],
        });
    });

    it.each(['reconcile', 'manual-repair'] as const)(
        'records declared external-effect %s remediation after commit',
        async (remediation) => {
            const failure = new Error('section render follow-up requires review');
            Reflect.set(failure, 'pendingEffect', {
                kind: 'external-effect',
                remediation,
                reason: 'Exact section render evidence requires review.',
                state: 'pending',
            });
            const afterCommit = vi.fn().mockRejectedValue(failure);
            const afterAmbiguousCommit = vi.fn().mockRejectedValue(failure);
            registerHandlerMap({
                setEditingTool: createHandler<SetEditingToolAction>({
                    execute: () => ({ status: 'written', afterCommit, afterAmbiguousCommit }),
                }),
            });

            const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }]);

            expect(result).toMatchObject({
                status: 'committed-with-warning',
                warningDetails: [
                    expect.objectContaining({
                        pendingEffect: {
                            commandId: expect.any(String),
                            kind: 'external-effect',
                            operation: 'setEditingTool',
                            reason: 'Exact section render evidence requires review.',
                            remediation,
                            state: 'pending',
                        },
                    }),
                ],
            });
        }
    );

    it('records declared retention-capacity failure metadata after commit', async () => {
        const failure = new Error('section render retention capacity exceeded');
        Reflect.set(failure, 'failureKind', 'retention-capacity');
        Reflect.set(failure, 'pendingEffect', {
            kind: 'external-effect',
            remediation: 'manual-repair',
            reason: 'Section render retention capacity exceeded.',
            state: 'pending',
        });
        const afterCommit = vi.fn().mockRejectedValue(failure);
        const afterAmbiguousCommit = vi.fn().mockRejectedValue(failure);
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => ({ status: 'written', afterCommit, afterAmbiguousCommit }),
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }]);

        expect(result).toMatchObject({
            status: 'committed-with-warning',
            warningDetails: [
                expect.objectContaining({
                    pendingEffect: expect.objectContaining({
                        failureKind: 'retention-capacity',
                        remediation: 'manual-repair',
                    }),
                }),
            ],
        });
    });

    it('recovers a deferred-effect failure by reconciling durable truth', async () => {
        const afterCommit = vi.fn().mockRejectedValue(new Error('event unavailable'));
        const reconcileRuntime = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => ({ status: 'written', afterCommit, afterAmbiguousCommit: reconcileRuntime }),
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }]);

        expect(result.status).toBe('committed');
        expect(afterCommit).toHaveBeenCalledOnce();
        expect(reconcileRuntime).toHaveBeenCalledOnce();
        expect(mocks.commitUndoEntry).toHaveBeenCalledOnce();
    });

    it('reports both deferred-effect and reconciliation failures as committed truth', async () => {
        const afterCommit = vi.fn().mockRejectedValue(new Error('event unavailable'));
        const reconcileRuntime = vi.fn().mockRejectedValue(new Error('runtime unavailable'));
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => ({ status: 'written', afterCommit, afterAmbiguousCommit: reconcileRuntime }),
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }]);

        expect(result).toMatchObject({
            status: 'committed-with-warning',
            actions: [
                {
                    action: { type: 'setEditingTool', payload: { tool: 'marquee' } },
                    label: 'Batch action',
                },
            ],
            warning:
                'setEditingTool post-commit effect failed: event unavailable; runtime reconciliation failed: runtime unavailable',
        });
        expect(afterCommit).toHaveBeenCalledOnce();
        expect(reconcileRuntime).toHaveBeenCalledOnce();
        expect(mocks.commitUndoEntry).toHaveBeenCalledOnce();
    });

    it('aborts every pending write when a later action fails', async () => {
        const failure = new Error('second action failed');
        const document: Record<string, unknown> = {
            editingTool: { tool: 'select' },
            snapValue: { value: 1 },
        };
        const mutations: Array<Record<string, unknown>> = [];
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(document);
                mutations.push(structuredClone(document));
            },
        });
        const editingToolStorage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
        const snapValueStorage = createAutomergeStorage<{ value: number }>('root', 'snapValue');
        const runtimeEffects = { editingTool: 'select', snapValue: 1 };
        const afterCommit = vi.fn();
        expect(editingToolStorage.hydrate?.()).toBe(true);
        expect(snapValueStorage.hydrate?.()).toBe(true);
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: (action) => {
                    runtimeEffects.editingTool = action.payload.tool;
                    editingToolStorage.set({ tool: action.payload.tool });
                    return { status: 'written', afterCommit, afterAmbiguousCommit: afterCommit };
                },
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                }),
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: (action) => {
                    runtimeEffects.snapValue = action.payload.value;
                    snapValueStorage.set({ value: action.payload.value });
                    if (action.payload.value === 0.5) {
                        throw failure;
                    }
                },
                describe: () => ({
                    label: 'Set snap value',
                    inverseAction: { type: 'setSnapValue', payload: { value: 1 } },
                }),
            }),
        });

        const result = await executeAppActionBatch(
            [
                { type: 'setEditingTool', payload: { tool: 'marquee' } },
                { type: 'setSnapValue', payload: { value: 0.5 } },
            ],
            { source: 'prompt' }
        );
        flushAutomergeStorageWrites();

        expect(result).toEqual({ status: 'failed', reason: 'second action failed', actions: [] });
        expect(document).toEqual({
            editingTool: { tool: 'select' },
            snapValue: { value: 1 },
        });
        expect(mutations).toEqual([]);
        expect(runtimeEffects).toEqual({ editingTool: 'select', snapValue: 1 });
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        expect(afterCommit).not.toHaveBeenCalled();
    });

    it('does not compensate a deferred-only action after storage abort restores its write', async () => {
        const failure = new Error('second action failed');
        const document: Record<string, unknown> = {
            editingTool: { tool: 'select' },
            snapValue: { value: 1 },
        };
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => changeFn(document),
        });
        const editingToolStorage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
        const afterCommit = vi.fn();
        const executeEditingTool = vi.fn((action: SetEditingToolAction) => {
            editingToolStorage.set({ tool: action.payload.tool });
            return {
                status: 'written' as const,
                afterCommit,
                afterAmbiguousCommit: afterCommit,
            };
        });
        expect(editingToolStorage.hydrate?.()).toBe(true);
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: executeEditingTool,
                requiresAbortCompensation: false,
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                }),
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: (action) => {
                    if (action.payload.value === 0.5) {
                        throw failure;
                    }
                },
                describe: () => ({
                    label: 'Set snap value',
                    inverseAction: { type: 'setSnapValue', payload: { value: 1 } },
                }),
            }),
        });

        const result = await executeAppActionBatch([
            { type: 'setEditingTool', payload: { tool: 'marquee' } },
            { type: 'setSnapValue', payload: { value: 0.5 } },
        ]);

        expect(result).toEqual({ status: 'failed', reason: 'second action failed', actions: [] });
        expect(editingToolStorage.get()).toEqual({ tool: 'select' });
        expect(executeEditingTool).toHaveBeenCalledOnce();
        expect(afterCommit).not.toHaveBeenCalled();
    });

    it('does not compensate a deferred-only action that rejects as stale', async () => {
        const execute = vi.fn(() => ({ status: 'conflict' as const }));
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                requiresAbortCompensation: false,
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                }),
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }]);

        expect(result).toEqual({
            status: 'conflicted',
            reason: 'Action conflicts with current project state: setEditingTool',
            actions: [],
        });
        expect(execute).toHaveBeenCalledOnce();
    });

    it.each([
        {
            label: 'project handler',
            handler: createHandler<SetEditingToolAction>({
                execute: () => ({ status: 'conflict', reason: 'Already shown', reported: true }),
                requiresAbortCompensation: false,
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                }),
            }),
            expectedReason: 'Action conflicts with current project state: setEditingTool: Already shown',
        },
        {
            label: 'runtime handler',
            handler: createHandler<SetEditingToolAction>({
                executionKind: 'runtime',
                undoable: false,
                execute: () => ({ status: 'conflict', reason: 'Already shown', reported: true }),
            }),
            expectedReason: 'Action conflicts with current project state: setEditingTool',
        },
    ])(
        'propagates reported: true from a $label conflict into the conflicted batch result',
        async ({ handler, expectedReason }) => {
            registerHandlerMap({ setEditingTool: handler });

            const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }]);

            expect(result).toEqual({
                status: 'conflicted',
                reason: expectedReason,
                actions: [],
                reported: true,
            });
        }
    );

    it.each([
        [
            'synchronous',
            () => {
                throw new AutomergeStorageWriteConflictError('storage conflict');
            },
        ],
        [
            'awaited',
            async () => {
                await Promise.resolve();
                throw new AutomergeStorageWriteConflictError('storage conflict');
            },
        ],
    ] as const)('classifies a %s storage conflict as conflicted without history', async (_kind, execute) => {
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({ execute, requiresAbortCompensation: false }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }]);

        expect(result).toEqual({ status: 'conflicted', reason: 'storage conflict', actions: [] });
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.recordAction).not.toHaveBeenCalled();
    });

    it('reports compensation failure when an inverse action produces no write', async () => {
        const runtimeEffects = { editingTool: 'select' };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: (action) => {
                    if (action.payload.tool === 'select') {
                        return { status: 'no-write' };
                    }
                    runtimeEffects.editingTool = action.payload.tool;
                    return undefined;
                },
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                }),
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: (action) => {
                    if (action.payload.value === 0.5) {
                        throw new Error('second action failed');
                    }
                },
                describe: () => ({
                    label: 'Set snap value',
                    inverseAction: { type: 'setSnapValue', payload: { value: 1 } },
                }),
            }),
        });

        const result = await executeAppActionBatch([
            { type: 'setEditingTool', payload: { tool: 'marquee' } },
            { type: 'setSnapValue', payload: { value: 0.5 } },
        ]);

        expect(result).toEqual({
            status: 'failed',
            reason: 'second action failed; runtime compensation failed: Runtime compensation did not apply for setEditingTool',
            actions: [],
        });
        expect(runtimeEffects.editingTool).toBe('marquee');
    });

    it('reports failed rather than conflicted when stale-state compensation does not restore runtime', async () => {
        const runtimeEffects = { editingTool: 'select' };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: (action) => {
                    if (action.payload.tool === 'select') {
                        return { status: 'no-write' };
                    }
                    runtimeEffects.editingTool = action.payload.tool;
                    return undefined;
                },
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                }),
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: () => ({ status: 'conflict' }),
                describe: () => ({
                    label: 'Set snap value',
                    inverseAction: { type: 'setSnapValue', payload: { value: 1 } },
                }),
            }),
        });

        const result = await executeAppActionBatch([
            { type: 'setEditingTool', payload: { tool: 'marquee' } },
            { type: 'setSnapValue', payload: { value: 0.5 } },
        ]);

        expect(result).toEqual({
            status: 'failed',
            reason: 'Action conflicts with current project state: setSnapValue; runtime compensation failed: Runtime compensation did not apply for setEditingTool',
            actions: [],
        });
        expect(runtimeEffects.editingTool).toBe('marquee');
    });

    it('reports failed rather than conflicted when a storage-conflict compensation does not restore runtime', async () => {
        const runtimeEffects = { editingTool: 'select' };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: (action) => {
                    if (action.payload.tool === 'select') {
                        return { status: 'no-write' };
                    }
                    runtimeEffects.editingTool = action.payload.tool;
                    return undefined;
                },
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                }),
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: async (action) => {
                    if (action.payload.value === 0.5) {
                        await Promise.resolve();
                        throw new AutomergeStorageWriteConflictError('storage conflict');
                    }
                },
                describe: () => ({
                    label: 'Set snap value',
                    inverseAction: { type: 'setSnapValue', payload: { value: 1 } },
                }),
            }),
        });

        const result = await executeAppActionBatch([
            { type: 'setEditingTool', payload: { tool: 'marquee' } },
            { type: 'setSnapValue', payload: { value: 0.5 } },
        ]);

        expect(result).toEqual({
            status: 'failed',
            reason: 'storage conflict; runtime compensation failed: Runtime compensation did not apply for setEditingTool',
            actions: [],
        });
        expect(runtimeEffects.editingTool).toBe('marquee');
    });

    it.each([false, true])(
        'reports an ambiguous terminal without history after partial publication, evidence failure=%s',
        async (publicationFails) => {
            const documents: Record<string, Record<string, unknown>> = {
                first: { editingTool: { tool: 'select' } },
                second: { snapValue: { value: 1 } },
            };
            configureAutomergeStoragePort({
                getDoc: (docId) => documents[docId],
                getSemanticMessage: () => undefined,
                hasDoc: (docId) => docId in documents,
                mutateDoc: ({ docId, changeFn }) => {
                    if (docId === 'second') {
                        throw new Error('second document failed');
                    }
                    const document = documents[docId];
                    if (document) {
                        changeFn(document);
                    }
                },
            });
            const editingToolStorage = createAutomergeStorage<{ tool: string }>('first', 'editingTool');
            const snapValueStorage = createAutomergeStorage<{ value: number }>('second', 'snapValue');
            const onAmbiguousCommit = vi.fn();
            const reconciledRuntime: Array<{ editingTool: unknown; snapValue: unknown }> = [];
            const reconcileRuntime = vi.fn(() => {
                expect(onAmbiguousCommit).toHaveBeenCalledOnce();
                reconciledRuntime.push({
                    editingTool: documents.first?.editingTool,
                    snapValue: documents.second?.snapValue,
                });
            });
            expect(editingToolStorage.hydrate?.()).toBe(true);
            expect(snapValueStorage.hydrate?.()).toBe(true);
            registerHandlerMap({
                setEditingTool: createHandler<SetEditingToolAction>({
                    execute: () => {
                        editingToolStorage.set({ tool: 'marquee' });
                        return {
                            status: 'written',
                            commitValidation: {
                                documentId: 'first',
                                beforeCommit: () => null,
                                validateDocument: () => null,
                                release: () => undefined,
                                afterPublication: () => {
                                    expect(onAmbiguousCommit).toHaveBeenCalledOnce();
                                    if (publicationFails) {
                                        throw new Error('evidence settlement failed');
                                    }
                                },
                            },
                            afterCommit: () => undefined,
                            afterAmbiguousCommit: reconcileRuntime,
                        };
                    },
                }),
                setSnapValue: createHandler<SetSnapValueAction>({
                    execute: () => {
                        snapValueStorage.set({ value: 0.5 });
                        return {
                            status: 'written',
                            afterCommit: () => undefined,
                            afterAmbiguousCommit: reconcileRuntime,
                        };
                    },
                }),
            });
            const actions = [
                { type: 'setEditingTool' as const, payload: { tool: 'marquee' as const } },
                { type: 'setSnapValue' as const, payload: { value: 0.5 } },
            ];
            const onCommitted = vi.fn();

            const result = await executeAppActionBatch(actions, { onCommitted, onAmbiguousCommit });

            expect(result).toEqual({
                status: 'ambiguous',
                reason: `Automerge storage transaction committed before a later document failed${publicationFails ? '; evidence settlement failed' : ''}`,
                actions: [],
            });
            expect(documents.first).toEqual({ editingTool: { tool: 'marquee' } });
            expect(documents.second).toEqual({ snapValue: { value: 1 } });
            expect(reconcileRuntime).toHaveBeenCalledTimes(2);
            expect(reconciledRuntime).toEqual([
                { editingTool: { tool: 'marquee' }, snapValue: { value: 1 } },
                { editingTool: { tool: 'marquee' }, snapValue: { value: 1 } },
            ]);
            expect(mocks.recordAction).not.toHaveBeenCalled();
            expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
            expect(onCommitted).not.toHaveBeenCalled();
            expect(onAmbiguousCommit).toHaveBeenCalledOnce();
        }
    );

    it.each([false, true])(
        'keeps an ambiguous publication honest when its observer throws=%s',
        async (observerThrows) => {
            const document: Record<string, unknown> = { editingTool: { tool: 'select' } };
            configureAutomergeStoragePort({
                getDoc: () => document,
                getSemanticMessage: () => undefined,
                hasDoc: () => true,
                mutateDoc: ({ changeFn }) => {
                    changeFn(document);
                    throw new Error('adapter failed after mutation');
                },
            });
            const editingToolStorage = createAutomergeStorage<{ tool: string }>('root', 'editingTool');
            const runtimeEffect = { tool: 'select' };
            const onAmbiguousCommit = vi.fn(() => {
                if (observerThrows) {
                    throw new Error('History observer unavailable');
                }
            });
            const onCommitted = vi.fn();
            const reconcileRuntime = vi.fn(() => {
                expect(onAmbiguousCommit).toHaveBeenCalledOnce();
                runtimeEffect.tool = (document.editingTool as { tool: string }).tool;
            });
            expect(editingToolStorage.hydrate?.()).toBe(true);
            registerHandlerMap({
                setEditingTool: createHandler<SetEditingToolAction>({
                    execute: (action) => {
                        runtimeEffect.tool = action.payload.tool;
                        editingToolStorage.set({ tool: action.payload.tool });
                        return {
                            status: 'written',
                            afterCommit: () => undefined,
                            afterAmbiguousCommit: reconcileRuntime,
                        };
                    },
                    describe: () => ({
                        label: 'Set editing tool',
                        inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                    }),
                }),
            });

            const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }], {
                onCommitted,
                onAmbiguousCommit,
            });

            expect(result).toEqual({
                status: 'ambiguous',
                reason: `Automerge storage transaction committed before a later document failed${observerThrows ? '; Ambiguous commit observer failed: History observer unavailable' : ''}`,
                actions: [],
            });
            expect(document).toEqual({ editingTool: { tool: 'marquee' } });
            expect(runtimeEffect.tool).toBe('marquee');
            expect(reconcileRuntime).toHaveBeenCalledOnce();
            expect(onAmbiguousCommit).toHaveBeenCalledOnce();
            expect(onCommitted).not.toHaveBeenCalled();
            expect(mocks.recordAction).not.toHaveBeenCalled();
            expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        }
    );

    it('rejects a non-compensable action before dispatch', async () => {
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                describe: () => ({ label: 'Set editing tool', inverseAction: null }),
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }], {
            requireCompensation: true,
        });

        expect(result).toEqual({
            status: 'rejected',
            reason: 'Action is not compensable inside an atomic batch: setEditingTool',
            actions: [],
        });
        expect(execute).not.toHaveBeenCalled();
    });

    it.each([
        {
            label: 'names the reason the handler gives for a no-inverse action',
            compensationRefusalReason: () => 'the playhead is inside a tempo ramp',
            expected:
                'Action conflicts with current project state: setEditingTool: the playhead is inside a tempo ramp',
        },
        {
            label: 'keeps the not-compensable text when the hook has no reason',
            compensationRefusalReason: () => null,
            expected: 'Action is not compensable inside an atomic batch: setEditingTool',
        },
        {
            label: 'keeps the not-compensable text without a hook',
            compensationRefusalReason: undefined,
            expected: 'Action is not compensable inside an atomic batch: setEditingTool',
        },
    ])('under atomic compensation, $label', async ({ compensationRefusalReason, expected }) => {
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                describe: () => ({ label: 'Set editing tool', inverseAction: null }),
                compensationRefusalReason,
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }], {
            requireCompensation: true,
        });

        expect(result).toEqual({ status: 'rejected', reason: expected, actions: [] });
        expect(execute).not.toHaveBeenCalled();
    });

    it('hands the refusal hook the refused action at its own position in the whole batch', async () => {
        const snapAction: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const toolAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const compensationRefusalReason = vi.fn(
            (_action: SetEditingToolAction, _context: HandlerValidationContext) => 'the playhead is inside a tempo ramp'
        );
        const execute = vi.fn();
        registerHandlerMap({
            setSnapValue: {
                ...createHandler<SetSnapValueAction>({ execute }),
                canReapplyAfterDivergence: () => true,
            },
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                describe: () => ({ label: 'Set editing tool', inverseAction: null }),
                compensationRefusalReason,
            }),
        });

        const result = await executeAppActionBatch([snapAction, toolAction], { requireCompensation: true });

        expect(result).toEqual({
            status: 'rejected',
            reason: 'Action conflicts with current project state: setEditingTool: the playhead is inside a tempo ramp',
            actions: [],
        });
        expect(compensationRefusalReason).toHaveBeenCalledTimes(1);
        expect(compensationRefusalReason).toHaveBeenCalledWith(
            toolAction,
            expect.objectContaining({ actionIndex: 1, actions: [snapAction, toolAction] })
        );
        expect(execute).not.toHaveBeenCalled();
    });

    it('never calls validate to explain a no-inverse refusal under atomic compensation', async () => {
        const execute = vi.fn();
        const validate = vi.fn(() => false);
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                describe: () => ({ label: 'Set editing tool', inverseAction: null }),
                validate,
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }], {
            requireCompensation: true,
        });

        expect(result).toEqual({
            status: 'rejected',
            reason: 'Action is not compensable inside an atomic batch: setEditingTool',
            actions: [],
        });
        expect(validate).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
    });

    it('rejects an unguarded inverse before an atomic batch can dispatch', async () => {
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                }),
                validate: () => true,
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }], {
            requireCompensation: true,
        });

        expect(result).toEqual({
            status: 'rejected',
            reason: 'Action compensation is not guarded inside an atomic batch: setEditingTool',
            actions: [],
        });
        expect(execute).not.toHaveBeenCalled();
    });

    it('commits and undoes a compensated automation-mode batch through the production handler', async () => {
        const previousTracks = trackStore.value ? structuredClone(trackStore.value) : null;
        const previousUndo = undoStore.value ? structuredClone(undoStore.value) : null;
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [createTrack({ id: 'track-automation', kind: 'audio', name: 'Automation' })],
        });
        registerHandlerMap(getArrangementHandlers());

        try {
            const result = await executeAppActionBatch(
                [{ type: 'setAutomationMode', payload: { trackId: 'track-automation', mode: 'write' } }],
                { requireCompensation: true }
            );

            expect(result).toMatchObject({ status: 'committed' });
            expect(getTrackStoreState()?.tracks.find((track) => track.id === 'track-automation')?.automationMode).toBe(
                'write'
            );

            const undoEntry = mocks.commitUndoEntry.mock.calls[0]?.[0] as UndoEntry | undefined;
            if (!undoEntry) {
                throw new Error('Expected the automation-mode batch to create an undo entry');
            }
            undoStore.set({ past: [undoEntry], future: [] });

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(getTrackStoreState()?.tracks.find((track) => track.id === 'track-automation')?.automationMode).toBe(
                'read'
            );
        } finally {
            if (previousTracks) {
                setTrackStoreState(previousTracks);
            }
            if (previousUndo) {
                undoStore.set(previousUndo);
            }
        }
    });

    it('rejects a missing automation target before a valid sibling can write', async () => {
        const previousTracks = trackStore.value ? structuredClone(trackStore.value) : null;
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [createTrack({ id: 'track-existing', kind: 'audio', name: 'Existing' })],
        });
        registerHandlerMap(getArrangementHandlers());

        try {
            const result = await executeAppActionBatch(
                [
                    { type: 'setAutomationMode', payload: { trackId: 'track-existing', mode: 'write' } },
                    { type: 'setAutomationMode', payload: { trackId: 'track-missing', mode: 'touch' } },
                ],
                { requireCompensation: true }
            );

            expect(result).toEqual({
                status: 'conflicted',
                reason: 'Action conflicts with current project state: setAutomationMode',
                actions: [],
            });
            expect(getTrackStoreState()?.tracks.find((track) => track.id === 'track-existing')?.automationMode).toBe(
                'read'
            );
            expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        } finally {
            if (previousTracks) {
                setTrackStoreState(previousTracks);
            }
        }
    });

    it('records each planned automation mode so one grouped undo restores the original mode', async () => {
        const previousTracks = trackStore.value ? structuredClone(trackStore.value) : null;
        const previousUndo = undoStore.value ? structuredClone(undoStore.value) : null;
        setTrackStoreState({
            ...structuredClone(defaultTrackState),
            tracks: [createTrack({ id: 'track-automation', kind: 'audio', name: 'Automation' })],
        });
        registerHandlerMap(getArrangementHandlers());
        const writeAction = {
            type: 'setAutomationMode' as const,
            payload: { trackId: 'track-automation', mode: 'write' as const },
        };
        const touchAction = {
            type: 'setAutomationMode' as const,
            payload: { trackId: 'track-automation', mode: 'touch' as const, expectedMode: 'write' as const },
        };
        const latchAction = {
            type: 'setAutomationMode' as const,
            payload: { trackId: 'track-automation', mode: 'latch' as const, expectedMode: 'touch' as const },
        };

        try {
            const result = await executeAppActionBatch([writeAction, touchAction, latchAction], {
                groupId: 'automation-mode-batch',
                groupLabel: 'Set automation modes',
                requireCompensation: true,
            });

            expect(result).toMatchObject({ status: 'committed' });
            expect(getTrackStoreState()?.tracks.find((track) => track.id === 'track-automation')?.automationMode).toBe(
                'latch'
            );

            const undoEntries = mocks.commitUndoEntry.mock.calls.map(([entry]) => entry as UndoEntry);
            expect(undoEntries).toMatchObject([
                {
                    groupId: 'automation-mode-batch',
                    action: writeAction,
                    inverseAction: {
                        type: 'setAutomationMode',
                        payload: { trackId: 'track-automation', mode: 'read', expectedMode: 'write' },
                    },
                },
                {
                    groupId: 'automation-mode-batch',
                    action: touchAction,
                    inverseAction: {
                        type: 'setAutomationMode',
                        payload: { trackId: 'track-automation', mode: 'write', expectedMode: 'touch' },
                    },
                },
                {
                    groupId: 'automation-mode-batch',
                    action: latchAction,
                    inverseAction: {
                        type: 'setAutomationMode',
                        payload: { trackId: 'track-automation', mode: 'touch', expectedMode: 'latch' },
                    },
                },
            ]);
            undoStore.set({ past: undoEntries, future: [] });

            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(getTrackStoreState()?.tracks.find((track) => track.id === 'track-automation')?.automationMode).toBe(
                'read'
            );
        } finally {
            if (previousTracks) {
                setTrackStoreState(previousTracks);
            }
            if (previousUndo) {
                undoStore.set(previousUndo);
            }
        }
    });

    it('accepts a canonical no-op without requiring an inverse inside an atomic batch', async () => {
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                describe: () => ({ label: 'Set editing tool', inverseAction: null }),
                isNoop: () => true,
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }], {
            requireCompensation: true,
        });

        expect(result).toEqual({ status: 'no-op', actions: [] });
        expect(execute).not.toHaveBeenCalled();
    });

    it('passes batch context to preflight isNoop so a projected no-op commits, then checks live state at execution', async () => {
        const firstAction: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const secondAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const controller = new AbortController();
        const isNoopContexts: Array<HandlerNoopContext | undefined> = [];
        let firstExecuted = false;
        const executeFirst = vi.fn(() => {
            firstExecuted = true;
            return { status: 'written' as const };
        });
        const executeSecond = vi.fn();
        const firstHandler: ActionHandler<SetSnapValueAction> = {
            execute: executeFirst,
            describe: (action) => ({ label: 'Set snap', inverseAction: action }),
            validate: () => true,
            canReapplyAfterDivergence: () => true,
            undoable: true,
        };
        registerHandlerMap({
            setSnapValue: firstHandler,
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: executeSecond,
                describe: () => ({ label: 'Set editing tool', inverseAction: undefined }),
                isNoop: (_action, context) => {
                    isNoopContexts.push(context);
                    if (context?.actions && context.actionIndex !== undefined) {
                        return context.actionIndex === 1 && context.actions[0]?.type === 'setSnapValue';
                    }
                    return firstExecuted;
                },
            }),
        });

        const result = await executeAppActionBatch([firstAction, secondAction], {
            requireCompensation: true,
            signal: controller.signal,
            undoEntryIds: ['entry-0', 'entry-1'],
        });

        expect(result).toMatchObject({
            status: 'committed',
            actions: [{ action: firstAction }],
        });
        expect(result.actions).toHaveLength(1);
        expect(executeFirst).toHaveBeenCalledOnce();
        expect(executeSecond).not.toHaveBeenCalled();
        expect(isNoopContexts).toEqual([
            {
                replaysRecordedHistory: true,
                actions: [firstAction, secondAction],
                actionIndex: 1,
                signal: controller.signal,
            },
            {
                replaysRecordedHistory: true,
            },
        ]);
    });

    it('still rejects an uncompensable member when preflight isNoop returns false with batch context', async () => {
        const firstAction: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const secondAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const isNoop = vi.fn(() => false);
        const executeFirst = vi.fn();
        const executeSecond = vi.fn();
        const firstHandler: ActionHandler<SetSnapValueAction> = {
            execute: executeFirst,
            describe: (action) => ({ label: 'Set snap', inverseAction: action }),
            validate: () => true,
            canReapplyAfterDivergence: () => true,
            undoable: true,
        };
        registerHandlerMap({
            setSnapValue: firstHandler,
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: executeSecond,
                describe: () => ({ label: 'Set editing tool', inverseAction: undefined }),
                isNoop,
            }),
        });

        const result = await executeAppActionBatch([firstAction, secondAction], {
            requireCompensation: true,
        });

        expect(result).toEqual({
            status: 'rejected',
            reason: 'Action is not compensable inside an atomic batch: setEditingTool',
            actions: [],
        });
        expect(isNoop).toHaveBeenCalledOnce();
        expect(executeFirst).not.toHaveBeenCalled();
        expect(executeSecond).not.toHaveBeenCalled();
    });

    it('executes a singleton runtime handler outside project history even when atomic compensation is requested', async () => {
        let authorized = true;
        const shouldExecute = vi.fn(() => authorized);
        const execute = vi.fn(() => {
            authorized = false;
            return { status: 'written' as const };
        });
        registerHandlerMap({
            setPlayback: createHandler<SetPlaybackAction>({
                execute,
                describe: () => ({ label: 'Start playback' }),
                executionKind: 'runtime',
                undoable: false,
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setPlayback', payload: { playing: true } }], {
            requireCompensation: true,
            shouldExecute,
            source: 'prompt',
        });

        expect(result).toMatchObject({
            status: 'executed',
            actions: [{ action: { type: 'setPlayback', payload: { playing: true } }, label: 'Start playback' }],
        });
        expect(shouldExecute).toHaveBeenCalledTimes(2);
        expect(execute).toHaveBeenCalledOnce();
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
    });

    it('rejects a runtime action mixed with another action before either handler executes', async () => {
        const executeRuntime = vi.fn();
        const executeProject = vi.fn();
        registerHandlerMap({
            setPlayback: createHandler<SetPlaybackAction>({
                execute: executeRuntime,
                executionKind: 'runtime',
                undoable: false,
            }),
            setEditingTool: createHandler<SetEditingToolAction>({ execute: executeProject }),
        });

        const result = await executeAppActionBatch([
            { type: 'setPlayback', payload: { playing: true } },
            { type: 'setEditingTool', payload: { tool: 'marquee' } },
        ]);

        expect(result).toEqual({
            status: 'rejected',
            reason: 'Runtime actions must execute as singleton batches',
            actions: [],
        });
        expect(executeRuntime).not.toHaveBeenCalled();
        expect(executeProject).not.toHaveBeenCalled();
    });

    it('cancels a runtime no-op when authority changes after snapshot admission', async () => {
        const execute = vi.fn();
        const isNoop = vi.fn(() => true);
        const shouldExecute = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
        registerHandlerMap({
            setPlayback: createHandler<SetPlaybackAction>({
                execute,
                executionKind: 'runtime',
                isNoop,
                undoable: false,
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setPlayback', payload: { playing: true } }], {
            shouldExecute,
        });

        expect(result).toEqual({
            status: 'cancelled',
            reason: 'Batch execution authority was revoked',
            actions: [],
        });
        expect(shouldExecute).toHaveBeenCalledTimes(2);
        expect(isNoop).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
    });

    it('reports a runtime follow-up failure as executed truth without post-dispatch cancellation', async () => {
        const afterRuntimeExecution = vi.fn().mockRejectedValue(new Error('event unavailable'));
        registerHandlerMap({
            setPlayback: createHandler<SetPlaybackAction>({
                execute: () => ({ status: 'written', afterRuntimeExecution }),
                executionKind: 'runtime',
                undoable: false,
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setPlayback', payload: { playing: true } }]);

        expect(result).toMatchObject({
            status: 'executed-with-warning',
            actions: [{ action: { type: 'setPlayback', payload: { playing: true } }, label: 'Batch action' }],
            warning: 'setPlayback follow-up effect failed: event unavailable',
        });
        expect(afterRuntimeExecution).toHaveBeenCalledOnce();
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
    });

    it('reports rejected Stop teardown as executed-with-warning after waiting for its completion', async () => {
        const teardownFailure = new Error('recording flush failed');
        let rejectTeardown: ((reason: Error) => void) | undefined;
        const teardown = new Promise<void>((_resolve, reject) => {
            rejectTeardown = reject;
        });
        let stopApplied = false;
        registerHandlerMap({
            stopPlayback: createHandler<StopPlaybackAction>({
                execute: () => {
                    stopApplied = true;
                    return {
                        status: 'written',
                        afterRuntimeExecution: () => teardown,
                    };
                },
                executionKind: 'runtime',
                undoable: false,
            }),
        });

        const pending = executeAppActionBatch([{ type: 'stopPlayback' }]);
        let settled = false;
        void pending.then(() => {
            settled = true;
            return undefined;
        });
        await Promise.resolve();

        expect(stopApplied).toBe(true);
        expect(settled).toBe(false);
        if (!rejectTeardown) {
            throw new Error('Expected Stop teardown to remain pending');
        }
        rejectTeardown(teardownFailure);

        await expect(pending).resolves.toMatchObject({
            status: 'executed-with-warning',
            actions: [{ action: { type: 'stopPlayback' }, label: 'Batch action' }],
            warning: 'stopPlayback follow-up effect failed: recording flush failed',
        });
        expect(mocks.recordAction).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
    });

    it('preserves the original runtime-only follow-up failure', async () => {
        const afterRuntimeExecution = vi.fn().mockRejectedValue(new Error('event unavailable'));
        registerHandlerMap({
            setPlayback: createHandler<SetPlaybackAction>({
                execute: () => ({ status: 'written', afterRuntimeExecution }),
                executionKind: 'runtime',
                undoable: false,
            }),
        });

        const result = await executeAppActionBatch([{ type: 'setPlayback', payload: { playing: true } }]);

        expect(result).toMatchObject({
            status: 'executed-with-warning',
            actions: [{ action: { type: 'setPlayback', payload: { playing: true } }, label: 'Batch action' }],
            warning: 'setPlayback follow-up effect failed: event unavailable',
        });
        expect(afterRuntimeExecution).toHaveBeenCalledOnce();
    });

    it('cancels without dispatch when authority is revoked during a snapshot wait', async () => {
        let releaseSnapshot: (() => void) | undefined;
        const snapshotWait = new Promise<void>((resolve) => {
            releaseSnapshot = resolve;
        });
        configureAutomergeStoragePort({
            getDoc: () => ({}),
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: vi.fn(),
            waitForSnapshotTransaction: () => snapshotWait,
        });
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({ execute }),
        });
        let authorized = true;

        const pending = executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }], {
            shouldExecute: () => authorized,
        });
        authorized = false;
        releaseSnapshot?.();

        await expect(pending).resolves.toEqual({
            status: 'cancelled',
            reason: 'Batch execution authority was revoked',
            actions: [],
        });
        expect(execute).not.toHaveBeenCalled();
        expect(mocks.recordAction).not.toHaveBeenCalled();
    });

    it('rejects the whole batch before dispatch when any handler is unavailable', async () => {
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({ execute }),
        });

        const result = await executeAppActionBatch([
            { type: 'setEditingTool', payload: { tool: 'marquee' } },
            { type: 'setSnapValue', payload: { value: 0.5 } },
        ]);

        expect(result.status).toBe('rejected');
        expect(execute).not.toHaveBeenCalled();
    });

    it('rejects a batch before dispatch when the current production brief protects its target', async () => {
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({ execute }),
        });
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => false }));

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }]);

        expect(result).toEqual({
            status: 'conflicted',
            reason: 'Action batch conflicts with locked production intent',
            actions: [],
        });
        expect(execute).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
    });

    it('gates on the requested footprint, then captures and rechecks the handler-materialized one', async () => {
        const capturedTools: string[] = [];
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: vi.fn(),
                materializeCommandArguments: (candidate) => {
                    candidate.payload.tool = 'marquee';
                },
            }),
        });
        productionBriefAdmissionPort.setGuard((actions) => {
            const candidate = actions[0];
            const tool = candidate?.type === 'setEditingTool' ? candidate.payload.tool : 'missing';
            return {
                allowsCurrent: () => {
                    capturedTools.push(tool);
                    return true;
                },
            };
        });

        await expect(executeAppActionBatch([action])).resolves.toMatchObject({ status: 'committed' });

        expect(action.payload.tool).toBe('select');
        // The pre-canonicalization gate sees what the caller asked for; the admission that carries
        // authority, and its commit-time recheck, both see what the handler will actually write.
        expect(capturedTools).toEqual(['select', 'marquee', 'marquee']);
    });

    it('spends no application default on a batch the production brief refuses', async () => {
        const palette = ['oklch(0.40 0.08 250)', 'oklch(0.55 0.09 140)'];
        let reservations = 0;
        commandTrackDefaultsPort.setTrackColorProvider(() => palette[reservations++] ?? 'oklch(0 0 0)');
        const executedColors: Array<string | undefined> = [];
        registerHandlerMap({
            addTrack: createHandler<AddTrackAction>({
                execute: (action) => {
                    executedColors.push(action.payload.color);
                },
            }),
        });
        const addTrack: AddTrackAction = { type: 'addTrack', payload: { name: 'Bass', kind: 'audio' } };
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => false }));

        await expect(executeAppActionBatch([addTrack])).resolves.toMatchObject({ status: 'conflicted' });

        expect(reservations).toBe(0);

        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));

        await expect(executeAppActionBatch([addTrack])).resolves.toMatchObject({ status: 'committed' });

        // The refused batch left the palette where it found it, so the first accepted track still
        // draws the colour it would have drawn had that batch never been dispatched.
        expect(executedColors).toEqual([palette[0]]);
    });

    it('reports the caller action objects to onCommitted while handlers execute canonical arguments', async () => {
        const executedTools: string[] = [];
        const materializedAction: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'select' } };
        const plainAction: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: (action) => {
                    executedTools.push(action.payload.tool);
                },
                materializeCommandArguments: (candidate) => {
                    candidate.payload.tool = 'marquee';
                },
            }),
            setSnapValue: createHandler<SetSnapValueAction>({ execute: vi.fn() }),
        });
        const onCommitted = vi.fn<(actions: readonly AppAction[]) => void>();

        const onAmbiguousCommit = vi.fn();

        await expect(
            executeAppActionBatch([materializedAction, plainAction], {
                groupId: 'batch-committed-identity',
                onCommitted,
                onAmbiguousCommit,
            })
        ).resolves.toMatchObject({ status: 'committed' });

        expect(executedTools).toEqual(['marquee']);
        expect(materializedAction.payload.tool).toBe('select');
        // Grouped redo correlates committed actions to their history entries by object identity,
        // so a canonical clone reported here would leave that correlation with nothing to match.
        const reportedActions = onCommitted.mock.calls[0]?.[0];
        expect(reportedActions?.[0]).toBe(materializedAction);
        expect(reportedActions?.[1]).toBe(plainAction);
        expect(reportedActions).toHaveLength(2);
        expect(onCommitted).toHaveBeenCalledOnce();
        expect(onAmbiguousCommit).not.toHaveBeenCalled();
    });

    it('returns a typed no-op without history when every action already matches project truth', async () => {
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: vi.fn(),
                isNoop: () => true,
            }),
        });
        const onCommitted = vi.fn();
        const onAmbiguousCommit = vi.fn();

        const result = await executeAppActionBatch([{ type: 'setEditingTool', payload: { tool: 'marquee' } }], {
            onCommitted,
            onAmbiguousCommit,
        });

        expect(result).toEqual({ status: 'no-op', actions: [] });
        expect(mocks.recordActionHistoryMetadata).not.toHaveBeenCalled();
        expect(mocks.commitUndoEntry).not.toHaveBeenCalled();
        expect(onCommitted).not.toHaveBeenCalled();
        expect(onAmbiguousCommit).not.toHaveBeenCalled();
    });

    it.each(['empty', 'cancelled', 'rejected'] as const)(
        'never reports publication for an %s batch',
        async (outcome) => {
            const execute = vi.fn();
            registerHandlerMap({ setEditingTool: createHandler<SetEditingToolAction>({ execute }) });
            const onCommitted = vi.fn();
            const onAmbiguousCommit = vi.fn();

            const result = await executeAppActionBatch(
                outcome === 'empty' ? [] : [{ type: 'setEditingTool', payload: { tool: 'marquee' } }],
                {
                    onCommitted,
                    onAmbiguousCommit,
                    shouldExecute: () => outcome !== 'cancelled',
                    prepareValidation:
                        outcome === 'rejected'
                            ? () => ({ status: 'rejected', reason: 'Preflight refused' })
                            : undefined,
                }
            );

            expect(result.status).toBe(outcome === 'empty' ? 'no-op' : outcome);
            expect(execute).not.toHaveBeenCalled();
            expect(onCommitted).not.toHaveBeenCalled();
            expect(onAmbiguousCommit).not.toHaveBeenCalled();
        }
    );

    type ObserverInvocationSnapshot = {
        readonly entryId: unknown;
        readonly hasReplayCapability: boolean;
        readonly commitUndoEntryCalls: number;
        readonly afterCommitCalls: number;
    };

    function captureObserverInvocationSnapshot(afterCommit: ReturnType<typeof vi.fn>): ObserverInvocationSnapshot {
        const entryId = mocks.recordActionHistoryMetadata.mock.calls[0]?.[0]?.id;
        return {
            entryId,
            hasReplayCapability: typeof entryId === 'string' && hasActionReplayCapability(entryId),
            commitUndoEntryCalls: mocks.commitUndoEntry.mock.calls.length,
            afterCommitCalls: afterCommit.mock.calls.length,
        };
    }

    function expectUndoPublishedBeforeObserver(snapshot: ObserverInvocationSnapshot | undefined): void {
        expect(snapshot).toEqual({
            entryId: expect.any(String),
            hasReplayCapability: true,
            commitUndoEntryCalls: 1,
            afterCommitCalls: 0,
        });
    }

    function requireRecordedEntryId(): string {
        const entryId = mocks.recordActionHistoryMetadata.mock.calls[0]?.[0]?.id;
        if (typeof entryId !== 'string') {
            throw new TypeError('Expected recorded history entry id');
        }
        return entryId;
    }

    it('publishes replay authority, undo entry, macro recording, and afterCommit when onCommitted throws', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const afterCommit = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                }),
                execute: () => ({ status: 'written', afterCommit, afterAmbiguousCommit: afterCommit }),
            }),
        });
        let onCommittedSnapshot: ObserverInvocationSnapshot | undefined;
        let recordActionSnapshot: ObserverInvocationSnapshot | undefined;
        mocks.recordAction.mockImplementationOnce(() => {
            recordActionSnapshot = captureObserverInvocationSnapshot(afterCommit);
        });

        const result = await executeAppActionBatch([action], {
            onCommitted: () => {
                onCommittedSnapshot = captureObserverInvocationSnapshot(afterCommit);
                throw new Error('committed observer failed');
            },
        });

        expect(result).toMatchObject({
            status: 'committed-with-warning',
            warningDetails: [
                {
                    kind: 'observer',
                    message: 'Committed observer failed: committed observer failed',
                },
            ],
        });
        expectUndoPublishedBeforeObserver(onCommittedSnapshot);
        expectUndoPublishedBeforeObserver(recordActionSnapshot);
        const entryId = requireRecordedEntryId();
        expect(hasActionReplayCapability(entryId)).toBe(true);
        expect(mocks.commitUndoEntry).toHaveBeenCalledOnce();
        expect(mocks.recordAction).toHaveBeenCalledOnce();
        expect(mocks.recordAction).toHaveBeenCalledWith(action);
        expect(afterCommit).toHaveBeenCalledOnce();
    });

    it('publishes replay authority, undo entry, and afterCommit with observer warning when recordAction throws', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const afterCommit = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                describe: () => ({
                    label: 'Set editing tool',
                    inverseAction: { type: 'setEditingTool', payload: { tool: 'select' } },
                }),
                execute: () => ({ status: 'written', afterCommit, afterAmbiguousCommit: afterCommit }),
            }),
        });
        let onCommittedSnapshot: ObserverInvocationSnapshot | undefined;
        let recordActionSnapshot: ObserverInvocationSnapshot | undefined;
        mocks.recordAction.mockImplementationOnce(() => {
            recordActionSnapshot = captureObserverInvocationSnapshot(afterCommit);
            throw new Error('macro recording failed');
        });

        const result = await executeAppActionBatch([action], {
            onCommitted: () => {
                onCommittedSnapshot = captureObserverInvocationSnapshot(afterCommit);
            },
        });

        expect(result).toMatchObject({
            status: 'committed-with-warning',
            warningDetails: [
                {
                    kind: 'observer',
                    message: 'Macro recording failed: macro recording failed',
                },
            ],
        });
        expectUndoPublishedBeforeObserver(onCommittedSnapshot);
        expectUndoPublishedBeforeObserver(recordActionSnapshot);
        const entryId = requireRecordedEntryId();
        expect(hasActionReplayCapability(entryId)).toBe(true);
        expect(mocks.commitUndoEntry).toHaveBeenCalledOnce();
        expect(mocks.recordAction).toHaveBeenCalledOnce();
        expect(afterCommit).toHaveBeenCalledOnce();
    });

    it('releases description leases when a later sibling refuses preparation', async () => {
        const first: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const second: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const firstRelease = vi.fn();
        const secondRelease = vi.fn();
        const firstExecute = vi.fn();
        const firstLease = vi.fn((_action: SetEditingToolAction) => firstRelease);
        const secondLease = vi.fn((_action: SetSnapValueAction) => secondRelease);
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: firstExecute,
                leaseDescription: firstLease,
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: vi.fn(),
                describe: () => {
                    throw new Error('snap value snapshot failed');
                },
                leaseDescription: secondLease,
            }),
        });

        const result = await executeAppActionBatch([first, second]);

        expect(result).toEqual({
            status: 'rejected',
            reason: 'Could not preflight setSnapValue: snap value snapshot failed',
            actions: [],
        });
        expect(firstLease).toHaveBeenCalledWith(first);
        expect(secondLease).toHaveBeenCalledWith(second);
        expect(firstRelease).toHaveBeenCalledOnce();
        expect(secondRelease).toHaveBeenCalledOnce();
        expect(firstExecute).not.toHaveBeenCalled();
    });

    it('releases description leases when admission refuses the batch', async () => {
        const first: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const second: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const firstRelease = vi.fn();
        const secondRelease = vi.fn();
        const execute = vi.fn();
        const firstLease = vi.fn((_action: SetEditingToolAction) => firstRelease);
        const secondLease = vi.fn((_action: SetSnapValueAction) => secondRelease);
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                validate: () => true,
                leaseDescription: firstLease,
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute,
                validate: () => false,
                leaseDescription: secondLease,
            }),
        });

        const result = await executeAppActionBatch([first, second]);

        expect(result).toEqual({
            status: 'conflicted',
            reason: 'Action conflicts with current project state: setSnapValue',
            actions: [],
        });
        expect(firstLease).toHaveBeenCalledWith(first);
        expect(secondLease).toHaveBeenCalledWith(second);
        expect(firstRelease).toHaveBeenCalledOnce();
        expect(secondRelease).toHaveBeenCalledOnce();
        expect(execute).not.toHaveBeenCalled();
    });

    it('releases description leases when the first-handler approval refuses the batch', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const release = vi.fn();
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                leaseDescription: () => release,
            }),
        });

        const result = await executeAppActionBatch([action], {
            authorizeFirstHandler: () => 'not authorized',
        });

        expect(result).toEqual({ status: 'rejected', reason: 'not authorized', actions: [] });
        expect(release).toHaveBeenCalledOnce();
        expect(execute).not.toHaveBeenCalled();
    });

    it('releases description leases when execution authority is revoked before the first handler', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const release = vi.fn();
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                leaseDescription: () => release,
            }),
        });
        let authorized = true;

        const result = await executeAppActionBatch([action], {
            shouldExecute: () => {
                const current = authorized;
                authorized = false;
                return current;
            },
        });

        expect(result).toEqual({
            status: 'cancelled',
            reason: 'Batch execution authority was revoked',
            actions: [],
        });
        expect(release).toHaveBeenCalledOnce();
        expect(execute).not.toHaveBeenCalled();
    });

    it('releases description leases when the batch storage transaction cannot start', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const release = vi.fn();
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                leaseDescription: () => release,
            }),
        });

        const result = await executeAppActionBatch([action], {
            prepareValidation: () => ({
                status: 'ready',
                prepareExecution: () => ({ status: 'rejected', reason: 'batch storage validation refused' }),
            }),
        });

        expect(result).toEqual({
            status: 'conflicted',
            reason: 'batch storage validation refused',
            actions: [],
            failureKind: 'verification',
        });
        expect(release).toHaveBeenCalledOnce();
        expect(execute).not.toHaveBeenCalled();
    });

    it('keeps an attempted lease through its failing execute and releases both leases when the batch returns', async () => {
        const first: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const second: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const firstRelease = vi.fn();
        const secondRelease = vi.fn();
        let releasedDuringExecute = false;
        const firstExecute = vi.fn(() => {
            releasedDuringExecute = firstRelease.mock.calls.length > 0;
            throw new Error('first handler failed');
        });
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: firstExecute,
                requiresAbortCompensation: false,
                leaseDescription: () => firstRelease,
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: vi.fn(),
                requiresAbortCompensation: false,
                leaseDescription: () => secondRelease,
            }),
        });

        const result = await executeAppActionBatch([first, second]);

        expect(result.status).toBe('failed');
        expect(firstExecute).toHaveBeenCalledOnce();
        expect(releasedDuringExecute).toBe(false);
        expect(firstRelease).toHaveBeenCalledOnce();
        expect(secondRelease).toHaveBeenCalledOnce();
    });

    it('keeps an attempted lease through its post-commit effect and releases it once the batch returns', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const order: string[] = [];
        const release = vi.fn(() => {
            order.push('release');
        });
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: () => {
                    order.push('execute');
                    return {
                        status: 'written',
                        afterCommit: () => {
                            order.push('afterCommit');
                        },
                        afterAmbiguousCommit: () => undefined,
                    };
                },
                leaseDescription: () => release,
            }),
        });

        const result = await executeAppActionBatch([action]);

        expect(result.status).toBe('committed');
        expect(order).toEqual(['execute', 'afterCommit', 'release']);
        expect(release).toHaveBeenCalledOnce();
    });

    it('releases a no-op-skipped lease and a committed sibling lease once when the batch returns', async () => {
        const skipped: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const committed: SetSnapValueAction = { type: 'setSnapValue', payload: { value: 0.5 } };
        const skippedRelease = vi.fn();
        const committedRelease = vi.fn();
        const skippedExecute = vi.fn();
        let committedReleasedDuringExecute = false;
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute: skippedExecute,
                isNoop: () => true,
                leaseDescription: () => skippedRelease,
            }),
            setSnapValue: createHandler<SetSnapValueAction>({
                execute: () => {
                    committedReleasedDuringExecute = committedRelease.mock.calls.length > 0;
                },
                leaseDescription: () => committedRelease,
            }),
        });

        const result = await executeAppActionBatch([skipped, committed]);

        expect(result.status).toBe('committed');
        expect(skippedExecute).not.toHaveBeenCalled();
        expect(committedReleasedDuringExecute).toBe(false);
        expect(skippedRelease).toHaveBeenCalledOnce();
        expect(committedRelease).toHaveBeenCalledOnce();
    });

    it('releases a runtime action lease after admission executes it', async () => {
        const action: SetPlaybackAction = { type: 'setPlayback', payload: { playing: true } };
        const release = vi.fn();
        let releasedDuringExecute = false;
        const execute = vi.fn(() => {
            releasedDuringExecute = release.mock.calls.length > 0;
        });
        registerHandlerMap({
            setPlayback: createHandler<SetPlaybackAction>({
                execute,
                executionKind: 'runtime',
                undoable: false,
                leaseDescription: () => release,
            }),
        });

        const result = await executeAppActionBatch([action]);

        expect(result.status).toBe('executed');
        expect(execute).toHaveBeenCalledOnce();
        expect(releasedDuringExecute).toBe(false);
        expect(release).toHaveBeenCalledOnce();
    });

    it('acquires and releases one lease per occurrence of the same action object', async () => {
        const action: SetEditingToolAction = { type: 'setEditingTool', payload: { tool: 'marquee' } };
        const releaseCounts: number[] = [];
        const releaseOrder: number[] = [];
        const leaseDescription = vi.fn((leasedAction: SetEditingToolAction) => {
            expect(leasedAction).toBe(action);
            const occurrence = releaseCounts.length;
            releaseCounts.push(0);
            return () => {
                releaseCounts[occurrence] = (releaseCounts[occurrence] ?? 0) + 1;
                releaseOrder.push(occurrence);
            };
        });
        const execute = vi.fn();
        registerHandlerMap({
            setEditingTool: createHandler<SetEditingToolAction>({
                execute,
                validate: () => false,
                leaseDescription,
            }),
        });

        const result = await executeAppActionBatch([action, action]);

        expect(result).toEqual({
            status: 'conflicted',
            reason: 'Action conflicts with current project state: setEditingTool',
            actions: [],
        });
        expect(leaseDescription).toHaveBeenCalledTimes(2);
        expect(leaseDescription.mock.calls.map(([leasedAction]) => leasedAction)).toEqual([action, action]);
        expect(releaseCounts).toEqual([1, 1]);
        expect(releaseOrder).toEqual([1, 0]);
        expect(execute).not.toHaveBeenCalled();
    });
});
